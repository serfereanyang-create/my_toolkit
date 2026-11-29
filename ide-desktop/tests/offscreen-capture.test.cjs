'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { captureOffscreenPage } = require('../electron/offscreen-capture.cjs');

const frame = name => ({ name, isEmpty: () => false, getSize: () => ({ width: 80, height: 60 }), toPNG: () => Buffer.from(name) });
function fixture() {
  const contents = new EventEmitter();
  contents.isDestroyed = () => false;
  contents.executeJavaScript = async () => undefined;
  contents.capturePage = async () => frame('current');
  contents.invalidate = () => {};
  return contents;
}
const tick = () => new Promise(resolve => setImmediate(resolve));
function assertClean(contents) {
  for (const name of ['paint', 'destroyed', 'render-process-gone', 'did-start-navigation']) assert.equal(contents.listenerCount(name), 0, `retained ${name}`);
}

test('capture encodes the accepted image and explicitly keeps hidden pages hidden', async () => {
  const contents = fixture();
  contents.capturePage = async (rect, options) => { assert.equal(rect, undefined); assert.deepEqual(options, { stayHidden: true }); return frame('surface'); };
  const result = await captureOffscreenPage(contents);
  assert.equal(result.png.toString(), 'surface');
  assert.equal(result.visuallyVerified, false);
  assertClean(contents);
});

test('a layout checkpoint captures hidden native views whose animation frames never run', async () => {
  const contents = fixture();
  contents.executeJavaScript = script => script.includes('requestAnimationFrame') ? new Promise(() => {}) : Promise.resolve(80);
  const result = await captureOffscreenPage(contents, { timeoutMs: 100, checkpoint: 'layout' });
  assert.equal(result.png.toString(), 'current');
  assertClean(contents);
});

test('native capture bypasses a debugger surface when requested', async () => {
  const contents = fixture();
  contents.debugger = { isAttached: () => false, attach: () => { throw new Error('debugger must not be touched'); } };
  const result = await captureOffscreenPage(contents, { captureMethod: 'native' });
  assert.equal(result.png.toString(), 'current');
  assertClean(contents);
});

test('invalid checkpoints are rejected without leaving a pending capture behind', async () => {
  const contents = fixture();
  await assert.rejects(captureOffscreenPage(contents, { checkpoint: 'skip' }), /检查点/);
  assert.equal((await captureOffscreenPage(contents)).png.toString(), 'current');
  assertClean(contents);
});

test('old invalidation frames are rejected until the target pixels arrive', async () => {
  const contents = fixture();
  contents.capturePage = async () => frame('old-surface');
  contents.invalidate = () => {
    contents.emit('paint', {}, {}, frame('old-backing'));
    setImmediate(() => contents.emit('paint', {}, {}, frame('target')));
  };
  const result = await captureOffscreenPage(contents, { acceptFrame: image => image.name === 'target' });
  assert.equal(result.png.toString(), 'target');
  assert.equal(result.visuallyVerified, true);
  assert.ok(result.candidates >= 2);
  assertClean(contents);
});

test('only old frames reach the total deadline instead of returning stale success', async () => {
  const contents = fixture();
  contents.invalidate = () => contents.emit('paint', {}, {}, frame('old-backing'));
  await assert.rejects(captureOffscreenPage(contents, { timeoutMs: 20, acceptFrame: () => false }), /目标状态/);
  assertClean(contents);
  assert.equal((await captureOffscreenPage(contents)).png.toString(), 'current');
});

test('a hung renderer checkpoint is covered by the total timeout', async () => {
  const contents = fixture();
  let called = false;
  contents.executeJavaScript = () => new Promise(() => {});
  contents.capturePage = async () => { called = true; return frame('late'); };
  await assert.rejects(captureOffscreenPage(contents, { timeoutMs: 20 }), /超时/);
  assert.equal(called, false);
  assertClean(contents);
});

test('a hung native capture is covered by the same total timeout', async () => {
  const contents = fixture();
  contents.capturePage = () => new Promise(() => {});
  await assert.rejects(captureOffscreenPage(contents, { timeoutMs: 20 }), /超时/);
  assertClean(contents);
});

test('an asynchronous acceptance check cannot outlive the capture deadline', async () => {
  const contents = fixture();
  await assert.rejects(captureOffscreenPage(contents, { timeoutMs: 20, acceptFrame: () => new Promise(() => {}) }), /目标状态/);
  assertClean(contents);
});

test('cancellation removes listeners and a late checkpoint never starts a capture', async () => {
  const contents = fixture();
  const controller = new AbortController();
  let checkpoint;
  let captured = false;
  contents.executeJavaScript = () => new Promise(resolve => { checkpoint = resolve; });
  contents.capturePage = async () => { captured = true; return frame('late'); };
  const cancelled = assert.rejects(captureOffscreenPage(contents, { signal: controller.signal }), /requested-stop/);
  controller.abort(new Error('requested-stop'));
  await cancelled;
  checkpoint();
  await tick();
  assert.equal(captured, false);
  assertClean(contents);
});

test('destroyed pages and renderer crashes reject the capture and release ownership', async () => {
  for (const event of ['destroyed', 'render-process-gone']) {
    const contents = fixture();
    contents.executeJavaScript = () => new Promise(() => {});
    const result = assert.rejects(captureOffscreenPage(contents), /关闭|退出/);
    contents.emit(event);
    await result;
    assertClean(contents);
  }
});

test('main-frame navigation refuses a cross-page screenshot while hash navigation is allowed', async () => {
  const contents = fixture();
  let checkpoint;
  contents.executeJavaScript = () => new Promise(resolve => { checkpoint = resolve; });
  const capture = captureOffscreenPage(contents);
  contents.emit('did-start-navigation', {}, 'https://fixture/#next', true, true);
  checkpoint();
  assert.equal((await capture).png.toString(), 'current');
  const navigating = assert.rejects(captureOffscreenPage(contents), /导航/);
  contents.emit('did-start-navigation', {}, 'https://fixture/next', false, true);
  await navigating;
  assertClean(contents);
});

test('overlapping captures fail explicitly without stealing frames or removing the active listeners', async () => {
  const contents = fixture();
  let checkpoint;
  contents.executeJavaScript = () => new Promise(resolve => { checkpoint = resolve; });
  const first = captureOffscreenPage(contents);
  await assert.rejects(captureOffscreenPage(contents), /正在截图/);
  assert.equal(contents.listenerCount('destroyed'), 1);
  checkpoint();
  await first;
  assertClean(contents);
});

test('empty images and failed encoders reject rather than returning unusable PNGs', async () => {
  for (const image of [{ ...frame('empty'), isEmpty: () => true }, { ...frame('empty'), toPNG: () => Buffer.alloc(0) }, { ...frame('error'), toPNG: () => { throw new Error('encode-failed'); } }]) {
    const contents = fixture();
    contents.capturePage = async () => image;
    await assert.rejects(captureOffscreenPage(contents), /画面|编码|encode-failed/);
    assertClean(contents);
  }
});

test('pre-aborted, closed, or invalid requests never install listeners', async () => {
  const contents = fixture();
  const controller = new AbortController();
  controller.abort(new Error('pre-aborted'));
  await assert.rejects(captureOffscreenPage(contents, { signal: controller.signal }), /pre-aborted/);
  await assert.rejects(captureOffscreenPage(contents, { timeoutMs: 0 }), /期限/);
  contents.isDestroyed = () => true;
  await assert.rejects(captureOffscreenPage(contents), /关闭/);
  assertClean(contents);
});

function debuggerFixture(attached = false) {
  const contents = fixture();
  const calls = [];
  contents.debugger = {
    isAttached: () => attached,
    attach: version => { attached = true; calls.push(['attach', version]); },
    detach: () => { attached = false; calls.push(['detach']); },
    sendCommand: async (name, options) => { calls.push([name, options]); return name === 'Page.captureScreenshot' ? { data: Buffer.from('cdp-pixels').toString('base64') } : {}; },
  };
  return { contents, calls, decode: bytes => frame(bytes.toString()) };
}

test('CDP captures the compositor surface and releases only the debugger it attached', async () => {
  const { contents, calls, decode } = debuggerFixture();
  const result = await captureOffscreenPage(contents, { imageFromBuffer: decode });
  assert.equal(result.method, 'cdp-surface');
  assert.equal(result.png.toString(), 'cdp-pixels');
  assert.deepEqual(calls, [['attach', '1.3'], ['Page.enable', undefined], ['Page.captureScreenshot', { format: 'png', fromSurface: true, captureBeyondViewport: false }], ['detach']]);
  assertClean(contents);
});

test('an existing debugger connection is preserved after capture', async () => {
  const { contents, calls, decode } = debuggerFixture(true);
  await captureOffscreenPage(contents, { imageFromBuffer: decode });
  assert.equal(contents.debugger.isAttached(), true);
  assert.equal(calls.some(([name]) => name === 'attach' || name === 'detach'), false);
  assertClean(contents);
});

test('a hung CDP request times out and detaches its owned session', async () => {
  const { contents, decode } = debuggerFixture();
  contents.debugger.sendCommand = () => new Promise(() => {});
  await assert.rejects(captureOffscreenPage(contents, { timeoutMs: 20, imageFromBuffer: decode }), /超时/);
  assert.equal(contents.debugger.isAttached(), false);
  assertClean(contents);
});

test('CDP failure is explicit rather than silently returning a cached native surface', async () => {
  const { contents, decode } = debuggerFixture();
  contents.debugger.sendCommand = async () => { throw new Error('CDP_CAPTURE_REJECTED'); };
  contents.capturePage = async () => { assert.fail('Must not silently fall back to stale surface'); };
  await assert.rejects(captureOffscreenPage(contents, { imageFromBuffer: decode }), /CDP_CAPTURE_REJECTED/);
  assert.equal(contents.debugger.isAttached(), false);
  assertClean(contents);
});

test('a native debugger detach failure cannot strand the completed capture lock', async () => {
  const { contents, decode } = debuggerFixture();
  contents.debugger.detach = () => { throw new Error('detach-raced-with-close'); };
  assert.equal((await captureOffscreenPage(contents, { imageFromBuffer: decode })).png.toString(), 'cdp-pixels');
  assertClean(contents);
  assert.equal((await captureOffscreenPage(contents, { imageFromBuffer: decode })).png.toString(), 'cdp-pixels');
});
