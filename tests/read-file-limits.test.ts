import assert from 'node:assert/strict';
import fs, { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { APPROVAL_MODES } from '../src/providers/types.js';
import { zip } from '../src/tools/docx.js';
import { readFileTool } from '../src/tools/files.js';

async function withTempDir(run: (root: string) => Promise<void>): Promise<void> {
  const root = await mkdtemp(join(tmpdir(), 'aicode-read-limits-'));
  try {
    await run(root);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

async function read(root: string, path: string, maxBytes?: number) {
  return readFileTool.execute(readFileTool.validate({ path, maxBytes }), { workspaceRoot: root, approval: 'ask' });
}

function document(body: string): Buffer {
  return zip(new Map([['word/document.xml', `<w:document><w:body>${body}</w:body></w:document>`]]));
}

test('read_file keeps the existing default and maximum byte budgets', () => {
  assert.equal(readFileTool.validate({ path: 'note.txt' }).maxBytes, 20000);
  assert.equal(readFileTool.validate({ path: 'note.txt', maxBytes: 999999 }).maxBytes, 200000);
  assert.equal(readFileTool.validate({ path: 'note.txt', maxBytes: 7.9 }).maxBytes, 7);
});

for (const { text, maxBytes, expected } of [
  { text: 'abcdef', maxBytes: 3, expected: 'abc' },
  { text: 'abc', maxBytes: 3, expected: 'abc' },
  { text: 'abc', maxBytes: 20, expected: 'abc' },
  { text: '', maxBytes: 1, expected: '' },
  { text: '你好世界', maxBytes: 4, expected: '你' },
  { text: '你好', maxBytes: 2, expected: '' },
  { text: 'A😀B', maxBytes: 2, expected: 'A' },
  { text: 'A😀B', maxBytes: 4, expected: 'A' },
  { text: 'A😀B', maxBytes: 5, expected: 'A😀' },
  { text: 'é中😀Z', maxBytes: 4, expected: 'é' },
  { text: 'é中😀Z', maxBytes: 5, expected: 'é中' },
  { text: 'é中😀Z', maxBytes: 8, expected: 'é中' },
  { text: 'é中😀Z', maxBytes: 9, expected: 'é中😀' },
  { text: '\uFEFF中Z', maxBytes: 6, expected: '\uFEFF中' },
  { text: '\uFFFD中', maxBytes: 3, expected: '\uFFFD' },
]) {
  test(`read_file UTF-8 prefix ${JSON.stringify(text)} fits ${maxBytes} bytes`, async (t) => {
    await withTempDir(async (root) => {
      await writeFile(join(root, 'note.txt'), text, 'utf8');
      const result = await read(root, 'note.txt', maxBytes);
      t.diagnostic(JSON.stringify({ maxBytes, output: result.output, data: result.data }));
      assert.equal(result.ok, true);
      assert.equal(result.output, expected);
      assert.ok(Buffer.byteLength(result.output, 'utf8') <= maxBytes);
      assert.deepEqual(result.data, { path: join(root, 'note.txt'), bytesRead: Buffer.byteLength(expected, 'utf8') });
    });
  });
}

test('read_file also bounds replacement characters from invalid UTF-8', async () => {
  await withTempDir(async (root) => {
    await writeFile(join(root, 'invalid.txt'), Buffer.from([0x61, 0xff, 0x62]));
    const result = await read(root, 'invalid.txt', 2);
    assert.equal(result.ok, true);
    assert.equal(result.output, 'a');
    assert.deepEqual(result.data, { path: join(root, 'invalid.txt'), bytesRead: 1 });
  });
});

test('read_file preserves replacement decoding at a real EOF', async () => {
  await withTempDir(async (root) => {
    await writeFile(join(root, 'incomplete.txt'), Buffer.from([0x61, 0xe4]));
    const result = await read(root, 'incomplete.txt', 10);
    assert.equal(result.ok, true);
    assert.equal(result.output, 'a\uFFFD');
    assert.deepEqual(result.data, { path: join(root, 'incomplete.txt'), bytesRead: 4 });
  });
});

test('read_file keeps complete UTF-8 characters at a large byte boundary', async (t) => {
  await withTempDir(async (root) => {
    const prefix = 'a'.repeat(8190);
    await writeFile(join(root, 'boundary.txt'), `${prefix}中😀tail`, 'utf8');
    const result = await read(root, 'boundary.txt', 8192);
    t.diagnostic(JSON.stringify({ maxBytes: 8192, outputBytes: Buffer.byteLength(result.output), data: result.data }));
    assert.equal(result.ok, true);
    assert.equal(result.output, prefix);
    assert.deepEqual(result.data, { path: join(root, 'boundary.txt'), bytesRead: 8190 });
  });
});

test('read_file does not mistake a sampled UTF-8 sequence for binary data', async () => {
  await withTempDir(async (root) => {
    await writeFile(join(root, 'controls.txt'), `\0${'中'.repeat(3000)}`, 'utf8');
    const result = await read(root, 'controls.txt', 1);
    assert.equal(result.ok, true);
    assert.equal(result.output, '\0');
  });
});

test('read_file bounds actual disk reads for a large UTF-8 file', async (t) => {
  await withTempDir(async (root) => {
    const path = join(root, 'large.txt');
    const size = 8 * 1024 * 1024;
    await writeFile(path, Buffer.alloc(size, 0x61));
    let observedBytes = 0;
    const originalReadFile = fs.readFile;
    const originalOpen = fs.open;
    // These observers delegate to the real filesystem; they never synthesize
    // file contents. Count whole-file reads as well as descriptor reads.
    const readFileObserver = t.mock.method(fs, 'readFile', async (...args: Parameters<typeof fs.readFile>) => {
      const value = await originalReadFile(...args);
      observedBytes += typeof value === 'string' ? Buffer.byteLength(value) : value.byteLength;
      return value;
    });
    const openObserver = t.mock.method(fs, 'open', async (...args: Parameters<typeof fs.open>) => {
      const handle = await originalOpen(...args);
      const originalRead = handle.read;
      const originalHandleReadFile = handle.readFile;
      t.mock.method(handle, 'read', async (...readArgs: unknown[]) => {
        const value = await Reflect.apply(originalRead, handle, readArgs) as { bytesRead: number };
        observedBytes += value.bytesRead;
        return value;
      });
      t.mock.method(handle, 'readFile', async (...readArgs: Parameters<typeof handle.readFile>) => {
        const value = await originalHandleReadFile.apply(handle, readArgs);
        observedBytes += typeof value === 'string' ? Buffer.byteLength(value) : value.byteLength;
        return value;
      });
      return handle;
    });
    syncBuiltinESMExports();
    try {
      const result = await read(root, path, 7);
      t.diagnostic(JSON.stringify({ fileBytes: size, maxBytes: 7, observedBytes, output: result.output }));
      assert.equal(result.ok, true);
      assert.equal(result.output, 'aaaaaaa');
      assert.ok(observedBytes > 0, 'the observer must see real disk I/O');
      // Allow a small binary-detection sample without tying the test to the
      // implementation's exact buffer or chunk size.
      assert.ok(observedBytes <= 64 * 1024, `read ${observedBytes} bytes for a 7-byte request`);
    } finally {
      readFileObserver.mock.restore();
      openObserver.mock.restore();
      syncBuiltinESMExports();
    }
  });
});

test('read_file keeps binary refusal and the original file size', async () => {
  await withTempDir(async (root) => {
    const bytes = Buffer.alloc(128 * 1024, 0xff);
    bytes[0] = 0;
    await writeFile(join(root, 'binary.dat'), bytes);
    const result = await read(root, 'binary.dat', 1);
    assert.equal(result.ok, false);
    assert.match(result.output, /File looks binary/);
    assert.deepEqual(result.data, { path: join(root, 'binary.dat'), kind: 'binary', bytes: bytes.length });
  });
});

test('read_file preserves DOCX paragraph and entity extraction', async () => {
  await withTempDir(async (root) => {
    await writeFile(join(root, 'note.docx'), document('<w:p><w:r><w:t>标题</w:t></w:r></w:p><w:p><w:r><w:t>你好 &amp; 世界😀</w:t></w:r></w:p>'));
    const result = await read(root, 'note.docx');
    assert.equal(result.ok, true);
    assert.equal(result.output, '标题\n你好 & 世界😀');
    assert.deepEqual(result.data, { path: join(root, 'note.docx'), kind: 'docx', bytesRead: Buffer.byteLength(result.output) });
  });
});

for (const { text, maxBytes, expected } of [
  { text: 'A中😀尾', maxBytes: 5, expected: 'A中' },
  { text: '你好', maxBytes: 1, expected: '' },
]) {
  test(`read_file extracted DOCX text fits ${maxBytes} bytes`, async (t) => {
    await withTempDir(async (root) => {
      await writeFile(join(root, 'note.docx'), document(`<w:p><w:r><w:t>${text}</w:t></w:r></w:p>`));
      const result = await read(root, 'note.docx', maxBytes);
      t.diagnostic(JSON.stringify({ maxBytes, output: result.output, data: result.data }));
      assert.equal(result.ok, true);
      assert.equal(result.output, expected);
      assert.ok(Buffer.byteLength(result.output) <= maxBytes);
      assert.deepEqual(result.data, { path: join(root, 'note.docx'), kind: 'docx', bytesRead: Buffer.byteLength(expected) });
    });
  });
}

test('read_file keeps the empty DOCX marker and zero extracted bytes', async () => {
  await withTempDir(async (root) => {
    await writeFile(join(root, 'empty.docx'), document('<w:p/>'));
    const result = await read(root, 'empty.docx', 1);
    assert.equal(result.output, '(empty document)');
    assert.deepEqual(result.data, { path: join(root, 'empty.docx'), kind: 'docx', bytesRead: 0 });
  });
});

test('read_file keeps global reads in every approval mode and checks credential junctions', async () => {
  await withTempDir(async (root) => {
    const workspace = join(root, 'workspace');
    const outside = join(root, 'outside');
    const credentials = join(root, '.ssh');
    await Promise.all([mkdir(workspace), mkdir(outside), mkdir(credentials)]);
    const path = join(outside, 'note.txt');
    await writeFile(path, 'outside-readable');
    await writeFile(join(credentials, 'fixture.txt'), 'test fixture');
    await symlink(outside, join(workspace, 'public-link'), 'junction');
    await symlink(credentials, join(workspace, 'private-link'), 'junction');
    for (const approval of APPROVAL_MODES) {
      const context = { workspaceRoot: workspace, approval };
      const result = await readFileTool.execute(readFileTool.validate({ path, maxBytes: 7 }), context);
      assert.equal(result.ok, true);
      assert.equal(result.output, 'outside');
      const linked = await readFileTool.execute(readFileTool.validate({ path: 'public-link/note.txt', maxBytes: 7 }), context);
      assert.equal(linked.output, 'outside');
      await assert.rejects(readFileTool.execute(readFileTool.validate({ path: join(credentials, 'fixture.txt') }), context), /Credential stores/);
      await assert.rejects(readFileTool.execute(readFileTool.validate({ path: 'private-link/fixture.txt' }), context), /Credential stores/);
    }
  });
});

test('read_file retains the filesystem error for a missing file', async () => {
  await withTempDir(async (root) => {
    await assert.rejects(read(root, 'missing.txt'), { code: 'ENOENT' });
  });
});
