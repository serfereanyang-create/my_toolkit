'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { AgentBridge } = require('../electron/agent-bridge.cjs');

function fixture(timeout = 1000) {
  const bridge = new AgentBridge({ cliRoot: 'C:/fixture/cli', workspaceRoot: 'C:/fixture/workspace', sessionDir: 'C:/fixture/workspace/.aicode/sessions', provider: 'mock', model: 'mock', guardResponseTimeoutMs: timeout });
  const child = new EventEmitter();
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  const writes = [];
  child.stdin = { writable: true, write: text => writes.push(JSON.parse(text)) };
  child.kill = () => queueMicrotask(() => child.emit('exit', 0));
  bridge.attach(child);
  const emit = event => child.stdout.emit('data', `${JSON.stringify(event)}\n`);
  emit({ type: 'bridge_ready', sessionId: 'sess_guard_fixture' });
  const prompt = requestId => emit({ type: 'guard_confirmation_needed', requestId, title: 'Review', question: 'Proceed?', options: [{ label: '继续' }, { label: '取消' }] });
  return { bridge, child, writes, emit, prompt };
}

test('guard responses wait for the matching CLI resolution instead of acknowledging a write', async () => {
  const { bridge, writes, emit, prompt } = fixture();
  prompt('guard-1');
  let settled = false;
  const result = bridge.guardConfirmation('guard-1', '继续').then(value => { settled = true; return value; });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(writes.length, 1);
  assert.equal(settled, false);
  emit({ type: 'guard_confirmation_resolved', requestId: 'another-guard' });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(settled, false);
  emit({ type: 'guard_confirmation_resolved', requestId: 'guard-1' });
  assert.equal(await result, true);
  await bridge.dispose();
});

test('unknown requests and invalid labels never reach the child stdin', async () => {
  const { bridge, prompt, writes } = fixture();
  await assert.rejects(bridge.guardConfirmation('missing', '继续'), /失效/);
  prompt('guard-1');
  await assert.rejects(bridge.guardConfirmation('guard-1', 'unlisted label'), /选项|无效/);
  assert.equal(writes.length, 0);
  await bridge.dispose();
});

test('duplicate pending responses are refused without a second send', async () => {
  const { bridge, prompt, writes, emit } = fixture();
  prompt('guard-1');
  const first = bridge.guardConfirmation('guard-1', '继续');
  await new Promise(resolve => setImmediate(resolve));
  await assert.rejects(bridge.guardConfirmation('guard-1', '取消'), /等待|处理中|正在/);
  assert.equal(writes.length, 1);
  emit({ type: 'guard_confirmation_resolved', requestId: 'guard-1' });
  await first;
  await bridge.dispose();
});

test('process exit rejects an unanswered guard response without waiting for a timer', async () => {
  const { bridge, child, prompt } = fixture();
  prompt('guard-1');
  const result = assert.rejects(bridge.guardConfirmation('guard-1', '继续'), /断开|退出|失效/);
  await new Promise(resolve => setImmediate(resolve));
  child.emit('exit', 1);
  await result;
  assert.equal(bridge.guardPending.size, 0);
});

test('missing acknowledgements fail in a bounded time and remain explicitly retryable', async () => {
  const { bridge, prompt, emit } = fixture(25);
  prompt('guard-1');
  await assert.rejects(bridge.guardConfirmation('guard-1', '继续'), /超时|未确认|没有确认/);
  const retry = bridge.guardConfirmation('guard-1', '继续');
  await new Promise(resolve => setImmediate(resolve));
  emit({ type: 'guard_confirmation_resolved', requestId: 'guard-1' });
  assert.equal(await retry, true);
  await bridge.dispose();
});

test('synchronous child acknowledgements are not lost between send and wait', async () => {
  const { bridge, child, prompt, emit } = fixture();
  prompt('guard-1');
  child.stdin.write = () => emit({ type: 'guard_confirmation_resolved', requestId: 'guard-1' });
  assert.equal(await bridge.guardConfirmation('guard-1', '继续'), true);
  await bridge.dispose();
});

test('a reconnect invalidates the waiting choice instead of accepting a later old resolution', async () => {
  const { bridge, prompt, emit } = fixture();
  prompt('guard-1');
  const rejected = assert.rejects(bridge.guardConfirmation('guard-1', '继续'), /重新连接|失效/);
  await new Promise(resolve => setImmediate(resolve));
  emit({ type: 'bridge_ready', sessionId: 'sess_guard_fixture' });
  await rejected;
  assert.equal(bridge.guardPending.size, 0);
  emit({ type: 'guard_confirmation_resolved', requestId: 'guard-1' });
  assert.equal(bridge.guardResponses.size, 0);
  await bridge.dispose();
});

test('a failed stdin write releases the response waiter and permits an explicit retry', async () => {
  const { bridge, child, prompt, emit } = fixture();
  prompt('guard-1');
  child.stdin.write = () => { throw new Error('GUARD_SEND_FAILED'); };
  await assert.rejects(bridge.guardConfirmation('guard-1', '继续'), /GUARD_SEND_FAILED/);
  assert.equal(bridge.guardResponses.size, 0);
  child.stdin.write = () => emit({ type: 'guard_confirmation_resolved', requestId: 'guard-1' });
  assert.equal(await bridge.guardConfirmation('guard-1', '继续'), true);
  await bridge.dispose();
});
