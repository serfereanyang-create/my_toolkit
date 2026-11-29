'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs/promises');
const fsSync = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const Module = require('node:module');

const SOURCE_PATH = path.resolve(__dirname, '../electron/background-browser.cjs');
const SOURCE_RECORD = process.env.YOY_ARMED_DOWNLOAD_SOURCE_LOG;
const sourceRecord = SOURCE_RECORD
  ? JSON.parse(fsSync.readFileSync(SOURCE_RECORD, 'utf8').replace(/^\uFEFF/, ''))
  : null;
const productSource = sourceRecord?.source ?? fsSync.readFileSync(SOURCE_PATH, 'utf8');
const sourceHash = crypto.createHash('sha256').update(productSource).digest('hex');
if (sourceRecord) assert.equal(sourceHash.toLowerCase(), sourceRecord.sourceSha256.toLowerCase());
console.log('armed-download source=' + (SOURCE_RECORD || SOURCE_PATH) + ' sha256=' + sourceHash);

function deferred() {
  let resolvePromise;
  let rejectPromise;
  const promise = new Promise((resolve, reject) => {
    resolvePromise = resolve;
    rejectPromise = reject;
  });
  promise.catch(() => undefined);
  return { promise, resolve: resolvePromise, reject: rejectPromise };
}

function observe(promise) {
  const observed = { promise, settled: false, result: undefined };
  promise.then(result => {
    observed.settled = true;
    observed.result = result;
  }, () => { observed.settled = true; });
  return observed;
}

async function drain() {
  for (let turn = 0; turn < 12; turn += 1) await Promise.resolve();
  await new Promise(resolve => setImmediate(resolve));
}

function response(bytes) {
  return {
    ok: true,
    status: 200,
    headers: { get: header => header === 'content-type' ? 'application/octet-stream' : '' },
    arrayBuffer: async () => Buffer.from(bytes),
  };
}

class MockDownloadItem extends EventEmitter {
  constructor(url, name, bytes = 0) {
    super();
    this.url = url;
    this.filename = name;
    this.bytes = bytes;
    this.cancelCount = 0;
    this.savedPath = null;
    this.emitDoneOnCancel = false;
  }
  getFilename() { return this.filename; }
  getURL() { return this.url; }
  getReceivedBytes() { return this.bytes; }
  getMimeType() { return 'application/octet-stream'; }
  setSavePath(savedPath) { this.savedPath = savedPath; }
  cancel() {
    this.cancelCount += 1;
    if (this.emitDoneOnCancel) this.emit('done', {}, 'cancelled');
  }
  complete(bytes) {
    this.bytes = bytes;
    this.emit('done', {}, 'completed');
  }
}

async function fixture(context) {
  context.mock.timers.enable({ apis: ['setTimeout'] });
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'yoy-browser-armed-download-'));
  const partitions = new Map();
  const windows = [];
  const nativeRequests = [];
  const fetchCalls = [];
  const electron = {
    session: {
      fromPartition(partition) {
        if (!partitions.has(partition)) {
          const browserSession = new EventEmitter();
          browserSession.setPermissionRequestHandler = () => undefined;
          browserSession.setPermissionCheckHandler = () => undefined;
          browserSession.fetch = (url, options = {}) => {
            const pending = deferred();
            fetchCalls.push({ url, options, pending });
            const abort = () => pending.reject(options.signal.reason || new Error('fetch aborted'));
            if (options.signal?.aborted) abort();
            else options.signal?.addEventListener('abort', abort, { once: true });
            return pending.promise.finally(() => options.signal?.removeEventListener('abort', abort));
          };
          partitions.set(partition, browserSession);
        }
        return partitions.get(partition);
      },
    },
    BrowserWindow: class extends EventEmitter {
      constructor(options) {
        super();
        this.destroyed = false;
        const contents = new EventEmitter();
        contents.session = electron.session.fromPartition(options.webPreferences.partition);
        contents.isDestroyed = () => this.destroyed;
        contents.getURL = () => this.url;
        contents.setWindowOpenHandler = () => undefined;
        contents.loadURL = async url => {
          this.url = url;
          queueMicrotask(() => contents.emit('did-stop-loading'));
        };
        contents.downloadURL = url => {
          const item = new MockDownloadItem(url, new URL(url).pathname.split('/').pop());
          nativeRequests.push(item);
          if (this.autoClaimDownloads !== false) this.emitDownload(item);
        };
        let attached = false;
        contents.debugger = {
          isAttached: () => attached,
          attach() { attached = true; },
          detach() { attached = false; },
          sendCommand: async (method, parameters) => {
            if (method === 'Input.dispatchMouseEvent' && parameters.type === 'mouseReleased') this.onClick?.();
          },
        };
        contents.executeJavaScript = async script => {
          if (script.includes('new MouseEvent')) this.onClick?.();
          if (script.includes('getBoundingClientRect')) return { x: 10, y: 10 };
          return { ok: true };
        };
        this.webContents = contents;
        windows.push(this);
      }
      isDestroyed() { return this.destroyed; }
      destroy() {
        if (this.destroyed) return;
        this.destroyed = true;
        this.webContents.emit('destroyed');
        this.emit('closed');
      }
      emitDownload(item) {
        let prevented = false;
        this.webContents.session.emit('will-download', { preventDefault() { prevented = true; } }, item);
        return { prevented };
      }
    },
  };
  const loaded = new Module(SOURCE_PATH, module);
  loaded.filename = SOURCE_PATH;
  loaded.paths = Module._nodeModulePaths(path.dirname(SOURCE_PATH));
  const nativeRequire = loaded.require.bind(loaded);
  loaded.require = request => {
    if (request === 'electron') return electron;
    if (request === './proxy.cjs') return { applyToSession: async () => undefined };
    return nativeRequire(request);
  };
  loaded._compile(productSource, SOURCE_PATH);
  const service = loaded.exports.createBackgroundBrowserService();
  context.after(async () => {
    await service.disposeAll();
    await drain();
    context.mock.timers.reset();
    assert.equal(path.dirname(root).toLowerCase(), path.resolve(os.tmpdir()).toLowerCase());
    assert.ok(path.basename(root).startsWith('yoy-browser-armed-download-'));
    await fs.rm(root, { recursive: true, force: true });
  });
  const opened = await service.execute({
    sessionId: 'armed-owner', workspaceRoot: root,
    tool: 'background_browser_open', input: { url: 'https://fixture.invalid/' },
  });
  assert.equal(opened.ok, true, opened.output);
  const browserId = opened.data.browserId;
  const page = service._page('armed-owner', browserId);
  const win = windows[0];
  assert.equal(win.webContents.session.listenerCount('will-download'), 1);
  const execute = (tool, input = {}) => service.execute({
    sessionId: 'armed-owner', workspaceRoot: root, tool,
    input: { browserId, ...input },
  });
  const download = (filename, input = {}) => observe(execute('background_browser_download', {
    url: 'https://fixture.invalid/' + filename, ...input,
  }));
  const advance = async milliseconds => {
    context.mock.timers.tick(milliseconds);
    await drain();
  };
  const start = async (filename, { claimed = true } = {}) => {
    win.autoClaimDownloads = claimed;
    const request = download(filename);
    await drain();
    win.autoClaimDownloads = true;
    assert.equal(nativeRequests.at(-1)?.getURL(), 'https://fixture.invalid/' + filename);
    return { request, item: nativeRequests.at(-1) };
  };
  const completeFallback = async (request, item) => {
    await advance(1500);
    assert.equal(fetchCalls.length, 1);
    if (item) assert.equal(win.emitDownload(item).prevented, false);
    fetchCalls[0].pending.resolve(response('fallback bytes'));
    const result = await request.promise;
    assert.equal(result.ok, true, result.output);
    assert.deepEqual(await fs.readFile(path.join(root, result.data.path)), Buffer.from('fallback bytes'));
    return result;
  };
  return { root, page, win, execute, download, nativeRequests, fetchCalls, advance, start, completeFallback };
}

test('native completion before fallback reports only its own download', { timeout: 5000 }, async context => {
  const harness = await fixture(context);
  const { request, item } = await harness.start('native.bin');
  item.complete(17);
  const result = await request.promise;
  assert.equal(result.ok, true, result.output);
  assert.equal(result.data.url, item.getURL());
  assert.equal(result.data.bytes, 17);
  await harness.advance(1500);
  assert.equal(harness.fetchCalls.length, 0);
  assert.deepEqual(harness.page.downloads, [{ path: result.data.path, url: item.getURL(), bytes: 17 }]);
});

test('fallback success cancels its unfinished native item and aborts its fetch scope', { timeout: 5000 }, async context => {
  const harness = await fixture(context);
  const { request, item } = await harness.start('fallback.bin', { claimed: false });
  await harness.completeFallback(request, item);
  assert.equal(item.cancelCount, 1, 'an unfinished native transfer must be cancelled when fallback wins');
  assert.equal(harness.fetchCalls[0].options.signal?.aborted, true, 'settled fallback must release its cancellation scope');
  assert.equal(harness.page.downloads.length, 1);
});

for (const lateEvent of ['completed', 'over-cap updated', 'interrupted']) {
  test('late native ' + lateEvent + ' after fallback cannot settle or pollute the next download', { timeout: 5000 }, async context => {
    const harness = await fixture(context);
    const { request: oldRequest, item: oldItem } = await harness.start('old.bin', { claimed: false });
    const firstResult = await harness.completeFallback(oldRequest, oldItem);
    const firstRecords = structuredClone(harness.page.downloads);
    const { request: nextRequest, item: nextItem } = await harness.start('next.bin');
    if (lateEvent === 'over-cap updated') {
      oldItem.bytes = 201 * 1024 * 1024;
      oldItem.emit('updated', {}, 'progressing');
    } else if (lateEvent === 'completed') oldItem.complete(71);
    else oldItem.emit('done', {}, 'interrupted');
    await drain();
    assert.equal(nextRequest.settled, false, 'a stale native event must not answer a newer caller');
    assert.equal(nextItem.cancelCount, 0, 'a stale native event must not cancel the new native item');
    assert.deepEqual(harness.page.downloads, firstRecords, 'stale transfers must not add download history');
    assert.equal(harness.fetchCalls.length, 1, 'a stale failure must not start a new fallback');
    nextItem.complete(23);
    const nextResult = await nextRequest.promise;
    assert.equal(nextResult.ok, true, nextResult.output);
    assert.equal(nextResult.data.url, 'https://fixture.invalid/next.bin');
    assert.equal(nextResult.data.bytes, 23);
    assert.deepEqual(harness.page.downloads.map(entry => entry.path), [firstResult.data.path, nextResult.data.path]);
  });
}

test('late completion after an over-cap failure cannot append history or answer the next caller', { timeout: 5000 }, async context => {
  const harness = await fixture(context);
  const failed = harness.download('too-big.bin', { maxBytes: 8 });
  await drain();
  const oldItem = harness.nativeRequests[0];
  oldItem.bytes = 9;
  oldItem.emit('updated', {}, 'progressing');
  assert.equal((await failed.promise).ok, false);
  const { request, item } = await harness.start('after-cap.bin');
  oldItem.complete(9);
  await drain();
  assert.equal(request.settled, false, 'a rejected transfer cannot answer the next request');
  assert.deepEqual(harness.page.downloads, [], 'a rejected transfer cannot become a successful history entry');
  item.complete(4);
  const result = await request.promise;
  assert.equal(result.ok, true, result.output);
  assert.equal(result.data.url, item.getURL());
  assert.equal(harness.page.downloads.length, 1);
});

for (const order of ['failure-first', 'timer-first']) {
  test('native failure and fallback timer at the same deadline start one fetch: ' + order, { timeout: 5000 }, async context => {
    const harness = await fixture(context);
    let nativeItem;
    const fail = () => nativeItem.emit('done', {}, 'interrupted');
    if (order === 'failure-first') setTimeout(fail, 1500);
    const { request, item } = await harness.start('race.bin');
    nativeItem = item;
    if (order === 'timer-first') setTimeout(fail, 1500);
    await harness.advance(1500);
    assert.equal(harness.fetchCalls.length, 1, 'failure and grace timer must share one in-flight fallback');
    assert.equal(request.settled, false, 'the fetch remains outstanding until its response arrives');
    harness.fetchCalls[0].pending.resolve(response('race bytes'));
    const result = await request.promise;
    assert.equal(result.ok, true, result.output);
    assert.equal(harness.page.downloads.length, 1);
    assert.deepEqual(await fs.readFile(path.join(harness.root, result.data.path)), Buffer.from('race bytes'));
  });
}

test('native success during fallback aborts its response body and prevents late fallback history', { timeout: 5000 }, async context => {
  const harness = await fixture(context);
  const { request, item } = await harness.start('native-wins.bin', { claimed: false });
  await harness.advance(1500);
  assert.equal(harness.fetchCalls.length, 1);
  assert.equal(harness.win.emitDownload(item).prevented, false);
  const body = deferred();
  const bodyStarted = deferred();
  harness.fetchCalls[0].pending.resolve({
    ...response('unused'),
    arrayBuffer: () => { bodyStarted.resolve(); return body.promise; },
  });
  await bodyStarted.promise;
  item.complete(19);
  const result = await request.promise;
  assert.equal(result.ok, true, result.output);
  assert.equal(result.data.bytes, 19);
  body.resolve(Buffer.from('late fallback bytes'));
  await drain();
  assert.equal(harness.fetchCalls[0].options.signal?.aborted, true, 'native success must cancel its own fallback body');
  assert.deepEqual(harness.page.downloads, [{ path: result.data.path, url: item.getURL(), bytes: 19 }]);
});

test('synchronous native cancellation events cannot start another fallback after success', { timeout: 5000 }, async context => {
  const harness = await fixture(context);
  const { request, item } = await harness.start('synchronous-cancel.bin', { claimed: false });
  item.emitDoneOnCancel = true;
  await harness.completeFallback(request, item);
  await drain();
  assert.equal(item.cancelCount, 1);
  assert.equal(harness.fetchCalls.length, 1, 'cancellation during settle must not re-enter fallback');
  assert.equal(harness.page.downloads.length, 1);
});

test('an armed click with a claimed native transfer waits past 1500 ms for the real result', { timeout: 5000 }, async context => {
  const harness = await fixture(context);
  assert.equal((await harness.execute('background_browser_download')).data.armed, true);
  const item = new MockDownloadItem('https://fixture.invalid/slow-click.bin', 'slow-click.bin');
  harness.win.onClick = () => assert.equal(harness.win.emitDownload(item).prevented, false);
  const clicked = observe(harness.execute('background_browser_click', { selector: '#download' }));
  await drain();
  assert.ok(item.savedPath, 'the real will-download handler must claim the clicked transfer');
  await harness.advance(1501);
  assert.equal(clicked.settled, false, 'a started download must not return a generic click result after the grace period');
  assert.equal(item.cancelCount, 0, 'a slow but started download must stay alive');
  assert.equal(harness.fetchCalls.length, 0);
  item.complete(29);
  const result = await clicked.promise;
  assert.equal(result.ok, true, result.output);
  assert.equal(result.data.url, item.getURL());
  assert.equal(result.data.bytes, 29);
  assert.equal(typeof result.data.path, 'string');
  assert.deepEqual(harness.page.downloads, [{ path: result.data.path, url: item.getURL(), bytes: 29 }]);
});

test('an unclaimed armed click ends after the grace period and rejects a later unsolicited download', { timeout: 5000 }, async context => {
  const harness = await fixture(context);
  assert.equal((await harness.execute('background_browser_download')).data.armed, true);
  const clicked = observe(harness.execute('background_browser_click', { selector: '#ordinary-link' }));
  await drain();
  await harness.advance(1501);
  const result = await clicked.promise;
  assert.equal(result.ok, true, result.output);
  assert.equal(result.data.path, undefined);
  const lateItem = new MockDownloadItem('https://fixture.invalid/unexpected.bin', 'unexpected.bin');
  assert.equal(harness.win.emitDownload(lateItem).prevented, true);
  assert.equal(lateItem.savedPath, null);
  assert.deepEqual(harness.page.downloads, []);
});

test('a thrown click script releases its armed request before the next download', { timeout: 5000 }, async context => {
  const harness = await fixture(context);
  assert.equal((await harness.execute('background_browser_download')).data.armed, true);
  harness.win.webContents.executeJavaScript = async () => { throw new Error('fixture click script failed'); };
  const result = await harness.execute('background_browser_click', { selector: '#broken' });
  assert.equal(result.ok, false);
  assert.match(result.output, /fixture click script failed/);
  const unsolicited = new MockDownloadItem('https://fixture.invalid/after-error.bin', 'after-error.bin');
  assert.equal(harness.win.emitDownload(unsolicited).prevented, true, 'a thrown click must not leave a request accepting unrelated downloads');
  const { request, item } = await harness.start('next-after-error.bin');
  item.complete(7);
  const nextResult = await request.promise;
  assert.equal(nextResult.ok, true, nextResult.output);
  assert.equal(nextResult.data.url, item.getURL());
  assert.equal(harness.page.downloads.length, 1);
});

test('a synchronous downloadURL error releases its request and leaves no fallback timer', { timeout: 5000 }, async context => {
  const harness = await fixture(context);
  const originalDownloadURL = harness.win.webContents.downloadURL;
  harness.win.webContents.downloadURL = () => { throw new Error('fixture downloadURL failed'); };
  const failed = harness.download('throw.bin');
  const failedResult = await failed.promise;
  assert.equal(failedResult.ok, false);
  assert.match(failedResult.output, /fixture downloadURL failed/);
  await harness.advance(1501);
  assert.equal(harness.fetchCalls.length, 0, 'a synchronous failure must not leave a fallback fetch behind');
  const unsolicited = new MockDownloadItem('https://fixture.invalid/after-throw.bin', 'after-throw.bin');
  assert.equal(harness.win.emitDownload(unsolicited).prevented, true);
  harness.win.webContents.downloadURL = originalDownloadURL;
  const { request, item } = await harness.start('next-after-throw.bin');
  item.complete(11);
  const result = await request.promise;
  assert.equal(result.ok, true, result.output);
  assert.equal(result.data.url, item.getURL());
});

test('a claimed URL download exceeding 1500 ms keeps waiting without starting fallback', { timeout: 5000 }, async context => {
  const harness = await fixture(context);
  const { request, item } = await harness.start('slow-native.bin');
  await harness.advance(1501);
  assert.equal(harness.fetchCalls.length, 0, 'a healthy native transfer must not race a fallback request');
  assert.equal(request.settled, false);
  assert.equal(item.cancelCount, 0);
  item.complete(31);
  const result = await request.promise;
  assert.equal(result.ok, true, result.output);
  assert.equal(result.data.bytes, 31);
  assert.equal(harness.page.downloads.length, 1);
});

for (const nativeOutcome of ['completed', 'interrupted']) {
  test('a failed fallback waits for a later-claimed native download: ' + nativeOutcome, { timeout: 5000 }, async context => {
    const harness = await fixture(context);
    const { request, item } = await harness.start('late-native.bin', { claimed: false });
    await harness.advance(1500);
    assert.equal(harness.fetchCalls.length, 1);
    assert.equal(harness.win.emitDownload(item).prevented, false);
    harness.fetchCalls[0].pending.resolve({ ...response('forbidden'), ok: false, status: 403 });
    await drain();
    assert.equal(request.settled, false, 'a failed speculative fetch must not settle a live native transfer');
    assert.equal(item.cancelCount, 0, 'a failed speculative fetch must not cancel a healthy native transfer');
    assert.deepEqual(harness.page.downloads, []);
    if (nativeOutcome === 'completed') item.complete(37);
    else item.emit('done', {}, 'interrupted');
    const result = await request.promise;
    assert.equal(result.ok, nativeOutcome === 'completed', result.output);
    if (nativeOutcome === 'completed') {
      assert.equal(result.data.bytes, 37);
      assert.equal(result.data.url, item.getURL());
      assert.equal(harness.page.downloads.length, 1);
    } else {
      assert.match(result.output, /403/);
      assert.deepEqual(harness.page.downloads, []);
    }
    assert.equal(harness.fetchCalls.length, 1, 'native failure must reuse the completed fallback failure');
  });
}
