'use strict';

const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { readFileSync } = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { test } = require('node:test');
const { createRequire } = require('node:module');
const { handlePreviewProtocol } = require('../electron/preview-protocol.cjs');

const servicePath = path.resolve(__dirname, '../electron/preview-service.cjs');
const serviceSource = readFileSync(servicePath, 'utf8');
const serviceRequire = createRequire(servicePath);
const ipcPath = path.resolve(__dirname, '../electron/ipc.cjs');
const ipcSource = readFileSync(ipcPath, 'utf8');
const bounds = { x: 100, y: 40, width: 640, height: 480 };
const localUrl = 'http://127.0.0.1:3100/';
const browserUrl = 'https://example.com/';

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, resolve, reject };
}

function harness(context, options = {}) {
  const views = [];
  const sessions = new Map();
  const events = [];
  const external = [];
  const window = new EventEmitter();
  const children = new Set();
  window.isDestroyed = () => false;
  window.contentView = {
    addChildView(view) {
      if (options.attachError) throw options.attachError;
      children.add(view);
    },
    removeChildView(view) { children.delete(view); },
  };

  class MockSession extends EventEmitter {
    constructor() {
      super();
      this.handlers = new Map();
      this.protocol = {
        handle: (scheme, handler) => {
          assert.equal(this.handlers.has(scheme), false, 'custom protocol registered twice');
          this.handlers.set(scheme, handler);
        },
      };
      this.headerRegistrations = 0;
      this.webRequest = {
        onBeforeSendHeaders: (filter, handler) => {
          this.headerRegistrations += 1;
          this.headerFilter = filter;
          this.beforeHeaders = handler;
        },
      };
    }

    setPermissionRequestHandler(handler) { this.requestPermission = handler; }
    setPermissionCheckHandler(handler) { this.checkPermission = handler; }
  }

  class MockWebContents extends EventEmitter {
    constructor() {
      super();
      this.mainFrame = {};
      this.id = views.length + 1;
      this.destroyed = false;
      this.url = '';
      this.title = '';
      this.loads = [];
      this.internalLoads = [];
      this.nextLoads = [];
      this.entries = [];
      this.index = -1;
      this.reloads = 0;
      this.closeCalls = [];
      this.destroyCalls = 0;
      this.audioMuted = false;
      this.navigationHistory = {
        canGoBack: () => this.index > 0,
        canGoForward: () => this.index < this.entries.length - 1,
        getActiveIndex: () => this.index,
        getEntryAtIndex: (index) => ({ url: this.entries[index] }),
        goToIndex: (index) => { this.index = index; this.commit(this.entries[index], false); },
      };
      if (options.destroyOnly) this.close = undefined;
      if (options.closeOnly) this.destroy = undefined;
    }

    isDestroyed() { return this.destroyed; }
    getURL() { return this.url; }
    getTitle() { return this.title; }
    isAudioMuted() { return this.audioMuted; }
    setAudioMuted(muted) { this.audioMuted = muted; }
    setWindowOpenHandler(handler) { this.openWindow = handler; }

    commit(url, append = true) {
      this.url = url;
      this.title = `Title: ${url}`;
      if (append) {
        this.entries = this.entries.slice(0, this.index + 1);
        this.entries.push(url);
        this.index += 1;
      }
      this.emit('did-navigate', {}, url);
      this.emit('did-stop-loading');
    }

    loadURL(url) {
      assert.equal(this.destroyed, false, 'load reached a destroyed pane');
      if (url.startsWith('data:text/html')) {
        this.internalLoads.push(url);
        this.commit(url);
        return Promise.resolve();
      }
      this.loads.push(url);
      this.emit('did-start-navigation', {}, url, false, true);
      this.emit('did-start-loading');
      const pending = this.nextLoads.shift();
      if (pending) return pending.promise.then(() => this.commit(url));
      this.commit(url);
      return Promise.resolve();
    }

    goBack() {
      if (this.navigationHistory.canGoBack()) this.commit(this.entries[--this.index], false);
    }

    goForward() {
      if (this.navigationHistory.canGoForward()) this.commit(this.entries[++this.index], false);
    }

    reload() { this.reloads += 1; }
    stop() { this.stops = (this.stops ?? 0) + 1; }

    close(closeOptions) {
      this.closeCalls.push(closeOptions);
      this.destroyed = true;
      this.emit('destroyed');
    }

    destroy() {
      this.destroyCalls += 1;
      this.destroyed = true;
      this.emit('destroyed');
    }
  }

  class MockView {
    constructor(viewOptions) {
      this.options = viewOptions;
      this.webContents = new MockWebContents();
      const mockSession = sessions.get(options.sharedSession ? 'shared' : viewOptions.webPreferences.partition);
      mockSession.webContentsIds ??= [];
      mockSession.webContentsIds.push(this.webContents.id);
      this.bounds = null;
      views.push(this);
    }

    setBounds(rect) { this.bounds = { ...rect }; this.boundsCalls = (this.boundsCalls ?? 0) + 1; }
    setVisible(visible) { this.visible = visible; }
  }

  const electron = {
    WebContentsView: MockView,
    shell: { openExternal: (url) => external.push(url) },
    session: {
      fromPartition: (partition, partitionOptions) => {
        assert.equal(partition.startsWith('persist:'), false);
        assert.equal(partitionOptions.cache, false);
        const key = options.sharedSession ? 'shared' : partition;
        if (!sessions.has(key)) sessions.set(key, new MockSession());
        return sessions.get(key);
      },
    },
  };
  const module = { exports: {} };
  vm.runInNewContext(serviceSource, {
    require: (name) => name === 'electron' ? electron : name === './preview-protocol.cjs' ? { handlePreviewProtocol } : serviceRequire(name),
    module,
    Error,
    TypeError,
    URL,
    process,
    setImmediate,
    setTimeout,
    clearTimeout,
    AbortController,
  }, { filename: servicePath });
  const service = module.exports.createPreviewService(window);
  service.onState((state) => events.push({ ...state }));
  context.after(() => service.dispose());
  return { service, views, sessions, events, children, window, external };
}

function previewIpcHandler(channel, previewService) {
  const start = ipcSource.indexOf(`  ipcMain.handle('${channel}',`);
  assert.notEqual(start, -1, `${channel} must be registered`);
  const end = ipcSource.indexOf('\n  });', start);
  assert.notEqual(end, -1, `${channel} registration must be complete`);
  let handler;
  vm.runInNewContext(ipcSource.slice(start, end + '\n  });'.length), {
    ipcMain: { handle: (name, callback) => { assert.equal(name, channel); handler = callback; } },
    previewService,
    Error,
  }, { filename: ipcPath });
  assert.equal(typeof handler, 'function');
  return handler;
}

function navigationEvent(properties = {}) {
  return {
    prevented: false,
    preventDefault() { this.prevented = true; },
    ...properties,
  };
}

function headersFor(session, url, details = {}) {
  let response;
  session.beforeHeaders({ url, resourceType: 'mainFrame', webContentsId: session.webContentsIds[0], requestHeaders: {}, ...details }, (result) => { response = result; });
  return response.requestHeaders;
}

test('bounds before showing allocate no native resources and are copied per pane', async (context) => {
  const { service, views, sessions } = harness(context);
  const first = { ...bounds };
  service.setPaneBounds('file:first', first);
  service.setPaneBounds('file:second', { ...bounds, x: 750 });
  first.width = 1;
  assert.equal(views.length, 0);
  assert.equal(sessions.size, 0);
  await service.showPane('file:first', localUrl, 3100);
  await service.showPane('file:second', browserUrl, 'browser');
  assert.deepEqual(views[0].bounds, bounds);
  assert.deepEqual(views[1].bounds, { ...bounds, x: 750 });
});

test('simultaneous panes have distinct sandboxed in-memory sessions and independent history', async (context) => {
  const { service, views, sessions, children } = harness(context);
  await service.showPane('first', localUrl, 3100);
  await service.showPane('second', browserUrl, 'browser');
  assert.equal(sessions.size, 2);
  assert.equal(children.size, 2);
  assert.notEqual(views[0].options.webPreferences.partition, views[1].options.webPreferences.partition);
  for (const view of views) {
    const preferences = view.options.webPreferences;
    assert.equal(preferences.sandbox, true);
    assert.equal(preferences.contextIsolation, true);
    assert.equal(preferences.nodeIntegration, false);
    assert.equal(preferences.webviewTag, false);
    assert.equal(preferences.preload, undefined);
  }
  await service.showPane('first', `${localUrl}next`, 3100);
  assert.equal(service.backPane('first').ok, true);
  assert.equal(views[0].webContents.getURL(), localUrl);
  assert.equal(views[1].webContents.getURL(), browserUrl);
  service.forwardPane('first');
  service.reloadPane('first');
  assert.equal(views[0].webContents.getURL(), `${localUrl}next`);
  assert.equal(views[0].webContents.reloads, 1);
  assert.equal(views[1].webContents.reloads, 0);
});

test('reactivation retains the navigated page and history without reloading its original URL', async (context) => {
  const { service, views } = harness(context);
  await service.showPane('browser', browserUrl, 'browser');
  const view = views[0];
  view.webContents.commit('https://example.com/next');
  service.hidePane('browser');
  await service.showPane('browser', browserUrl, 'browser');
  assert.equal(views.length, 1);
  assert.deepEqual(view.webContents.loads, [browserUrl]);
  assert.equal(view.webContents.getURL(), 'https://example.com/next');
  service.backPane('browser');
  assert.equal(view.webContents.getURL(), browserUrl);
});

test('hidden panes are muted and restore their prior mute state and updated bounds', async (context) => {
  const { service, views } = harness(context);
  service.setPaneBounds('first', bounds);
  await service.showPane('first', localUrl);
  const view = views[0];
  assert.equal(view.webContents.audioMuted, false);
  service.hidePane('first');
  service.hidePane('first');
  service.setPaneBounds('first', { ...bounds, y: 200 });
  assert.deepEqual(view.bounds, { x: 0, y: 0, width: 0, height: 0 });
  assert.equal(view.webContents.audioMuted, true);
  assert.equal(view.webContents.destroyed, false);
  await service.showPane('first', localUrl);
  assert.deepEqual(view.bounds, { ...bounds, y: 200 });
  assert.equal(view.webContents.audioMuted, false);
  view.webContents.setAudioMuted(true);
  service.hidePane('first');
  await service.showPane('first', localUrl);
  assert.equal(view.webContents.audioMuted, true);
});

test('legacy methods and event shapes remain independent of keyed panes', async (context) => {
  const { service, views, events, external } = harness(context);
  service.setBounds(bounds);
  assert.equal(service.loadUrl(browserUrl, 'browser'), undefined);
  await service.showPane('native', localUrl, 3100);
  const legacy = views[0];
  const pane = views[1];
  legacy.webContents.emit('page-title-updated', {}, 'Legacy');
  pane.webContents.emit('page-title-updated', {}, 'Native');
  assert.deepEqual(events.slice(-2), [{ title: 'Legacy' }, { paneId: 'native', title: 'Native' }]);
  legacy.webContents.commit('https://example.com/second');
  assert.equal(service.canGoBack(), true);
  service.back();
  assert.equal(legacy.webContents.getURL(), browserUrl);
  assert.equal(service.canGoForward(), true);
  service.forward();
  service.reload();
  service.hide();
  assert.equal(legacy.webContents.audioMuted, true);
  assert.equal(pane.webContents.audioMuted, false);
  service.show();
  assert.equal(legacy.webContents.reloads, 1);
  service.openExternal('file:///C:/private.txt');
  service.openExternal(browserUrl);
  assert.deepEqual(external, [browserUrl]);
});

test('awaitable legacy loading waits for native completion and propagates the original error', async (context) => {
  const { service, views, events } = harness(context);
  await service.loadUrlAsync(browserUrl, 'browser');
  const pending = deferred();
  views[0].webContents.nextLoads.push(pending);
  let settled = false;
  const loading = service.loadUrlAsync('https://example.com/failure', 'browser');
  const observed = loading.then(() => { settled = true; }, error => { settled = true; throw error; });
  const failure = new Error('ERR_CONNECTION_REFUSED');
  const rejected = assert.rejects(observed, error => error === failure);
  await Promise.resolve();
  assert.equal(settled, false);
  pending.reject(failure);
  await rejected;
  assert.deepEqual(events.at(-1), { loading: false, error: failure.message });
});

test('fire-and-forget legacy loading still reports synchronous and asynchronous failures safely', async (context) => {
  const { service, views, events } = harness(context);
  assert.equal(service.loadUrl('file:///C:/private.txt', 'browser'), undefined);
  assert.match(events.at(-1).error, /not allowed/);
  assert.equal(service.loadUrl(browserUrl, 'browser'), undefined);
  await new Promise(resolve => setImmediate(resolve));
  const pending = deferred();
  views[0].webContents.nextLoads.push(pending);
  assert.equal(service.loadUrl('https://example.com/failure', 'browser'), undefined);
  pending.reject(new Error('Legacy connection refused'));
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(events.at(-1), { loading: false, error: 'Legacy connection refused' });
});

test('preview.show waits for the native load before reporting success to BrowserPanel', async (context) => {
  const { service, views } = harness(context);
  await service.loadUrlAsync(browserUrl, 'browser');
  const pending = deferred();
  views[0].webContents.nextLoads.push(pending);
  const show = previewIpcHandler('preview.show', service);
  let settled = false;
  const showing = show({}, 'https://example.com/next', 'browser').then(result => { settled = true; return result; });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(settled, false);
  pending.resolve();
  assert.equal((await showing).ok, true);
  assert.equal(views[0].webContents.getURL(), 'https://example.com/next');
});

test('preview.show returns asynchronous native load failures to BrowserPanel', async (context) => {
  const { service, views, events } = harness(context);
  await service.loadUrlAsync(browserUrl, 'browser');
  const pending = deferred();
  views[0].webContents.nextLoads.push(pending);
  const show = previewIpcHandler('preview.show', service);
  const showing = show({}, 'https://example.com/failure', 'browser');
  pending.reject(new Error('ERR_NAME_NOT_RESOLVED'));
  const result = await showing;
  assert.equal(result.ok, false);
  assert.equal(result.error, 'ERR_NAME_NOT_RESOLVED');
  assert.deepEqual(events.at(-1), { loading: false, error: result.error });
});

test('preview.show returns synchronous native load failures to BrowserPanel', async (context) => {
  const { service, views } = harness(context);
  await service.loadUrlAsync(browserUrl, 'browser');
  views[0].webContents.loadURL = () => { throw new Error('Native load failed synchronously'); };
  const show = previewIpcHandler('preview.show', service);
  const result = await show({}, browserUrl, 'browser');
  assert.equal(result.ok, false);
  assert.equal(result.error, 'Native load failed synchronously');
});

for (const scenario of [
  { name: 'URL validation', url: 'file:///C:/private.txt', port: 'browser', error: /not allowed/ },
  { name: 'port validation', url: localUrl, port: 0, error: /allowedPort/ },
  { name: 'view attachment', url: browserUrl, port: 'browser', options: { attachError: new Error('Window is closing') }, error: /Window is closing/ },
]) {
  test(`preview.show reports ${scenario.name} failures instead of success`, async (context) => {
    const { service, views, children } = harness(context, scenario.options);
    const show = previewIpcHandler('preview.show', service);
    const result = await show({}, scenario.url, scenario.port);
    assert.equal(result.ok, false);
    assert.match(result.error, scenario.error);
    assert.equal(children.size, 0);
    assert.equal(views.every(view => view.webContents.isDestroyed()), true);
  });
}

test('preview.show reports an unavailable service instead of success', async () => {
  const show = previewIpcHandler('preview.show', null);
  const result = await show({}, browserUrl, 'browser');
  assert.equal(result.ok, false);
  assert.match(result.error, /内嵌视图不可用/);
});

test('preview.showPane still propagates native loading failures independently of legacy loading', async (context) => {
  const { service, views, events } = harness(context);
  await service.loadUrlAsync(browserUrl, 'browser');
  await service.showPane('native', localUrl, 3100);
  const pending = deferred();
  views[1].webContents.nextLoads.push(pending);
  const show = previewIpcHandler('preview.showPane', service);
  const showing = show({}, 'native', `${localUrl}failure`, 3100);
  pending.reject(new Error('ERR_CONNECTION_REFUSED'));
  const result = await showing;
  assert.equal(result.ok, false);
  assert.equal(result.error, 'ERR_CONNECTION_REFUSED');
  assert.equal(views[0].webContents.getURL(), browserUrl);
  assert.deepEqual(events.at(-1), { paneId: 'native', loading: false, error: result.error });
});

test('preview.show preserves aborted navigation handling without reporting a load failure', async (context) => {
  const { service, views, events } = harness(context);
  await service.loadUrlAsync(browserUrl, 'browser');
  const pending = deferred();
  views[0].webContents.nextLoads.push(pending);
  const show = previewIpcHandler('preview.show', service);
  const showing = show({}, 'https://example.com/pending', 'browser');
  pending.reject(Object.assign(new Error('aborted'), { code: 'ERR_ABORTED', errno: -3 }));
  assert.equal((await showing).ok, true);
  assert.equal(events.some(event => event.error), false);
});

test('pane ids are validated by every keyed API without allocating views', async (context) => {
  const { service, views } = harness(context);
  for (const id of [null, undefined, 1, {}, '', ' ', 'bad\nname', 'bad\u0000name', 'x'.repeat(257)]) {
    for (const action of ['hidePane', 'closePane', 'backPane', 'forwardPane', 'reloadPane']) {
      assert.throws(() => service[action](id), /pane id/);
    }
    assert.throws(() => service.setPaneBounds(id, bounds), /pane id/);
    await assert.rejects(service.showPane(id, localUrl), /pane id/);
  }
  await service.showPane('x'.repeat(256), localUrl);
  assert.equal(views.length, 1);
});

test('invalid bounds and ports fail before creating or changing a pane', async (context) => {
  const { service, views } = harness(context);
  for (const rect of [null, [], {}, { ...bounds, width: -1 }, { ...bounds, x: NaN },
    { ...bounds, height: Infinity }, { ...bounds, y: 1.5 }, { ...bounds, width: '12' }, { ...bounds, x: 2147483648 }]) {
    assert.throws(() => service.setPaneBounds('first', rect), /bounds/);
  }
  for (const port of [0, -1, 65536, 1.5, '3100', false, {}, NaN]) {
    await assert.rejects(service.showPane('first', localUrl, port), /allowedPort/);
  }
  assert.equal(views.length, 0);
  service.setPaneBounds('first', { x: 0, y: 0, width: 0, height: 0 });
  await service.showPane('first', localUrl, 3100);
  await assert.rejects(service.showPane('first', browserUrl), /not allowed/);
  assert.equal(views[0].webContents.getURL(), localUrl);
});

test('browser access requires the explicit sentinel and accepts only credential-free HTTP(S)', async (context) => {
  const { service, views } = harness(context);
  const unsafe = ['file:///C:/secret.txt', 'javascript:alert(1)', 'data:text/html,hello', 'about:blank',
    'ftp://example.com/', 'yoycode-preview://token/file.pdf', 'https://user:secret@example.com/',
    ' https://example.com/', 'https://example.com/\nnext', '', null, {}, 'x'.repeat(32769)];
  for (const url of unsafe) await assert.rejects(service.showPane('browser', url, 'browser'), /not allowed/);
  await assert.rejects(service.showPane('preview', browserUrl), /not allowed/);
  assert.equal(views.length, 0);
  await service.showPane('browser', browserUrl, 'browser');
  await service.showPane('browser', 'http://example.org/', 'browser');
  assert.equal(views[0].webContents.getURL(), 'http://example.org/');
});

test('preview URLs allow only loopback at the selected port or the custom protocol', async (context) => {
  const { service, views } = harness(context);
  for (const url of ['http://127.0.0.1:3200/', 'http://localhost:3100/', 'http://127.0.0.1.example.com:3100/',
    'https://example.com/', 'file:///C:/file.pdf', 'yoycode-preview://token/']) {
    await assert.rejects(service.showPane('first', url, 3100), /not allowed/);
  }
  await service.showPane('first', localUrl, 3100);
  await service.showPane('default-http', 'http://127.0.0.1/', 80);
  await service.showPane('default-https', 'https://127.0.0.1/', 443);
  await service.showPane('file', 'yoycode-preview://token/file.pdf');
  assert.equal(views.length, 4);
});

test('unsafe browser navigation and redirects are prevented without a direct load bypass', async (context) => {
  const { service, views, events } = harness(context);
  await service.showPane('browser', browserUrl, 'browser');
  const wc = views[0].webContents;
  events.length = 0;
  for (const url of ['file:///C:/secret.txt', 'javascript:alert(1)', 'data:text/html,hello', 'yoycode-preview://token/file.pdf']) {
    for (const name of ['will-navigate', 'will-redirect', 'will-frame-navigate']) {
      const event = navigationEvent({ url, isMainFrame: true, frame: wc.mainFrame });
      wc.emit(name, event, url, false, true);
      assert.equal(event.prevented, true, `${name}: ${url}`);
    }
    assert.equal(wc.openWindow({ url }).action, 'deny');
  }
  await new Promise(setImmediate);
  assert.deepEqual(wc.loads, [browserUrl]);
  assert.deepEqual(events, []);
  const allowed = navigationEvent({ url: 'https://example.org/', isMainFrame: true });
  wc.emit('will-redirect', allowed);
  assert.equal(allowed.prevented, false);
});

test('preview redirects are port restricted and external-link events carry only their pane id', async (context) => {
  const { service, views, events } = harness(context);
  await service.showPane('first', localUrl, 3100);
  await service.showPane('second', 'http://127.0.0.1:3200/', 3200);
  events.length = 0;
  const blocked = navigationEvent();
  views[0].webContents.emit('will-redirect', blocked, 'http://127.0.0.1:3200/', false, true);
  assert.equal(blocked.prevented, true);
  assert.deepEqual(events, [{ paneId: 'first', externalLinkRequest: 'http://127.0.0.1:3200/' }]);
  const allowed = navigationEvent();
  views[1].webContents.emit('will-navigate', allowed, 'http://127.0.0.1:3200/next');
  assert.equal(allowed.prevented, false);
});

test('popup loads stay in their owning pane and never reactivate a closed pane', async (context) => {
  const { service, views } = harness(context);
  await service.showPane('first', browserUrl, 'browser');
  await service.showPane('second', localUrl);
  views[0].webContents.openWindow({ url: 'https://example.org/popup' });
  await new Promise(setImmediate);
  assert.deepEqual(views[0].webContents.loads, [browserUrl, 'https://example.org/popup']);
  assert.deepEqual(views[1].webContents.loads, [localUrl]);
  views[0].webContents.openWindow({ url: 'https://example.org/closed' });
  service.closePane('first');
  await new Promise(setImmediate);
  assert.equal(views[0].webContents.loads.length, 2);
});

test('subframe navigation, failure and history events do not pollute pane state', async (context) => {
  const { service, views, events } = harness(context);
  await service.showPane('first', localUrl, 3100);
  events.length = 0;
  const wc = views[0].webContents;
  const frameEvent = navigationEvent({ frame: {}, url: browserUrl, isMainFrame: false });
  wc.emit('will-frame-navigate', frameEvent);
  assert.equal(frameEvent.prevented, true);
  const redirectEvent = navigationEvent({ url: browserUrl, isMainFrame: false });
  wc.emit('will-redirect', redirectEvent);
  assert.equal(redirectEvent.prevented, true);
  wc.emit('did-fail-load', {}, -105, 'Subframe failure', localUrl, false);
  wc.emit('did-navigate-in-page', {}, browserUrl, false);
  assert.deepEqual(events, []);
});

test('embedded browser applications can navigate HTTP subframes without allowing file frames', async (context) => {
  const { service, views, events } = harness(context);
  await service.showPane('application', browserUrl, 'browser');
  events.length = 0;
  const contents = views[0].webContents;
  const allowed = navigationEvent({ frame: {}, url: 'https://example.org/widget', isMainFrame: false });
  contents.emit('will-frame-navigate', allowed);
  assert.equal(allowed.prevented, false);
  const blocked = navigationEvent({ frame: {}, url: 'file:///C:/secret.txt', isMainFrame: false });
  contents.emit('will-frame-navigate', blocked);
  assert.equal(blocked.prevented, true);
  assert.deepEqual(events, []);
});

test('aborted, stale and closed-page failures cannot mark another pane as failed', async (context) => {
  const { service, views, events } = harness(context);
  await service.showPane('first', localUrl, 3100);
  await service.showPane('second', browserUrl, 'browser');
  const first = views[0].webContents;
  const pending = deferred();
  first.nextLoads.push(pending);
  const oldNavigation = service.showPane('first', `${localUrl}old`, 3100);
  await service.showPane('first', `${localUrl}new`, 3100);
  events.length = 0;
  first.emit('did-fail-load', {}, -3, 'ERR_ABORTED', `${localUrl}new`, true);
  first.emit('did-fail-load', {}, -105, 'Old failure', `${localUrl}old`, true);
  pending.reject(new Error('Late old promise failure'));
  await oldNavigation;
  assert.deepEqual(events, []);
  first.emit('did-fail-load', {}, -105, 'Current failure', `${localUrl}new`, true);
  await new Promise(setImmediate);
  assert.deepEqual(events.filter(event => event.error), [{ paneId: 'first', loading: false, error: 'Current failure' }]);
  service.closePane('first');
  await service.showPane('first', localUrl, 3100);
  events.length = 0;
  first.emit('did-fail-load', {}, -105, 'Destroyed failure', localUrl, true);
  first.emit('page-title-updated', {}, 'Destroyed title');
  assert.deepEqual(events, []);
});

test('real navigation errors reject showPane and only explicit reload retries the failed target', async (context) => {
  const { service, views, events } = harness(context);
  await service.showPane('first', localUrl, 3100);
  const pending = deferred();
  views[0].webContents.nextLoads.push(pending);
  const showing = service.showPane('first', `${localUrl}failure`, 3100);
  pending.reject(new Error('ERR_CONNECTION_REFUSED'));
  await assert.rejects(showing, /ERR_CONNECTION_REFUSED/);
  assert.equal(events.filter(event => event.url).at(-1).url, `${localUrl}failure`);
  assert.deepEqual(events.at(-1), { paneId: 'first', loading: false, error: 'ERR_CONNECTION_REFUSED' });
  views[0].webContents.emit('did-stop-loading');
  assert.equal(events.at(-1).error, 'ERR_CONNECTION_REFUSED');
  await service.showPane('first', `${localUrl}failure`, 3100);
  assert.equal(views[0].webContents.loads.length, 2);
  assert.equal((await service.reloadPane('first')).ok, true);
  assert.equal(views[0].webContents.loads.length, 3);
  assert.equal(views[0].webContents.getURL(), `${localUrl}failure`);
});

test('repeated show during an in-flight load shares one load and aborted promises emit no error', async (context) => {
  const { service, views, events } = harness(context);
  await service.showPane('first', localUrl);
  const pending = deferred();
  views[0].webContents.nextLoads.push(pending);
  const first = service.showPane('first', `${localUrl}pending`);
  const second = service.showPane('first', `${localUrl}pending`);
  assert.equal(views[0].webContents.loads.length, 2);
  events.length = 0;
  pending.reject(Object.assign(new Error('aborted'), { code: 'ERR_ABORTED', errno: -3 }));
  await Promise.all([first, second]);
  assert.deepEqual(events, []);
});

test('all pane sessions share live file capabilities and runtime header revocation', async (context) => {
  const { service, sessions } = harness(context);
  const token = 'file-token';
  service.registerToken(token, { workspaceRoot: __dirname, absolutePath: __filename, kind: 'html' });
  service.registerRuntimeToken(3100, token);
  assert.equal(service.validateToken(token, { workspaceRoot: __dirname, absolutePath: __filename, kind: 'html' }), true);
  await service.showPane('first', localUrl, 3100);
  await service.showPane('second', 'yoycode-preview://file-token/preview-panes.test.cjs');
  for (const [index, session] of [...sessions.values()].entries()) {
    assert.equal(headersFor(session, localUrl)['X-Preview-Token'], index === 0 ? token : undefined);
    assert.equal(headersFor(session, 'http://127.0.0.1:3101/')['X-Preview-Token'], undefined);
    assert.equal(headersFor(session, 'http://example.com:3100/')['X-Preview-Token'], undefined);
    const handler = session.handlers.get('yoycode-preview');
    const response = await handler(new Request('yoycode-preview://file-token/preview-panes.test.cjs'));
    assert.equal(response.status, 200);
    assert.match(await response.text(), /use strict/);
  }
  service.revokeRuntimeToken(token);
  for (const session of sessions.values()) assert.equal(headersFor(session, localUrl)['X-Preview-Token'], undefined);
  service.registerRuntimeToken(3100, token);
  service.revokeToken(token);
  assert.equal(service.getTokenEntry(token), null);
  for (const session of sessions.values()) {
    assert.equal(headersFor(session, localUrl)['X-Preview-Token'], undefined);
    assert.equal((await session.handlers.get('yoycode-preview')(new Request('yoycode-preview://file-token/preview-panes.test.cjs'))).status, 403);
  }
});

test('same-session protocol, permission and header handlers are registered once', async (context) => {
  const { service, sessions } = harness(context, { sharedSession: true });
  service.registerRuntimeToken(3100, 'runtime-token');
  await service.showPane('first', localUrl, 3100);
  await service.showPane('second', browserUrl, 'browser');
  const session = [...sessions.values()][0];
  assert.equal(session.handlers.size, 1);
  assert.equal(session.headerRegistrations, 1);
  assert.equal(session.listenerCount('will-download'), 1);
  assert.equal(session.checkPermission(), false);
  let granted;
  session.requestPermission(null, 'camera', (allowed) => { granted = allowed; });
  assert.equal(granted, false);
  const download = navigationEvent();
  session.emit('will-download', download);
  assert.equal(download.prevented, true);
  assert.equal(headersFor(session, localUrl)['X-Preview-Token'], 'runtime-token');
});

test('closing a pane uses Electron close without destroy and retains sibling capabilities', async (context) => {
  const { service, views, children } = harness(context, { closeOnly: true });
  service.registerToken('kept', { kind: 'pdf' });
  await service.showPane('first', localUrl);
  await service.showPane('second', browserUrl, 'browser');
  assert.equal(service.closePane('first').ok, true);
  assert.equal(views[0].webContents.destroyed, true);
  assert.equal(views[0].webContents.closeCalls[0].waitForBeforeUnload, false);
  assert.equal(views[1].webContents.destroyed, false);
  assert.equal(children.size, 1);
  assert.equal(service.getTokenEntry('kept').kind, 'pdf');
  assert.equal(service.closePane('first').ok, true);
  assert.equal(service.hidePane('missing').ok, true);
  await service.showPane('first', localUrl);
  assert.equal(views.length, 3);
  assert.notEqual(views[0].options.webPreferences.partition, views[2].options.webPreferences.partition);
});

test('workspace capability revocation closes every keyed pane and permits new workspace panes', async (context) => {
  const { service, views, children, sessions } = harness(context);
  service.loadUrl(browserUrl, 'browser');
  await service.showPane('first', localUrl);
  await service.showPane('second', browserUrl, 'browser');
  service.setPaneBounds('unshown', bounds);
  service.registerToken('old', { kind: 'pdf' });
  service.registerRuntimeToken(3100, 'old');
  service.revokeAllTokens();
  assert.equal(views[0].webContents.destroyed, false);
  assert.equal(views[1].webContents.destroyed, true);
  assert.equal(views[2].webContents.destroyed, true);
  assert.equal(children.size, 1);
  assert.equal(service.getTokenEntry('old'), null);
  for (const session of sessions.values()) assert.equal(headersFor(session, localUrl)['X-Preview-Token'], undefined);
  await service.showPane('first', localUrl);
  assert.equal(views.length, 4);
  assert.deepEqual(views[3].bounds, { x: 0, y: 0, width: 0, height: 0 });
});

test('dispose closes legacy, visible and hidden panes and unregisters lifecycle listeners', async (context) => {
  const { service, views, children, window, events } = harness(context, { closeOnly: true });
  service.loadUrl(browserUrl, 'browser');
  await service.showPane('first', localUrl);
  await service.showPane('second', browserUrl, 'browser');
  service.hidePane('second');
  service.dispose();
  service.dispose();
  assert.equal(children.size, 0);
  assert.equal(window.listenerCount('closed'), 0);
  for (const view of views) {
    assert.equal(view.webContents.destroyed, true);
    assert.equal(view.webContents.closeCalls.length, 1);
  }
  events.length = 0;
  views[1].webContents.emit('page-title-updated', {}, 'Late');
  assert.deepEqual(events, []);
  await assert.rejects(service.showPane('new', localUrl), /disposed/);
  assert.throws(() => service.setPaneBounds('new', bounds), /disposed/);
});

test('window close disposes all views, with a destroy fallback for older mocks', async (context) => {
  const { service, views, children, window } = harness(context, { destroyOnly: true });
  await service.showPane('first', localUrl);
  await service.showPane('second', browserUrl, 'browser');
  window.emit('closed');
  assert.equal(children.size, 0);
  assert.equal(views[0].webContents.destroyCalls, 1);
  assert.equal(views[1].webContents.destroyCalls, 1);
});

test('unchanged pane bounds avoid native layout while changed and restored bounds still apply', async (context) => {
  const { service, views } = harness(context);
  service.setPaneBounds('performance', bounds);
  await service.showPane('performance', browserUrl, 'browser');
  const view = views[0];
  assert.equal(view.visible, true);
  const initialCalls = view.boundsCalls;
  for (let i = 0; i < 100; i++) service.setPaneBounds('performance', { ...bounds });
  await service.showPane('performance', browserUrl, 'browser');
  assert.equal(view.boundsCalls, initialCalls);
  service.setPaneBounds('performance', { ...bounds, width: 500 });
  assert.equal(view.boundsCalls, initialCalls + 1);
  assert.equal(view.bounds.width, 500);
  service.hidePane('performance');
  assert.equal(view.visible, false);
  const hiddenCalls = view.boundsCalls;
  service.hidePane('performance');
  service.setPaneBounds('performance', { ...bounds, width: 510 });
  assert.equal(view.boundsCalls, hiddenCalls);
  await service.showPane('performance', browserUrl, 'browser');
  assert.equal(view.visible, true);
  assert.equal(view.bounds.width, 510);
  assert.equal(view.boundsCalls, hiddenCalls + 1);
  assert.equal(view.webContents.loads.length, 1);
});

test('unopened history controls report meaningful failures', (context) => {
  const { service, views } = harness(context);
  service.setPaneBounds('unshown', bounds);
  for (const action of ['backPane', 'forwardPane', 'reloadPane']) {
    assert.throws(() => service[action]('missing'), /not open/);
    assert.throws(() => service[action]('unshown'), /not open/);
  }
  assert.equal(views.length, 0);
});

test('native attach failures reject showPane and destroy partially constructed contents', async (context) => {
  const { service, views, children } = harness(context, { attachError: new Error('Window is closing') });
  await assert.rejects(service.showPane('first', localUrl), /Window is closing/);
  assert.equal(views[0].webContents.destroyed, true);
  assert.equal(children.size, 0);
});

test('history and reload cannot bypass a pane policy after its allowed port changes', async (context) => {
  const { service, views } = harness(context);
  await service.showPane('first', browserUrl, 'browser');
  await service.showPane('first', localUrl, 3100);
  assert.throws(() => service.backPane('first'), /History URL is not allowed/);
  assert.equal(views[0].webContents.getURL(), localUrl);
  views[0].webContents.url = 'file:///C:/blocked.txt';
  assert.throws(() => service.reloadPane('first'), /Reload URL is not allowed/);
  assert.equal(views[0].webContents.reloads, 0);
});

test('page-initiated navigation supersedes pending load failures without an error state', async (context) => {
  const { service, views, events } = harness(context);
  await service.showPane('first', browserUrl, 'browser');
  const wc = views[0].webContents;
  const pending = deferred();
  wc.nextLoads.push(pending);
  const loading = service.showPane('first', 'https://example.com/pending', 'browser');
  wc.emit('did-start-navigation', {}, 'https://example.com/new', false, true);
  wc.commit('https://example.com/new');
  events.length = 0;
  pending.reject(new Error('Previous navigation failed'));
  await loading;
  wc.emit('did-fail-load', {}, -105, 'Previous document', 'https://example.com/pending', true);
  assert.deepEqual(events, []);
});

test('showing an already visible pane preserves its audio mute state', async (context) => {
  const { service, views } = harness(context);
  await service.showPane('first', localUrl);
  views[0].webContents.setAudioMuted(true);
  await service.showPane('first', localUrl);
  assert.equal(views[0].webContents.audioMuted, true);
});

test('failed view close falls back to destroy when the mock supports it', async (context) => {
  const { service, views } = harness(context);
  await service.showPane('first', localUrl);
  views[0].webContents.close = () => { throw new Error('close failed'); };
  service.closePane('first');
  assert.equal(views[0].webContents.destroyed, true);
  assert.equal(views[0].webContents.destroyCalls, 1);
});

test('dispose still cleans other views and capabilities when one native close fails', async (context) => {
  const { service, views, children, window } = harness(context, { closeOnly: true });
  service.loadUrl(browserUrl, 'browser');
  await service.showPane('first', localUrl);
  await service.showPane('second', browserUrl, 'browser');
  service.registerToken('token', { kind: 'pdf' });
  views[1].webContents.close = () => { throw new Error('Native close failed'); };
  assert.throws(() => service.dispose(), /Failed to dispose/);
  assert.equal(views[0].webContents.destroyed, true);
  assert.equal(views[2].webContents.destroyed, true);
  assert.equal(children.size, 0);
  assert.equal(window.listenerCount('closed'), 0);
  assert.equal(service.getTokenEntry('token'), null);
});

test('workspace revocation still closes sibling panes and drops capabilities after a close failure', async (context) => {
  const { service, views, sessions } = harness(context, { closeOnly: true });
  await service.showPane('first', localUrl);
  await service.showPane('second', browserUrl, 'browser');
  service.registerToken('token', { kind: 'pdf' });
  service.registerRuntimeToken(3100, 'token');
  views[0].webContents.close = () => { throw new Error('Native close failed'); };
  assert.throws(() => service.revokeAllTokens(), /workspace revocation/);
  assert.equal(views[1].webContents.destroyed, true);
  assert.equal(service.getTokenEntry('token'), null);
  for (const session of sessions.values()) assert.equal(headersFor(session, localUrl)['X-Preview-Token'], undefined);
});

test('queued popup navigation cannot reveal or unmute a hidden pane', async (context) => {
  const { service, views } = harness(context);
  service.setPaneBounds('browser', bounds);
  await service.showPane('browser', browserUrl, 'browser');
  const view = views[0];
  view.webContents.openWindow({ url: 'https://example.org/popup' });
  service.hidePane('browser');
  await new Promise(setImmediate);
  assert.equal(view.webContents.getURL(), 'https://example.org/popup');
  assert.equal(view.webContents.audioMuted, true);
  assert.deepEqual(view.bounds, { x: 0, y: 0, width: 0, height: 0 });
  await service.showPane('browser', browserUrl, 'browser');
  assert.equal(view.webContents.getURL(), 'https://example.org/popup');
  assert.equal(view.webContents.loads.length, 2);
});

test('same requested URL survives bounds updates and back-forward navigation without new loads', async (context) => {
  const { service, views } = harness(context);
  await service.showPane('browser', browserUrl, 'browser');
  const wc = views[0].webContents;
  wc.commit('https://example.com/second');
  wc.commit('https://example.com/third');
  service.backPane('browser');
  service.setPaneBounds('browser', bounds);
  await service.showPane('browser', browserUrl, 'browser');
  assert.equal(wc.getURL(), 'https://example.com/second');
  service.forwardPane('browser');
  service.hidePane('browser');
  service.setPaneBounds('browser', { ...bounds, y: 100 });
  await service.showPane('browser', browserUrl, 'browser');
  assert.equal(wc.getURL(), 'https://example.com/third');
  assert.deepEqual(wc.loads, [browserUrl]);
});

test('explicit retry failures reach the parent catch and hidden retries do not reveal the pane', async (context) => {
  const { service, views, events } = harness(context);
  await service.showPane('first', localUrl);
  const wc = views[0].webContents;
  wc.emit('did-fail-load', {}, -105, 'Connection lost', localUrl, true);
  service.hidePane('first');
  const pending = deferred();
  wc.nextLoads.push(pending);
  const retrying = service.reloadPane('first');
  pending.reject(new Error('Retry connection refused'));
  await assert.rejects(retrying, /Retry connection refused/);
  assert.equal(wc.audioMuted, true);
  assert.deepEqual(views[0].bounds, { x: 0, y: 0, width: 0, height: 0 });
  assert.deepEqual(events.at(-1), { paneId: 'first', loading: false, error: 'Retry connection refused' });
  await service.showPane('first', localUrl);
  assert.equal(wc.loads.length, 2);
});

test('an old failure queued before replacement cannot overwrite the new page', async context => {
  const { service, views, events } = harness(context);
  await service.showPane('browser', browserUrl, 'browser');
  const wc = views[0].webContents;
  wc.emit('did-fail-load', {}, -105, 'old failed page', browserUrl, true);
  await service.showPane('browser', 'https://example.com/new', 'browser');
  await new Promise(setImmediate);
  assert.equal(wc.getURL(), 'https://example.com/new');
  assert.equal(events.some(event => event.error === 'old failed page'), false);
});

test('an old failure cannot supersede stop or a reopened pane', async context => {
  const { service, views, events } = harness(context);
  await service.showPane('browser', browserUrl, 'browser');
  const wc = views[0].webContents;
  wc.emit('did-fail-load', {}, -102, 'connection refused', browserUrl, true);
  await service.stopPane('browser');
  await new Promise(setImmediate);
  assert.match(decodeURIComponent(wc.getURL()), /data-preview-page="stopped"/);
  service.closePane('browser');
  await service.showPane('browser', 'https://example.com/reopened', 'browser');
  assert.equal(views[1].webContents.getURL(), 'https://example.com/reopened');
  assert.equal(events.some(event => event.error), false);
});

test('a same-URL new document isolates the previous load rejection', async context => {
  const { service, views, events } = harness(context);
  await service.showPane('browser', browserUrl, 'browser');
  const wc = views[0].webContents;
  const pending = deferred();
  wc.nextLoads.push(pending);
  const previous = service.showPane('browser', 'https://example.com/same', 'browser');
  wc.emit('did-start-navigation', {}, 'https://example.com/same', false, true);
  wc.commit('https://example.com/same');
  pending.reject(new Error('stale same-URL failure'));
  await previous;
  assert.equal(wc.getURL(), 'https://example.com/same');
  assert.equal(events.some(event => event.error), false);
});

test('runtime capability headers stay with the owning port and frame', async context => {
  const { service, sessions } = harness(context, { sharedSession: true });
  service.registerRuntimeToken(3100, 'owned-token');
  await service.showPane('owned', localUrl, 3100);
  await service.showPane('external', browserUrl, 'browser');
  const ses = [...sessions.values()][0];
  assert.equal(headersFor(ses, localUrl)['X-Preview-Token'], 'owned-token');
  assert.equal(headersFor(ses, localUrl, { webContentsId: ses.webContentsIds[1] })['X-Preview-Token'], undefined);
  assert.equal(headersFor(ses, localUrl, { resourceType: 'xhr', frame: { url: browserUrl } })['X-Preview-Token'], undefined);
  assert.equal(headersFor(ses, localUrl, { resourceType: 'xhr', frame: { url: localUrl } })['X-Preview-Token'], 'owned-token');
  assert.equal(headersFor(ses, localUrl, { webContentsId: 0 })['X-Preview-Token'], undefined);
});

test('placeholder history is invisible to back and forward navigation', async context => {
  const { service, views } = harness(context);
  await service.showPane('browser', browserUrl, 'browser');
  const wc = views[0].webContents;
  assert.equal(wc.internalLoads.length, 1);
  assert.equal(service._panes.get('browser').canGoBack(), false);
  wc.emit('did-fail-load', {}, -105, 'failure', browserUrl, true);
  await new Promise(setImmediate);
  await service.showPane('browser', 'https://example.com/next', 'browser');
  service.backPane('browser');
  assert.equal(wc.getURL(), browserUrl);
  service.forwardPane('browser');
  assert.equal(wc.getURL(), 'https://example.com/next');
});

test('actual cancellation clears an already scheduled automatic retry', async context => {
  context.mock.timers.enable({ apis: ['setTimeout'] });
  const { service, views, events } = harness(context);
  await service.showPane('browser', browserUrl, 'browser');
  const wc = views[0].webContents;
  wc.emit('did-fail-load', {}, -102, 'ERR_CONNECTION_REFUSED', browserUrl, true);
  await new Promise(setImmediate);
  assert.equal(events.some(event => event.nativePage === 'retry' && event.retryDelay === 1000), true);
  await service.stopPane('browser');
  context.mock.timers.tick(40000);
  await new Promise(setImmediate);
  assert.equal(wc.loads.length, 1);
  assert.match(decodeURIComponent(wc.getURL()), /data-preview-page="stopped"/);
  for (const code of [-102, -105]) wc.emit('did-fail-load', {}, code, 'late cancelled failure', browserUrl, true);
  await new Promise(setImmediate);
  context.mock.timers.tick(40000);
  assert.equal(wc.loads.length, 1);
  assert.match(decodeURIComponent(wc.getURL()), /data-preview-page="stopped"/);
});

test('a transient failure retries the real URL once and resets its budget on success', async context => {
  context.mock.timers.enable({ apis: ['setTimeout'] });
  const { service, views, events } = harness(context);
  await service.showPane('browser', browserUrl, 'browser');
  const wc = views[0].webContents;
  const pending = deferred();
  wc.nextLoads.push(pending);
  const loading = service.showPane('browser', 'https://example.com/transient', 'browser');
  pending.reject(Object.assign(new Error('ERR_CONNECTION_REFUSED'), { errno: -102 }));
  await new Promise(setImmediate);
  context.mock.timers.tick(1000);
  await loading;
  assert.equal(wc.getURL(), 'https://example.com/transient');
  assert.equal(wc.loads.length, 3);
  assert.equal(events.at(-1).loading, false);
  assert.equal(service._panes.get('browser')._retryCount, 0);
});
