'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { createHooksStore, defaultConfig } = require('../electron/hooks-config.cjs');

test('hooks store persists workspace configuration and invalidates the live agent', async () => {
  const workspace = await fs.mkdtemp(path.join(os.tmpdir(), 'yoy-hooks-workspace-'));
  let invalidated = 0;
  try {
    const store = createHooksStore({ getWorkspaceRoot: () => workspace, invalidateAgent: async () => { invalidated += 1; } });
    assert.deepEqual(await store.get(), defaultConfig());
    const saved = await store.set({
      version: 1,
      enabled: true,
      beforeTool: { enabled: true, command: 'node .aicode/hooks/check.mjs', timeoutMs: 999999 },
    });
    assert.deepEqual(saved.beforeTool, { enabled: true, command: 'node .aicode/hooks/check.mjs', timeoutMs: 120000 });
    assert.equal(invalidated, 1);
    assert.deepEqual(await store.get(), saved);
    assert.equal((await fs.readFile(path.join(workspace, '.aicode', 'hooks.json'), 'utf8')).endsWith('\n'), true);
  } finally {
    await fs.rm(workspace, { recursive: true, force: true });
  }
});

test('hooks store reports malformed commands before writing', async () => {
  const workspace = await fs.mkdtemp(path.join(os.tmpdir(), 'yoy-hooks-invalid-'));
  try {
    const store = createHooksStore({ getWorkspaceRoot: () => workspace });
    const report = store.validate({ version: 1, enabled: true, beforeTool: { enabled: true, command: '', timeoutMs: 5000 } });
    assert.equal(report.ok, false);
    assert.match(report.errors.join(' '), /beforeTool/);
    await assert.rejects(() => store.set({ version: 1, enabled: true, beforeTool: { enabled: true, command: 'ok\0bad', timeoutMs: 5000 } }), /NUL|空字节|hook/i);
  } finally {
    await fs.rm(workspace, { recursive: true, force: true });
  }
});
