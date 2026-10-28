'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const { execFileSync } = require('node:child_process');
const { createQualityRevisionService } = require('../electron/quality-revision.cjs');

async function fixture() {
  const base = await fs.mkdtemp(path.join(os.tmpdir(), 'yoy-quality-revision-'));
  const root = path.join(base, 'repo');
  const hooks = path.join(base, 'hooks');
  await fs.mkdir(root);
  await fs.mkdir(hooks);
  const env = { ...process.env };
  for (const name of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_COMMON_DIR', 'GIT_OBJECT_DIRECTORY', 'GIT_ALTERNATE_OBJECT_DIRECTORIES']) delete env[name];
  const run = (...args) => execFileSync('git', ['--literal-pathspecs', '-c', `core.hooksPath=${hooks}`, '-c', 'commit.gpgSign=false', '-c', 'core.autocrlf=false', '-c', 'user.name=Quality Review', '-c', 'user.email=quality@example.invalid', ...args], { cwd: root, env, windowsHide: true, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trimEnd();
  run('init', '-b', 'main');
  const cleanup = async () => {
    assert.equal(path.dirname(base).toLowerCase(), path.resolve(os.tmpdir()).toLowerCase());
    assert.ok(path.basename(base).startsWith('yoy-quality-revision-'));
    await fs.rm(base, { recursive: true, force: true });
  };
  return { base, root, run, cleanup };
}

test('content revisions identify edits, index versions and workspace scope through real Git', async context => {
  const { base, root, run, cleanup } = await fixture();
  try {
    await fs.mkdir(path.join(root, 'child'));
    await fs.writeFile(path.join(root, 'tracked.txt'), 'base');
    await fs.writeFile(path.join(root, 'child', 'local.txt'), 'inside');
    run('add', '.');
    run('commit', '-m', 'quality revision fixture');
    const service = createQualityRevisionService();
    await context.test('unchanged workspaces have stable opaque revisions', async () => {
      const first = await service.snapshot(root);
      assert.equal(first.available, true, first.error);
      assert.match(first.label, /^[a-f0-9]{64}$/);
      assert.equal(first.dirtyCount, 0);
      assert.equal((await service.snapshot(root)).label, first.label);
      assert.equal(JSON.stringify(first).includes('inside'), false);
    });
    await context.test('another edit to the same modified file changes the revision even with preserved mtime', async () => {
      const target = path.join(root, 'tracked.txt');
      await fs.writeFile(target, 'first');
      const before = await service.snapshot(root);
      const metadata = await fs.stat(target);
      await fs.writeFile(target, 'other');
      await fs.utimes(target, metadata.atime, metadata.mtime);
      const after = await service.snapshot(root);
      assert.equal(before.dirtyCount, 1);
      assert.equal(after.dirtyCount, 1);
      assert.equal(after.available, true, after.error);
      assert.notEqual(after.label, before.label);
    });
    await context.test('untracked byte changes are detected without increasing the file count', async () => {
      const target = path.join(root, 'new 中文[1].bin');
      await fs.writeFile(target, Buffer.from([0, 10, 20]));
      const before = await service.snapshot(root);
      await fs.writeFile(target, Buffer.from([0, 11, 21]));
      const after = await service.snapshot(root);
      assert.equal(after.dirtyCount, before.dirtyCount);
      assert.notEqual(after.label, before.label);
    });
    await context.test('changing only the staged version changes the revision', async () => {
      const target = path.join(root, 'tracked.txt');
      const before = await service.snapshot(root);
      await fs.writeFile(target, 'index-only-version');
      run('add', 'tracked.txt');
      await fs.writeFile(target, 'other');
      const after = await service.snapshot(root);
      assert.equal(await fs.readFile(target, 'utf8'), 'other');
      assert.equal(after.dirtyCount, before.dirtyCount);
      assert.notEqual(after.label, before.label);
    });
    await context.test('quality records cannot invalidate themselves', async () => {
      const before = await service.snapshot(root);
      await fs.mkdir(path.join(root, '.aicode', 'quality'), { recursive: true });
      await fs.writeFile(path.join(root, '.aicode', 'quality', 'latest.json'), '{"ok":true}');
      const after = await service.snapshot(root);
      assert.equal(after.label, before.label);
      assert.equal(after.dirtyCount, before.dirtyCount);
    });
    await context.test('a subdirectory snapshot excludes sibling edits', async () => {
      const child = path.join(root, 'child');
      const before = await service.snapshot(child);
      await fs.writeFile(path.join(root, 'tracked.txt'), 'sibling-change');
      assert.equal((await service.snapshot(child)).label, before.label);
      await fs.writeFile(path.join(child, 'local.txt'), 'inside changed');
      assert.notEqual((await service.snapshot(child)).label, before.label);
    });
    await context.test('deleted files remain detectable without read failures', async () => {
      const before = await service.snapshot(root);
      await fs.unlink(path.join(root, 'tracked.txt'));
      const after = await service.snapshot(root);
      assert.equal(after.available, true, after.error);
      assert.notEqual(after.label, before.label);
    });
    await context.test('byte and file limits return unknown rather than a stable success', async () => {
      for (const options of [{ maxFileBytes: 1 }, { maxTotalBytes: 1 }, { maxFiles: 0 }]) {
        const revision = await createQualityRevisionService(options).snapshot(root);
        assert.equal(revision.available, false);
        assert.equal(revision.label, '');
        assert.ok(revision.error);
      }
    });
    await context.test('junctions outside the workspace are not read as source files', async () => {
      const outside = path.join(base, 'outside');
      await fs.mkdir(outside);
      await fs.writeFile(path.join(outside, 'secret.txt'), 'OUTSIDE_SECRET_CONTENT');
      await fs.symlink(outside, path.join(root, 'escape'), process.platform === 'win32' ? 'junction' : 'dir');
      const fakeGit = {
        getStatus: async () => ({ ok: true, branch: 'main', unstaged: [{ path: 'escape/secret.txt', index: ' ', working: 'M' }], staged: [], untracked: [] }),
        getLog: async () => ({ ok: true, commits: [{ hash: 'head' }] }),
        getQualityIndexState: async () => ({ ok: true, repositoryRoot: root, entries: '' }),
      };
      const revision = await createQualityRevisionService({ git: fakeGit }).snapshot(root);
      assert.equal(revision.available, false);
      assert.match(revision.error, /工作区外/);
      assert.equal(JSON.stringify(revision).includes('OUTSIDE_SECRET_CONTENT'), false);
    });
  } finally { await cleanup(); }
});

test('unborn repositories and unavailable snapshots retain distinct meanings', async () => {
  const { root, base, cleanup } = await fixture();
  try {
    const service = createQualityRevisionService();
    const unborn = await service.snapshot(root);
    assert.equal(unborn.available, true, unborn.error);
    const plain = await service.snapshot(base);
    assert.equal(plain.available, false);
    assert.equal(plain.label, '');
    assert.equal((await service.snapshot(null)).available, false);
  } finally { await cleanup(); }
});
