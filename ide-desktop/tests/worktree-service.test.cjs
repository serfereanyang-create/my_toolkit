'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { test } = require('node:test');
const { createWorktreeService } = require('../electron/worktree-service.cjs');

function git(cwd, args) {
  return execFileSync('git', ['-c', 'core.quotepath=false', ...args], { cwd, encoding: 'utf8', windowsHide: true }).trim();
}

function fixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'yoy-worktree-service-repo-'));
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'yoy-worktree-service-data-'));
  git(root, ['init', '-b', 'main']);
  git(root, ['config', 'user.email', 'yoy@example.invalid']);
  git(root, ['config', 'user.name', 'YOY Test']);
  fs.writeFileSync(path.join(root, 'README.md'), 'base\n');
  git(root, ['add', 'README.md']);
  git(root, ['commit', '-m', 'base']);
  const settings = { preferences: { worktreeAutoDelete: false, worktreeKeepLimit: 15 } };
  const opened = [];
  const service = createWorktreeService({
    userDataDir,
    getRoot: () => root,
    getSettings: async () => structuredClone(settings),
    openPath: target => { opened.push(target); },
  });
  return { root, userDataDir, settings, opened, service };
}

function cleanup(fixtureData) {
  try { git(fixtureData.root, ['worktree', 'prune']); } catch { /* cleanup below */ }
  fs.rmSync(fixtureData.userDataDir, { recursive: true, force: true });
  fs.rmSync(fixtureData.root, { recursive: true, force: true });
}

test('managed worktrees create, list, archive, restore, and reveal through the service', async () => {
  const data = fixture();
  try {
    const created = await data.service.create({ name: '文档预览' });
    assert.equal(created.ok, true, created.error);
    assert.equal(created.entry.managed, true);
    assert.equal(created.entry.detached, true);
    assert.equal(fs.existsSync(created.entry.path), true);

    const listed = await data.service.list();
    assert.equal(listed.ok, true, listed.error);
    assert.equal(listed.repositoryRoot.toLowerCase(), data.root.toLowerCase());
    assert.equal(listed.worktrees.filter(item => item.current).length, 1);
    assert.equal(listed.worktrees.some(item => item.id === created.entry.id && item.status === 'active'), true);

    const archived = await data.service.archive(created.entry.id);
    assert.equal(archived.ok, true, archived.error);
    assert.equal(fs.existsSync(created.entry.path), false);
    const afterArchive = await data.service.list();
    const archivedEntry = afterArchive.worktrees.find(item => item.id === created.entry.id);
    assert.equal(archivedEntry.status, 'archived');

    const restored = await data.service.restore(created.entry.id);
    assert.equal(restored.ok, true, restored.error);
    assert.equal(fs.existsSync(created.entry.path), true);
    await data.service.reveal(created.entry.id);
    assert.deepEqual(data.opened, [created.entry.path]);
  } finally {
    cleanup(data);
  }
});
test('retention archives only clean older managed trees and reports dirty skips', async () => {
  const data = fixture();
  try {
    data.settings.preferences.worktreeAutoDelete = true;
    data.settings.preferences.worktreeKeepLimit = 1;
    const first = await data.service.create({ name: 'first' });
    assert.equal(first.ok, true, first.error);
    const second = await data.service.create({ name: 'second' });
    assert.equal(second.ok, true, second.error);
    assert.deepEqual(second.cleanup.archived, [first.entry.id]);

    const dirty = await data.service.restore(first.entry.id);
    assert.equal(dirty.ok, true, dirty.error);
    fs.writeFileSync(path.join(first.entry.path, 'README.md'), 'dirty\n');
    const third = await data.service.create({ name: 'third' });
    assert.equal(third.ok, true, third.error);
    assert.equal(third.cleanup.skipped.some(item => item.id === first.entry.id), true);
    assert.equal(fs.existsSync(first.entry.path), true);
  } finally {
    cleanup(data);
  }
});

test('reads the latest root and retention preferences for every create', async () => {
  const data = fixture();
  const firstRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'yoy-worktree-service-root-a-'));
  const secondRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'yoy-worktree-service-root-b-'));
  try {
    data.settings.preferences.worktreeRoot = firstRoot;
    data.settings.preferences.worktreeAutoDelete = false;
    data.settings.preferences.worktreeKeepLimit = 1;
    const first = await data.service.create({ name: 'first-root' });
    assert.equal(first.ok, true, first.error);
    assert.equal(first.entry.path.startsWith(firstRoot), true);

    data.settings.preferences.worktreeRoot = secondRoot;
    const second = await data.service.create({ name: 'second-root' });
    assert.equal(second.ok, true, second.error);
    assert.equal(second.entry.path.startsWith(secondRoot), true);
    assert.deepEqual(second.cleanup, { archived: [], skipped: [] });

    let listed = await data.service.list();
    assert.equal(listed.rootDirectory.toLowerCase(), secondRoot.toLowerCase());
    assert.equal(listed.worktrees.some(item => item.id === first.entry.id && item.status === 'active'), true);
    assert.equal(listed.worktrees.some(item => item.id === second.entry.id && item.status === 'active'), true);

    data.settings.preferences.worktreeAutoDelete = true;
    const third = await data.service.create({ name: 'third-root' });
    assert.equal(third.ok, true, third.error);
    assert.equal(third.entry.path.startsWith(secondRoot), true);
    assert.deepEqual(new Set(third.cleanup.archived), new Set([first.entry.id, second.entry.id]));
    assert.deepEqual(third.cleanup.skipped, []);

    listed = await data.service.list();
    assert.equal(listed.worktrees.find(item => item.id === first.entry.id).status, 'archived');
    assert.equal(listed.worktrees.find(item => item.id === second.entry.id).status, 'archived');
    assert.equal(listed.worktrees.find(item => item.id === third.entry.id).status, 'active');
  } finally {
    try {
      const listed = await data.service.list();
      for (const entry of listed.worktrees.filter(item => item.managed && item.status === 'active' && !item.current)) {
        await data.service.archive(entry.id);
      }
    } catch {}
    cleanup(data);
    fs.rmSync(firstRoot, { recursive: true, force: true });
    fs.rmSync(secondRoot, { recursive: true, force: true });
  }
});
