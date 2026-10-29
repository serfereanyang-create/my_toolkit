'use strict';
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');
const { classifyInvalidation, shouldRetireAfter } = require('../electron/session-invalidation.cjs');

/*
 * `settings.set` invalidates the live CLI children whenever a spawn-time
 * preference changes (model, approval, plugin scope, …). It used to dispose
 * every child at once, including one with a turn in flight: picking a model
 * mid-task killed the tool call, closed the turn card and dropped the bridge.
 *
 * The split is a decision table, so it is tested as one:
 *   - idle children are disposed immediately (the original behaviour);
 *   - busy children are marked and retired on their next turn_done/agent_offline.
 */
test('idle children are disposed now, busy children deferred', () => {
  const idle = { id: 'sess-idle', turnActive: false };
  const busy = { id: 'sess-busy', turnActive: true };
  const { disposeNow, defer } = classifyInvalidation([idle, busy]);
  assert.deepEqual(disposeNow, [idle]);
  assert.deepEqual(defer, [busy]);
});

test('an empty or malformed list never throws', () => {
  assert.deepEqual(classifyInvalidation([]), { disposeNow: [], defer: [] });
  assert.deepEqual(classifyInvalidation(undefined), { disposeNow: [], defer: [] });
  assert.deepEqual(classifyInvalidation([null, { id: 'a', turnActive: false }]).disposeNow, [{ id: 'a', turnActive: false }]);
});

test('a busy bridge retires on turn_done or agent_offline, never on anything else', () => {
  assert.equal(shouldRetireAfter({ type: 'turn_done' }), true);
  // The child died before its done arrived: waiting longer would leak it.
  assert.equal(shouldRetireAfter({ type: 'agent_offline' }), true);
  for (const type of ['turn_start', 'tool_start', 'tool_result', 'assistant_delta', 'info', 'error', 'bridge_ready']) {
    assert.equal(shouldRetireAfter({ type }), false, `${type} must not retire a bridge`);
  }
  assert.equal(shouldRetireAfter(null), false);
});

test('ipc.cjs can reach the guard-confirmation handler the manager now provides', () => {
  // Regression: `ipcMain.handle('agent.guardConfirmation')` called
  // `agentManager.guardConfirmation`, which main.cjs never defined, so every
  // answer rejected with "not a function" and the blocking card could not be
  // cleared. Static check because main.cjs cannot be required under node --test.
  const main = readFileSync(path.join(__dirname, '..', 'electron', 'main.cjs'), 'utf8');
  const ipc = readFileSync(path.join(__dirname, '..', 'electron', 'ipc.cjs'), 'utf8');
  const calls = [...ipc.matchAll(/agentManager\.([A-Za-z_$][\w$]*)\s*\(/g)].map((match) => match[1]);
  const missing = [...new Set(calls)].filter((name) =>
    !new RegExp(`(?:^|\\n)\\s{4}(?:async\\s+)?${name}\\s*\\(`, 'm').test(main));
  assert.deepEqual(missing, [], `main.cjs defines no agentManager.${missing.join(', agentManager.')}`);
});
