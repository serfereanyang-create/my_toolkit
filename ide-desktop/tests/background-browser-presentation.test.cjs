'use strict';

const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const path = require('node:path');
const { createBackgroundBrowserService } = require('../electron/background-browser.cjs');

const WORKSPACE_ROOT = path.resolve(__dirname, '..');
const OWNER = { sessionId: 'presentation-owner', browserId: 'browser_live', workspaceRoot: WORKSPACE_ROOT };
const tick = () => new Promise(resolve => setImmediate(resolve));
const delay = milliseconds => new Promise(resolve => setTimeout(resolve, milliseconds));

function deferred() {
  let resolve;
  const promise = new Promise(complete => { resolve = complete; });
  return { promise, resolve };
}

function image(label, width = 1280, height = 800) {
  return { isEmpty: () => false, getSize: () => ({ width, height }), toPNG: () => Buffer.from(label) };
}

async function bounded(promise, milliseconds = 1000) {
  let timer;
  try {
    return await Promise.race([promise, new Promise((_resolve, reject) => {
      timer = setTimeout(() => reject(new Error('Presentation operation stalled')), milliseconds);
    })]);
  } finally { clearTimeout(timer); }
}

function fixture(context, owner = OWNER) {
  const service = createBackgroundBrowserService();
  const contents = new EventEmitter();
  const win = new EventEmitter();
  const frames = [];
  const calls = { captures: 0, checkpoints: 0, invalidations: 0, closes: 0 };
  let destroyed = false;
  let currentImage = image('initial');
  const page = {
    url: 'https://example.test/original',
    workspaceRoot: service._workspaceKey(owner.workspaceRoot),
    win,
    downloads: [],
    close() { calls.closes += 1; win.destroy(); },
  };
  win.webContents = contents;
  win.isDestroyed = contents.isDestroyed = () => destroyed;
  win.getContentSize = () => [1280, 800];
  win.destroy = () => {
    if (destroyed) return;
    destroyed = true;
    contents.emit('destroyed');
    win.emit('closed');
  };
  contents.getURL = () => page.url;
  contents.executeJavaScript = async script => {
    calls.checkpoints += 1;
    assert.equal(script, 'new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))');
  };
  contents.capturePage = async (rect, options) => {
    calls.captures += 1;
    assert.equal(rect, undefined);
    assert.deepEqual(options, { stayHidden: true });
    return currentImage;
  };
  contents.invalidate = () => { calls.invalidations += 1; };
  service._session(owner.sessionId).set(owner.browserId, page);
  context.after(() => service.dispose());
  return {
    service, contents, win, page, frames, calls, owner,
    watch(callback = frame => frames.push(frame)) { return service.watchPresentation(owner, callback); },
    paint(label, width, height) {
      currentImage = image(label, width, height);
      contents.emit('paint', {}, { x: 0, y: 0, width: 1, height: 1 }, currentImage);
    },
    current(label) { currentImage = image(label); },
  };
}

function assertDetached(contents) {
  for (const event of ['paint', 'destroyed', 'render-process-gone', 'did-start-navigation']) {
    assert.equal(contents.listenerCount(event), 0, `Retained ${event} listener`);
  }
}

function pixels(frame) { return Buffer.from(frame.data, 'base64').toString(); }

async function electronProbe() {
  process.on('uncaughtException', error => { console.error(error.stack || error); process.exit(1); });
  process.on('unhandledRejection', error => { console.error(error.stack || error); process.exit(1); });
  const { app, BrowserWindow } = require('electron');
  const http = require('node:http');
  const fs = require('node:fs');
  const os = require('node:os');
  const sharp = require('sharp');
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'browser-presentation-probe-'));
  app.setPath('userData', profile);
  app.setPath('sessionData', profile);
  app.disableHardwareAcceleration();
  app.on('window-all-closed', () => {});
  const server = http.createServer((_request, response) => {
    response.writeHead(200, { 'Content-Type': 'text/html' });
    response.end('<!doctype html><style>body{margin:0;background:rgb(190,20,35)}button{width:120px;height:50px}</style><button id="green" onclick="document.body.style.background=\'rgb(30,160,70)\'">Green</button><button id="blue" onclick="document.body.style.background=\'rgb(25,70,195)\'">Blue</button>');
  });
  const service = createBackgroundBrowserService();
  let unsubscribe;
  let failed = false;
  try {
    await bounded(app.whenReady(), 10000);
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const sessionId = 'local-presentation-probe';
    const workspaceRoot = WORKSPACE_ROOT;
    const opened = await bounded(service.execute({ sessionId, workspaceRoot, tool: 'background_browser_open', input: { url: `http://127.0.0.1:${server.address().port}/` } }), 10000);
    assert.equal(opened.ok, true, opened.output);
    const browserId = opened.data.browserId;
    const owner = { sessionId, browserId, workspaceRoot };
    const frames = [];
    unsubscribe = service.watchPresentation(owner, frame => frames.push(frame));
    const nativeWindow = BrowserWindow.getAllWindows()[0];
    const contentsId = nativeWindow.webContents.id;
    const colors = [[190, 20, 35], [30, 160, 70], [25, 70, 195]];
    const samples = [];
    for (const [index, color] of colors.entries()) {
      const before = frames.length;
      if (index > 0) {
        const clicked = await bounded(service.execute({ sessionId, workspaceRoot, tool: 'background_browser_click', input: { browserId, selector: index === 1 ? '#green' : '#blue' } }));
        assert.equal(clicked.ok, true, clicked.output);
      }
      await bounded((async () => {
        let checked = index === 0 ? 0 : before;
        for (;;) {
          while (checked < frames.length) {
            const frame = frames[checked++];
            if (!frame.data) continue;
            const { data, info } = await sharp(Buffer.from(frame.data, 'base64')).removeAlpha().raw().toBuffer({ resolveWithObject: true });
            const offset = (Math.floor(info.height * 0.6) * info.width + Math.floor(info.width * 0.6)) * 3;
            const rgb = [...data.subarray(offset, offset + 3)];
            if (rgb.every((channel, channelIndex) => Math.abs(channel - color[channelIndex]) < 8)) {
              assert.equal(info.width, frame.width);
              assert.equal(info.height, frame.height);
              assert.deepEqual(service.getPresentationInfo(owner), { url: frame.url, width: frame.width, height: frame.height });
              samples.push({ sequence: frame.sequence, rgb, width: frame.width, height: frame.height });
              return;
            }
          }
          await delay(15);
        }
      })(), 4000);
      assert.equal(nativeWindow.isVisible(), false);
      assert.equal(nativeWindow.isFocused(), false);
      assert.equal(BrowserWindow.getAllWindows().length, 1);
      assert.equal(nativeWindow.webContents.id, contentsId);
    }
    await service.closeSession(sessionId);
    assert.equal(frames.at(-1).closed, true);
    const count = frames.length;
    await delay(150);
    assert.equal(frames.length, count);
    console.log(JSON.stringify({ ok: true, samples, sameWebContents: contentsId, windowsCreated: 1, closed: true, frameFiles: 0 }));
  } catch (error) {
    failed = true;
    console.error(error.stack || error);
  } finally {
    unsubscribe?.();
    await service.disposeAll();
    server.close();
    app.exit(failed ? 1 : 0);
  }
}

if (process.argv.includes('--electron-presentation-probe')) {
  void electronProbe();
} else {
  const test = require('node:test');

  test('subscription captures a fresh frame from the owned page entirely in memory', async context => {
    const fixturePage = fixture(context);
    const unsubscribe = fixturePage.watch();
    assert.equal(typeof unsubscribe, 'function');
    await tick();
    assert.deepEqual(fixturePage.frames, [{ ...OWNER, url: fixturePage.page.url, width: 1280, height: 800, sequence: 1, data: Buffer.from('initial').toString('base64'), mediaType: 'image/png' }]);
    assert.deepEqual(fixturePage.calls, { captures: 1, checkpoints: 1, invalidations: 1, closes: 0 });
    assert.deepEqual(fixturePage.service.getPresentationInfo(OWNER), { url: fixturePage.page.url, width: 1280, height: 800 });
    unsubscribe();
    unsubscribe();
    assertDetached(fixturePage.contents);
    assert.equal(fixturePage.service.status().length, 1);
  });

  test('presentation and execution crosscheck both conversation and workspace ownership', async context => {
    const fixturePage = fixture(context);
    for (const owner of [
      { ...OWNER, sessionId: 'someone-else' },
      { ...OWNER, browserId: 'browser_elsewhere' },
      { ...OWNER, workspaceRoot: path.join(WORKSPACE_ROOT, 'another-workspace') },
      { ...OWNER, workspaceRoot: undefined },
    ]) {
      assert.throws(() => fixturePage.service.watchPresentation(owner, () => {}), /工作区|会话|关闭/);
      assert.throws(() => fixturePage.service.getPresentationInfo(owner), /工作区|会话|关闭/);
      const result = await fixturePage.service.execute({ ...owner, tool: 'background_browser_inspect', input: { browserId: owner.browserId } });
      assert.equal(result.ok, false);
    }
    assert.throws(() => fixturePage.service.watchPresentation(OWNER, null), TypeError);
    assert.equal(fixturePage.calls.captures, 0);
    assertDetached(fixturePage.contents);
    fixturePage.service.watchPresentation({ ...OWNER, workspaceRoot: path.join(WORKSPACE_ROOT, 'nested', '..') }, () => {})();
    if (process.platform === 'win32') fixturePage.service.watchPresentation({ ...OWNER, workspaceRoot: WORKSPACE_ROOT.toUpperCase() }, () => {})();
  });

  test('actual paint events stream current URL, dimensions, pixels and increasing sequence', async context => {
    const fixturePage = fixture(context);
    fixturePage.contents.executeJavaScript = () => new Promise(() => {});
    fixturePage.watch();
    await tick();
    fixturePage.paint('red');
    fixturePage.page.url = 'https://example.test/next#live';
    fixturePage.paint('blue', 960, 540);
    await delay(150);
    assert.deepEqual(fixturePage.frames.map(pixels), ['red', 'blue']);
    assert.deepEqual(fixturePage.frames.map(frame => frame.sequence), [1, 2]);
    assert.equal(fixturePage.frames[1].url, fixturePage.page.url);
    assert.equal(fixturePage.frames[1].width, 960);
    assert.equal(fixturePage.frames[1].height, 540);
    assert.deepEqual(fixturePage.service.getPresentationInfo(OWNER), { url: fixturePage.page.url, width: 960, height: 540 });
    assert.equal(fixturePage.calls.captures, 0);
  });

  test('paint bursts coalesce to the latest image and encode at most eight times per second', async context => {
    const fixturePage = fixture(context);
    fixturePage.contents.executeJavaScript = () => new Promise(() => {});
    let encodings = 0;
    fixturePage.watch();
    await tick();
    context.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1000 });
    const paint = label => fixturePage.contents.emit('paint', {}, {}, { ...image(label), toPNG: () => { encodings += 1; return Buffer.from(label); } });
    paint('first');
    for (let index = 0; index < 100; index += 1) paint('burst-' + index);
    assert.deepEqual(fixturePage.frames.map(pixels), ['first']);
    context.mock.timers.tick(124);
    assert.equal(encodings, 1);
    context.mock.timers.tick(1);
    assert.deepEqual(fixturePage.frames.map(pixels), ['first', 'burst-99']);
    for (let index = 0; index < 6; index += 1) {
      paint('next-' + index);
      context.mock.timers.tick(125);
    }
    assert.equal(fixturePage.frames.length, 8);
    assert.equal(encodings, 8);
    assert.equal(fixturePage.calls.captures, 0);
  });

  test('unsubscribe cancels the fresh capture and queued paints without closing the page', async context => {
    const fixturePage = fixture(context);
    const checkpoint = deferred();
    fixturePage.contents.executeJavaScript = () => checkpoint.promise;
    const unsubscribe = fixturePage.watch();
    await tick();
    fixturePage.paint('first');
    fixturePage.paint('queued');
    unsubscribe();
    assertDetached(fixturePage.contents);
    checkpoint.resolve();
    fixturePage.paint('after-unsubscribe');
    await delay(150);
    assert.deepEqual(fixturePage.frames.map(pixels), ['first']);
    assert.equal(fixturePage.calls.captures, 0);
    assert.equal(fixturePage.calls.closes, 0);
    assert.equal(fixturePage.service.status().length, 1);
  });

  test('resubscription captures fresh state and discards a late previous capture', async context => {
    const fixturePage = fixture(context);
    const oldCapture = deferred();
    fixturePage.contents.capturePage = () => oldCapture.promise;
    const first = [];
    const unsubscribe = fixturePage.watch(frame => first.push(frame));
    await tick();
    unsubscribe();
    fixturePage.contents.capturePage = async () => image('fresh-after-resubscribe');
    fixturePage.watch();
    await tick();
    oldCapture.resolve(image('stale-before-resubscribe'));
    await tick();
    assert.deepEqual(first, []);
    assert.deepEqual(fixturePage.frames.map(pixels), ['fresh-after-resubscribe']);
  });

  test('unsubscribe before initialization starts no capture and leaves no listeners', async context => {
    const fixturePage = fixture(context);
    fixturePage.watch()();
    await tick();
    assertDetached(fixturePage.contents);
    assert.deepEqual(fixturePage.frames, []);
    assert.equal(fixturePage.calls.checkpoints, 0);
    assert.equal(fixturePage.calls.invalidations, 0);
    assert.equal(fixturePage.calls.closes, 0);
  });

  test('a late initial capture cannot replace newer paint pixels', async context => {
    const fixturePage = fixture(context);
    const capture = deferred();
    fixturePage.contents.capturePage = () => capture.promise;
    fixturePage.watch();
    await tick();
    fixturePage.paint('new-paint');
    capture.resolve(image('old-capture'));
    await delay(150);
    assert.deepEqual(fixturePage.frames.map(pixels), ['new-paint']);
  });

  test('watchers share the paint listener while a new subscriber receives only fresh frames', async context => {
    const fixturePage = fixture(context);
    fixturePage.contents.executeJavaScript = () => new Promise(() => {});
    const unsubscribe = fixturePage.watch();
    await tick();
    fixturePage.paint('seen');
    fixturePage.paint('before-second-watcher');
    const second = [];
    const unsubscribeSecond = fixturePage.watch(frame => second.push(frame));
    await tick();
    assert.equal(fixturePage.contents.listenerCount('paint'), 2);
    await delay(150);
    assert.deepEqual(second, []);
    unsubscribe();
    fixturePage.paint('both-current');
    await delay(150);
    assert.deepEqual(second.map(pixels), ['both-current']);
    unsubscribeSecond();
    assertDetached(fixturePage.contents);
  });

  for (const ending of ['close', 'closeSession', 'disposeAll', 'dispose', 'window-closed', 'contents-destroyed', 'renderer-crashed']) {
    test(ending + ' sends exactly one closed marker and isolates late capture and paint', async context => {
      const fixturePage = fixture(context);
      const capture = deferred();
      fixturePage.contents.capturePage = () => capture.promise;
      fixturePage.watch();
      await tick();
      fixturePage.paint('before-close');
      fixturePage.paint('queued-before-close');
      if (ending === 'close') assert.equal((await fixturePage.service.execute({ ...OWNER, tool: 'background_browser_close', input: { browserId: OWNER.browserId } })).ok, true);
      else if (ending === 'closeSession') await fixturePage.service.closeSession(OWNER.sessionId);
      else if (ending === 'disposeAll') await fixturePage.service.disposeAll();
      else if (ending === 'dispose') fixturePage.service.dispose();
      else if (ending === 'window-closed') fixturePage.win.emit('closed');
      else if (ending === 'contents-destroyed') fixturePage.contents.emit('destroyed');
      else fixturePage.contents.emit('render-process-gone', {}, { reason: 'crashed' });
      assertDetached(fixturePage.contents);
      assert.equal(fixturePage.frames.length, 2);
      const marker = fixturePage.frames[1];
      assert.equal(marker.closed, true);
      assert.equal(marker.data, '');
      assert.equal(marker.sequence, 2);
      assert.equal(marker.sessionId, OWNER.sessionId);
      assert.equal(marker.browserId, OWNER.browserId);
      assert.equal(marker.workspaceRoot, OWNER.workspaceRoot);
      if (ending === 'renderer-crashed') assert.match(marker.error, /crashed/);
      capture.resolve(image('late-capture'));
      fixturePage.paint('late-paint');
      await delay(150);
      assert.equal(fixturePage.frames.length, 2);
    });
  }

  test('workspace disposal cannot send a late old frame into a replacement page subscription', async context => {
    const fixturePage = fixture(context);
    const oldCapture = deferred();
    fixturePage.contents.capturePage = () => oldCapture.promise;
    fixturePage.watch();
    await tick();
    await fixturePage.service.disposeAll();
    const nextRoot = path.join(WORKSPACE_ROOT, 'next');
    const nextOwner = { ...OWNER, workspaceRoot: nextRoot };
    const next = fixture(context, nextOwner);
    fixturePage.service._session(OWNER.sessionId).set(OWNER.browserId, next.page);
    const frames = [];
    const unsubscribe = fixturePage.service.watchPresentation(nextOwner, frame => frames.push(frame));
    await tick();
    oldCapture.resolve(image('old-workspace'));
    fixturePage.paint('old-workspace-paint');
    await delay(150);
    assert.deepEqual(frames.map(pixels), ['initial']);
    assert.equal(frames[0].workspaceRoot, nextRoot);
    assert.equal(fixturePage.frames.length, 1);
    assert.equal(fixturePage.frames[0].closed, true);
    unsubscribe();
  });

  test('hung initial capture times out, keeps paint live and releases the capture lock', async context => {
    const fixturePage = fixture(context);
    fixturePage.service._presentationCaptureTimeoutMs = 25;
    const checkpoint = deferred();
    fixturePage.contents.executeJavaScript = () => checkpoint.promise;
    fixturePage.watch();
    await delay(60);
    assert.match(fixturePage.frames[0].error, /超时/);
    assert.equal(fixturePage.frames[0].closed, undefined);
    fixturePage.paint('still-live');
    await delay(140);
    assert.equal(pixels(fixturePage.frames.at(-1)), 'still-live');
    checkpoint.resolve();
    await tick();
    assert.equal(fixturePage.calls.captures, 0);
    const { captureOffscreenPage } = require('../electron/offscreen-capture.cjs');
    assert.equal((await bounded(captureOffscreenPage(fixturePage.contents))).png.toString(), 'still-live');
  });

  test('hung agent operations cannot block subscription, paint or unsubscribe', async context => {
    const fixturePage = fixture(context);
    const started = deferred();
    const hungOperation = deferred();
    fixturePage.service.inspect = async () => { started.resolve(); return hungOperation.promise; };
    const operation = fixturePage.service.execute({ ...OWNER, tool: 'background_browser_inspect', input: { browserId: OWNER.browserId } });
    await bounded(started.promise);
    fixturePage.contents.invalidate = () => fixturePage.paint('initial');
    const unsubscribe = fixturePage.watch();
    await tick();
    assert.deepEqual(fixturePage.frames.map(pixels), ['initial']);
    fixturePage.paint('while-agent-hung');
    await delay(150);
    assert.equal(pixels(fixturePage.frames.at(-1)), 'while-agent-hung');
    unsubscribe();
    assertDetached(fixturePage.contents);
    await fixturePage.service.closeSession(OWNER.sessionId);
    assert.equal((await bounded(operation)).ok, false);
    hungOperation.resolve({ ok: true });
  });

  test('unsubscribing during a hung native capture immediately releases screenshot ownership', async context => {
    const fixturePage = fixture(context);
    const capture = deferred();
    fixturePage.contents.capturePage = () => capture.promise;
    const unsubscribe = fixturePage.watch();
    await tick();
    unsubscribe();
    assertDetached(fixturePage.contents);
    fixturePage.contents.capturePage = async () => image('legacy-screenshot');
    const { captureOffscreenPage } = require('../electron/offscreen-capture.cjs');
    assert.equal((await bounded(captureOffscreenPage(fixturePage.contents))).png.toString(), 'legacy-screenshot');
    capture.resolve(image('late'));
    await tick();
    assert.deepEqual(fixturePage.frames, []);
  });

  test('a hung native presentation capture has a deadline and accepts subsequent paints', async context => {
    const fixturePage = fixture(context);
    const capture = deferred();
    fixturePage.service._presentationCaptureTimeoutMs = 25;
    fixturePage.contents.capturePage = () => capture.promise;
    fixturePage.watch();
    await delay(60);
    assert.match(fixturePage.frames[0].error, /超时/);
    fixturePage.paint('paint-after-native-timeout');
    capture.resolve(image('late-native-surface'));
    await delay(140);
    assert.deepEqual(fixturePage.frames.filter(frame => frame.data).map(pixels), ['paint-after-native-timeout']);
  });

  test('legacy screenshot preempts an initial capture and retains its file and image contract', async context => {
    const fixturePage = fixture(context);
    const checkpoint = deferred();
    fixturePage.contents.executeJavaScript = () => checkpoint.promise;
    fixturePage.watch();
    await tick();
    const fs = require('node:fs/promises');
    const writes = [];
    context.mock.method(fs, 'mkdir', async directory => { assert.equal(directory, path.join(WORKSPACE_ROOT, '.aicode', 'screenshots')); });
    context.mock.method(fs, 'writeFile', async (destination, png) => { writes.push({ destination, png }); });
    fixturePage.contents.executeJavaScript = async () => undefined;
    const screenshot = await bounded(fixturePage.service.execute({ ...OWNER, tool: 'background_browser_screenshot', input: { browserId: OWNER.browserId } }));
    assert.equal(screenshot.ok, true, screenshot.output);
    assert.equal(screenshot.data.hidden, true);
    assert.equal(screenshot.data.browserId, OWNER.browserId);
    assert.equal(screenshot.data.computerImage.mediaType, 'image/png');
    assert.equal(pixels(screenshot.data.computerImage), 'initial');
    assert.match(screenshot.data.computerImage.path, /^\.aicode\/screenshots\/bg-.+\.png$/);
    assert.equal(writes.length, 1);
    assert.equal(writes[0].destination, path.join(WORKSPACE_ROOT, screenshot.data.computerImage.path));
    assert.equal(writes[0].png.toString(), 'initial');
    checkpoint.resolve();
    await tick();
    fixturePage.paint('live-after-screenshot');
    await delay(150);
    assert.deepEqual(fixturePage.frames.map(pixels), ['initial', 'live-after-screenshot']);
    assert.equal(writes.length, 1);
  });

  test('agent input preempts a presentation debugger capture before using the same renderer', async context => {
    const fixturePage = fixture(context);
    let attached = false;
    let detaches = 0;
    const capture = deferred();
    const capturing = deferred();
    fixturePage.contents.debugger = {
      isAttached: () => attached,
      attach() { attached = true; },
      detach() { attached = false; detaches += 1; },
      sendCommand(method) {
        if (method === 'Page.captureScreenshot') { capturing.resolve(); return capture.promise; }
        return Promise.resolve();
      },
    };
    fixturePage.watch();
    await bounded(capturing.promise);
    fixturePage.service.click = async () => {
      assert.equal(attached, false, 'presentation still owns the native input debugger');
      assert.equal(detaches, 1);
      fixturePage.contents.debugger.attach();
      await tick();
      assert.equal(attached, true);
      fixturePage.contents.debugger.detach();
      return { ok: true };
    };
    assert.equal((await bounded(fixturePage.service.execute({ ...OWNER, tool: 'background_browser_click', input: { browserId: OWNER.browserId, selector: '#button' } }))).ok, true);
    fixturePage.service.dispose();
    capture.resolve({ data: Buffer.from('late-cdp').toString('base64') });
    await tick();
    assert.equal(fixturePage.frames.length, 1);
    assert.equal(fixturePage.frames[0].closed, true);
  });

  test('subscription during native input uses paint immediately and defers capture until input ends', async context => {
    const fixturePage = fixture(context);
    const started = deferred();
    const release = deferred();
    fixturePage.service.click = async () => {
      started.resolve();
      await release.promise;
      return { ok: true };
    };
    const operation = fixturePage.service.execute({ ...OWNER, tool: 'background_browser_click', input: { browserId: OWNER.browserId, selector: '#button' } });
    await bounded(started.promise);
    fixturePage.contents.invalidate = () => fixturePage.paint('paint-during-input');
    fixturePage.watch();
    await tick();
    assert.deepEqual(fixturePage.frames.map(pixels), ['paint-during-input']);
    assert.equal(fixturePage.calls.checkpoints, 0);
    assert.equal(fixturePage.calls.captures, 0);
    release.resolve();
    assert.equal((await bounded(operation)).ok, true);
    await tick();
    assert.equal(fixturePage.calls.captures, 1);
  });

  test('one throwing or rejected callback does not interrupt another subscriber', async context => {
    const fixturePage = fixture(context);
    fixturePage.watch(() => { throw new Error('consumer disconnected'); });
    fixturePage.watch(() => Promise.reject(new Error('async consumer disconnected')));
    fixturePage.watch();
    await tick();
    fixturePage.paint('survivor');
    await delay(150);
    assert.deepEqual(fixturePage.frames.map(pixels), ['initial', 'survivor']);
    assert.equal(fixturePage.calls.closes, 0);
  });

  test('reentrant close in a callback never sends a later open frame to another watcher', async context => {
    const fixturePage = fixture(context);
    fixturePage.contents.executeJavaScript = () => new Promise(() => {});
    fixturePage.watch(frame => { if (!frame.closed) void fixturePage.service.closeSession(OWNER.sessionId); });
    fixturePage.watch();
    await tick();
    fixturePage.paint('closing');
    assert.equal(fixturePage.frames.length, 1);
    assert.equal(fixturePage.frames[0].closed, true);
    assertDetached(fixturePage.contents);
  });

  test('empty paint images are ignored and a disposed service refuses new watchers', async context => {
    const fixturePage = fixture(context);
    fixturePage.watch();
    await tick();
    fixturePage.contents.emit('paint', {}, {}, { isEmpty: () => true });
    fixturePage.contents.emit('paint', {}, {}, image('zero', 0, 0));
    await delay(150);
    assert.deepEqual(fixturePage.frames.map(pixels), ['initial']);
    fixturePage.service.dispose();
    assert.throws(() => fixturePage.watch(), /退出/);
    assert.throws(() => fixturePage.service.getPresentationInfo(OWNER), /退出/);
  });
}
