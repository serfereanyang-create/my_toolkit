'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { createSettingsIntegrationsStore, inspectEnvironment, normalizeConnectionInput } = require('../electron/settings-integrations.cjs');

test('environment entries persist and reflect real project metadata', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'yoy-settings-env-'));
  const userData = await fs.mkdtemp(path.join(os.tmpdir(), 'yoy-settings-data-'));
  try {
    await fs.writeFile(path.join(root, 'package.json'), JSON.stringify({ name: 'demo-app', scripts: { dev: 'vite', test: 'vitest' } }));
    await fs.writeFile(path.join(root, 'pnpm-lock.yaml'), 'lockfileVersion: 9\n');
    let current = root;
    const service = createSettingsIntegrationsStore({ userDataDir: userData, getWorkspaceRoot: () => current });

    const added = await service.addEnvironment(root);
    assert.equal(added.name, 'demo-app');
    assert.equal(added.kind, 'node');
    assert.equal(added.packageManager, 'pnpm');
    assert.deepEqual(added.scripts, ['dev', 'test']);

    const listed = await service.listEnvironments();
    assert.equal(listed.currentPath, root);
    assert.equal(listed.entries.length, 1);
    assert.equal(listed.entries[0].exists, true);

    const duplicate = await service.addEnvironment(root);
    assert.equal(duplicate.id, added.id);
    await service.markEnvironmentOpened(added.id);
    const afterOpen = await service.listEnvironments();
    assert.ok(afterOpen.entries[0].lastOpenedAt);

    await fs.rename(path.join(root, 'package.json'), path.join(root, 'package.json.bak'));
    const refreshed = await service.refreshEnvironment(added.id).catch((error) => ({ error }));
    assert.equal(refreshed.error, null);
    assert.equal(refreshed.kind, 'folder');
    await service.removeEnvironment(added.id);
    assert.equal((await service.listEnvironments()).entries.length, 0);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
    await fs.rm(userData, { recursive: true, force: true });
  }
});

test('ssh connection records validate, persist and remove without storing secrets', async () => {
  const userData = await fs.mkdtemp(path.join(os.tmpdir(), 'yoy-settings-ssh-'));
  try {
    const service = createSettingsIntegrationsStore({ userDataDir: userData, getWorkspaceRoot: () => '' });
    const added = await service.addConnection({ label: 'dev', host: 'example.com', user: 'alice', port: 2222, identityFile: 'C:\\keys\\id_ed25519' });
    assert.equal(added.source, 'saved');
    assert.equal((await service.listConnections()).some((item) => item.id === added.id), true);
    const raw = await fs.readFile(path.join(userData, 'settings-integrations.json'), 'utf8');
    assert.equal(raw.includes('apiKey'), false);
    await service.removeConnection(added.id);
    assert.equal((await service.listConnections()).some((item) => item.id === added.id), false);
    assert.throws(() => normalizeConnectionInput({ host: 'bad host' }), /主机地址不能为空/);
  } finally {
    await fs.rm(userData, { recursive: true, force: true });
  }
});

test('environment inspection rejects files and missing paths', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'yoy-settings-inspect-'));
  const file = path.join(root, 'file.txt');
  await fs.writeFile(file, 'x');
  await assert.rejects(() => inspectEnvironment(file), /不是目录/);
  await assert.rejects(() => inspectEnvironment(path.join(root, 'missing')), /ENOENT|no such file/i);
  await fs.rm(root, { recursive: true, force: true });
});
