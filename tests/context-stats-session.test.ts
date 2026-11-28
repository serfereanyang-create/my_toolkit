import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { SessionStore } from '../src/session/store.js';

test('session persistence keeps the context snapshot and tool scope floor', async (context) => {
  const root = await mkdtemp(join(tmpdir(), 'aicode-context-session-'));
  context.after(() => rm(root, { recursive: true, force: true }));
  const store = new SessionStore(join(root, 'sessions'));
  const session = await store.create({ provider: 'mock', model: 'fixture', workspaceRoot: root });
  session.toolScopeFloor = 'full';
  session.contextStats = {
    provider: 'mock',
    model: 'fixture',
    inputTokens: 82000,
    outputTokens: 120,
    providerCacheReported: true,
    cacheReadTokens: 64000,
    cacheCreationTokens: 0,
  };
  session.lastCacheStats = { ...session.contextStats, cacheReadTokens: 64000 };
  await store.save(session);

  const restored = await store.load(session.id);
  assert.equal(restored.toolScopeFloor, 'full');
  assert.deepEqual(restored.contextStats, session.contextStats);
  assert.deepEqual(restored.lastCacheStats, session.lastCacheStats);
});
