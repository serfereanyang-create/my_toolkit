'use strict';
const assert = require('node:assert/strict');
const { test } = require('node:test');
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const { BackgroundAppService } = require('../electron/background-app.cjs');
const appId = '11111111-1111-4111-8111-111111111111';
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8AABAAA//8DAAf+Av0AAAAASUVORK5CYII=', 'base64');
const frame = () => ({ png: png.toString('base64'), width: 1, height: 1, windowId: 2, viewport: { width: 1, height: 1 }, windows: [{ windowId: 2, visible: false, focused: false }] });

async function fixture(action) {
  const workspace = await fs.mkdtemp(path.join(os.tmpdir(), 'app-auto-frame-'));
  const root = await fs.realpath(workspace);
  const service = new BackgroundAppService();
  const calls = [];
  const instance = { sessionId: 'owner', root, child: { connected: true }, queue: Promise.resolve(), pending: new Map(), closed: false };
  service.apps.set(appId, instance);
  let request = async operation => operation === 'screenshot' ? frame() : { ok: true, windowId: 2, windows: frame().windows };
  service.request = async (_instance, operation, input) => { calls.push({ operation, input }); return request(operation, input); };
  service.stop = async () => { instance.closed = true; service.apps.delete(appId); };
  const execute = (operation, input = {}, signal) => service.execute({ sessionId: 'owner', workspaceRoot: root, tool: `background_app_${operation}`, input: { appId, ...input }, signal });
  try { await action({ root, calls, execute, service, setRequest: value => { request = value; } }); }
  finally { await instance.queue; service.apps.clear(); await service.dispose(); await fs.rm(workspace, { recursive: true, force: true }); }
}

test('explicit screenshots preserve their original PNG contract without duplicating bytes in output or data.png', () => fixture(async ({ root, execute }) => {
  const result = await execute('screenshot');
  assert.equal(result.ok, true, result.output);
  assert.equal(result.data.png, undefined);
  assert.equal(result.output.includes(png.toString('base64')), false);
  assert.match(result.output, /已截取后台应用真实画面/);
  assert.deepEqual(await fs.readFile(path.join(root, result.data.computerImage.path)), png);
}));

for (const [operation, input] of [
  ['fill', { selector: '#field', value: 'actual input' }],
  ['click', { selector: '#apply' }],
  ['type', { text: 'typed text' }],
  ['key', { key: 'Enter' }],
]) {
  test(`${operation} automatically captures the same operated window exactly once`, () => fixture(async ({ root, calls, execute }) => {
    const result = await execute(operation, input);
    assert.equal(result.ok, true, result.output);
    assert.deepEqual(calls.map(call => call.operation), [operation, 'screenshot']);
    assert.equal(calls[1].input.windowId, 2);
    assert.equal(result.data.windowId, 2);
    assert.equal(result.data.width, 1);
    assert.equal(result.data.png, undefined);
    assert.deepEqual(await fs.readFile(path.join(root, result.data.computerImage.path)), png);
  }));
}

test('automatic updates replace one current-frame file and leave explicit screenshots immutable', () => fixture(async ({ root, execute }) => {
  const explicit = await execute('screenshot');
  const first = await execute('fill', { selector: '#field', value: 'first' });
  const second = await execute('fill', { selector: '#field', value: 'second' });
  assert.equal(first.ok, true, first.output);
  assert.equal(second.ok, true, second.output);
  assert.equal(first.data.computerImage.path, second.data.computerImage.path);
  assert.notEqual(first.data.computerImage.path, explicit.data.computerImage.path);
  assert.equal((await fs.readdir(path.join(root, '.aicode', 'screenshots'))).length, 2);
  assert.deepEqual(await fs.readFile(path.join(root, explicit.data.computerImage.path)), png);
}));

test('a capture failure preserves successful interaction and reports the frame error without retrying', () => fixture(async ({ execute, setRequest, calls }) => {
  setRequest(async operation => { if (operation === 'screenshot') throw new Error('renderer disappeared'); return { ok: true, windowId: 2 }; });
  const result = await execute('click', { selector: '#apply' });
  assert.equal(result.ok, true);
  assert.equal(result.data.screenshotError, 'renderer disappeared');
  assert.equal(result.data.computerImage, undefined);
  assert.deepEqual(calls.map(call => call.operation), ['click', 'screenshot']);
}));

test('failed interactions never trigger a screenshot', () => fixture(async ({ execute, setRequest, calls }) => {
  setRequest(async () => { throw new Error('missing input'); });
  assert.equal((await execute('click', { selector: '#missing' })).ok, false);
  assert.deepEqual(calls.map(call => call.operation), ['click']);
}));

test('cancellation during automatic capture is not upgraded into success', () => fixture(async ({ root, execute, setRequest }) => {
  let release;
  let entered;
  const started = new Promise(resolve => { entered = resolve; });
  setRequest(async operation => {
    if (operation !== 'screenshot') return { ok: true, windowId: 2 };
    entered();
    return new Promise(resolve => { release = resolve; });
  });
  const controller = new AbortController();
  const pending = execute('click', { selector: '#apply' }, controller.signal);
  await started;
  controller.abort(new Error('explicit cancellation'));
  release(frame());
  const result = await pending;
  assert.equal(result.ok, false);
  assert.match(result.output, /cancellation|取消/);
  await assert.rejects(fs.access(path.join(root, '.aicode', 'screenshots')));
}));

test('invalid PNG signatures are rejected before an artifact is published', () => fixture(async ({ execute, setRequest }) => {
  const invalid = frame();
  const bytes = Buffer.from(invalid.png, 'base64');
  bytes[7] = 11;
  invalid.png = bytes.toString('base64');
  setRequest(async () => invalid);
  const result = await execute('screenshot');
  assert.equal(result.ok, false);
  assert.match(result.output, /PNG/);
}));

test('a timed-out display capture clears its request without stopping the real application', async () => {
  const service = new BackgroundAppService({ timeoutMs: 20 });
  let stopped = 0;
  service.stop = async () => { stopped += 1; };
  const instance = { child: { connected: true, send: (_message, callback) => callback() }, sequence: 0, pending: new Map() };
  await assert.rejects(service.request(instance, 'screenshot', {}, { terminateOnTimeout: false }), /保持运行/);
  assert.equal(stopped, 0);
  assert.equal(instance.pending.size, 0);
  await service.dispose();
});

test('explicit command deadlines still stop their owned unresponsive application', async () => {
  const service = new BackgroundAppService({ timeoutMs: 20 });
  let stopped = 0;
  service.stop = async () => { stopped += 1; };
  const instance = { child: { connected: true, send: (_message, callback) => callback() }, sequence: 0, pending: new Map() };
  await assert.rejects(service.request(instance, 'click', {}), /结束该后台进程/);
  assert.equal(stopped, 1);
  assert.equal(instance.pending.size, 0);
  await service.dispose();
});
