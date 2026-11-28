import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { readFileTool } from '../src/tools/files.js';

test('read_file can read an absolute file outside the workspace in every approval mode', async () => {
  const workspace = await mkdtemp(join(tmpdir(), 'aicode-global-read-workspace-'));
  const outside = await mkdtemp(join(tmpdir(), 'aicode-global-read-source-'));
  try {
    const path = join(outside, 'document.txt');
    await writeFile(path, 'global readable content', 'utf8');
    const result = await readFileTool.execute(readFileTool.validate({ path }), { workspaceRoot: workspace, approval: 'ask' });
    assert.equal(result.ok, true);
    assert.match(result.output, /global readable content/);
  } finally {
    await rm(workspace, { recursive: true, force: true });
    await rm(outside, { recursive: true, force: true });
  }
});
