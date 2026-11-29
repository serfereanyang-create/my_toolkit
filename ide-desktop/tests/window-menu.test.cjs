// JavaScript (CommonJS), Node.js built-in test runner.
'use strict';

const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { test } = require('node:test');
const { registerWindowMenu } = require('../electron/window-menu.cjs');

function fakeIpc() {
  const handlers = new Map();
  const registrations = [];
  const removals = [];
  return {
    handlers, registrations, removals,
    handle(channel, handler) {
      assert.equal(handlers.has(channel), false, 'duplicate invoke handler');
      registrations.push(channel);
      handlers.set(channel, handler);
    },
    removeHandler(channel) {
      removals.push(channel);
      handlers.delete(channel);
    },
  };
}

function harness(t, ipcMain = fakeIpc()) {
  const window = new EventEmitter();
  const geometry = { x: -1600, y: 70, width: 320, height: 180 };
  const state = { zoom: 1, windowDestroyed: false, contentsDestroyed: false };
  const sent = [];
  const templates = [];
  const popups = [];
  const mainFrame = { parent: null, processId: 101, routingId: 1 };
  const webContents = {
    mainFrame,
    getZoomFactor: () => state.zoom,
    isDestroyed: () => state.contentsDestroyed,
    send: (...args) => sent.push(args),
  };
  window.webContents = webContents;
  window.isDestroyed = () => state.windowDestroyed;
  window.getContentBounds = () => ({ ...geometry });
  const Menu = {
    buildFromTemplate(template) {
      templates.push(template);
      return { popup: options => { popups.push(options); } };
    },
  };
  const cleanup = registerWindowMenu({ ipcMain, Menu, window });
  t.after(cleanup);
  return {
    ipcMain, Menu, window, webContents, state, geometry,
    sent, templates, popups, cleanup,
    event: { sender: webContents, senderFrame: mainFrame },
    invoke(request, event = this.event) {
      const { menu, ...position } = request;
      return ipcMain.handlers.get('window.menu')(event, menu, position);
    },
  };
}

const request = (menu = 'file', x = 12, y = 30) => ({ menu, x, y });

const expectedMenus = {
  file: [
    ['新建对话', 'new-chat'],
    ['新建标签页', 'new-tab'],
    ['打开工作区', 'open-workspace'],
    ['快速打开文件', 'quick-open'],
    ['设置', 'settings'],
    ['关闭窗口', null, 'close'],
  ],
  edit: [
    ['撤销', null, 'undo'],
    ['重做', null, 'redo'],
    ['剪切', null, 'cut'],
    ['复制', null, 'copy'],
    ['粘贴', null, 'paste'],
    ['全选', null, 'selectAll'],
  ],
  view: [
    ['切换侧栏', 'toggle-sidebar'],
    ['终端', 'toggle-terminal'],
    ['浏览器', 'toggle-browser'],
    ['搜索', 'search'],
    ['命令面板', 'palette'],
    ['全屏', null, 'togglefullscreen'],
  ],
  help: [
    ['键盘快捷键', 'shortcuts'],
    ['关于', 'show-about'],
  ],
};

test('registers exactly the literal window.menu invoke channel', async t => {
  const h = harness(t);
  assert.equal(typeof h.cleanup, 'function');
  assert.deepEqual(h.ipcMain.registrations, ['window.menu']);
  assert.deepEqual([...h.ipcMain.handlers.keys()], ['window.menu']);
  assert.equal(h.window.listenerCount('closed'), 1);
  assert.deepEqual(await h.invoke(request()), { ok: true });
  assert.equal(h.popups[0].window, h.window);
});

test('rejects another webContents even when it supplies the current main frame', async t => {
  const h = harness(t);
  const other = { ...h.webContents };
  for (const event of [
    { sender: other, senderFrame: h.webContents.mainFrame },
    { sender: other, senderFrame: { parent: null } },
    { sender: null, senderFrame: h.webContents.mainFrame },
  ]) {
    await assert.rejects(h.invoke(request(), event), /current window main frame/);
  }
  assert.equal(h.templates.length, 0);
  assert.equal(h.popups.length, 0);
});

test('rejects subframes, missing frames and lookalike frame identities', async t => {
  const h = harness(t);
  for (const event of [
    { sender: h.webContents, senderFrame: { parent: h.webContents.mainFrame } },
    { sender: h.webContents, senderFrame: { ...h.webContents.mainFrame } },
    { sender: h.webContents, senderFrame: null },
    { sender: h.webContents },
    {},
    null,
  ]) {
    await assert.rejects(h.invoke(request(), event), /current window main frame/);
  }
  // Two absent frame values must not compare equal and authorize a request.
  h.webContents.mainFrame = null;
  await assert.rejects(h.invoke(request(), {
    sender: h.webContents, senderFrame: null,
  }), /current window main frame/);
  assert.equal(h.popups.length, 0);
});

test('checks the current main frame on every invocation after navigation', async t => {
  const h = harness(t);
  const nextFrame = { parent: null, processId: 202, routingId: 2 };
  h.webContents.mainFrame = nextFrame;
  await assert.rejects(h.invoke(request()), /current window main frame/);
  assert.deepEqual(await h.invoke(request(), {
    sender: h.webContents, senderFrame: nextFrame,
  }), { ok: true });
  assert.equal(h.popups.length, 1);
});

test('rejects invokes from destroyed windows or webContents before reading geometry', async t => {
  for (const flag of ['windowDestroyed', 'contentsDestroyed']) {
    const h = harness(t);
    h.state[flag] = true;
    h.window.getContentBounds = () => { throw new Error('must not read geometry'); };
    await assert.rejects(h.invoke(request()), /current window main frame/);
    assert.equal(h.templates.length, 0);
  }
});

test('only the four fixed menu IDs can construct a native menu', async t => {
  const h = harness(t);
  for (const menu of [
    undefined, null, '', 'File', 'window', 'new-chat',
    '__proto__', 'constructor', 'toString', 1, true, {}, [],
    new String('file'),
  ]) {
    await assert.rejects(h.invoke({ menu, x: 12, y: 30 }), /Invalid window menu ID/);
  }
  assert.equal(h.templates.length, 0);
});

test('rejects malformed requests and renderer-provided actions or templates', async t => {
  const h = harness(t);
  for (const input of [
    undefined, null, 'file', 0, true, [],
    { x: 12, y: 30, action: 'delete-workspace' },
    { x: 12, y: 30, template: [{ role: 'quit' }] },
    { x: 12, y: 30, items: [{ click: 'execute-anything' }] },
    { ...request() },
    JSON.parse('{"x":1,"y":1,"__proto__":{}}'),
  ]) {
    await assert.rejects(h.ipcMain.handlers.get('window.menu')(
      h.event, 'file', input,
    ), /Invalid window menu request/);
  }
  assert.equal(h.templates.length, 0);
  assert.deepEqual(h.sent, []);
});

test('requires both coordinates to be finite numbers without coercion', async t => {
  const h = harness(t);
  for (const invalid of [
    undefined, null, '12', NaN, Infinity, -Infinity,
    {}, [], true, 12n, new Number(12),
  ]) {
    for (const axis of ['x', 'y']) {
      await assert.rejects(h.invoke({
        ...request(), [axis]: invalid,
      }), /coordinates must be finite numbers/);
    }
  }
  assert.equal(h.templates.length, 0);
});

test('converts renderer CSS coordinates with the live zoom and rounds to DIP', async t => {
  const h = harness(t);
  for (const [zoom, x, y] of [
    [1, 10, 21],
    [1.25, 13, 26],
    [0.8, 8, 16],
    [0.5, 5, 10],
    [2, 21, 41],
  ]) {
    h.state.zoom = zoom;
    await h.invoke(request('file', 10.4, 20.6));
    assert.deepEqual(h.popups.at(-1), { window: h.window, x, y });
  }
});

test('clamps converted coordinates inside content bounds and ignores screen origin', async t => {
  const h = harness(t);
  h.state.zoom = 2;
  for (const [x, y, expectedX, expectedY] of [
    [-40, 500, 0, 179],
    [160, 90, 319, 179],
    [150, 80, 300, 160],
    [Number.MAX_VALUE, Number.MAX_VALUE, 319, 179],
    [-Number.MAX_VALUE, -Number.MAX_VALUE, 0, 0],
  ]) {
    await h.invoke(request('edit', x, y));
    assert.deepEqual(h.popups.at(-1), {
      window: h.window, x: expectedX, y: expectedY,
    });
  }
});

test('reads resized content bounds per invoke and handles one-pixel content', async t => {
  const h = harness(t);
  await h.invoke(request('help', 300, 150));
  h.geometry.width = 100;
  h.geometry.height = 50;
  await h.invoke(request('help', 300, 150));
  assert.deepEqual(h.popups.at(-1), { window: h.window, x: 99, y: 49 });
  h.geometry.width = 1;
  h.geometry.height = 1;
  await h.invoke(request('help', 300, -100));
  assert.deepEqual(h.popups.at(-1), { window: h.window, x: 0, y: 0 });
});

test('invalid zoom or content dimensions never reach the native popup', async t => {
  const h = harness(t);
  for (const zoom of [0, -1, NaN, Infinity, -Infinity, '2', null]) {
    h.state.zoom = zoom;
    await assert.rejects(h.invoke(request()), /Invalid window menu content geometry/);
  }
  h.state.zoom = 1;
  for (const axis of ['width', 'height']) {
    for (const invalid of [0, -1, NaN, Infinity, -Infinity, '100', null, 0.5]) {
      h.geometry[axis] = invalid;
      await assert.rejects(h.invoke(request()), /Invalid window menu content geometry/);
    }
    h.geometry[axis] = 100;
  }
  assert.equal(h.templates.length, 0);
});

test('all menus have the exact Chinese labels, fixed order and native roles', async t => {
  const h = harness(t);
  for (const [id, expected] of Object.entries(expectedMenus)) {
    assert.deepEqual(await h.invoke(request(id)), { ok: true });
    const template = h.templates.at(-1);
    assert.deepEqual(template.map(item => item.label), expected.map(item => item[0]));
    expected.forEach(([, action, role], index) => {
      const item = template[index];
      assert.equal(item.role, role);
      assert.equal(Object.hasOwn(item, 'accelerator'), false);
      if (role) {
        assert.equal(item.registerAccelerator, false);
        assert.equal(Object.hasOwn(item, 'click'), false);
      } else {
        assert.equal(typeof action, 'string');
        assert.equal(typeof item.click, 'function');
      }
    });
  }
});

test('fixed action clicks send only their action to the owning webContents', async t => {
  const h = harness(t);
  const expectedSends = [];
  const otherWindow = {
    webContents: { send: () => { throw new Error('wrong target window'); } },
  };
  for (const [id, expected] of Object.entries(expectedMenus)) {
    await h.invoke(request(id));
    const template = h.templates.at(-1);
    expected.forEach(([, action], index) => {
      if (!action) return;
      template[index].click({ action: 'injected' }, otherWindow, { action: 'injected' });
      expectedSends.push(['window.menuAction', action]);
    });
  }
  assert.deepEqual(h.sent, expectedSends);
  assert.equal(h.sent.length, 12);
});

test('clicks after cleanup or destruction do not send stale menu actions', async t => {
  for (const retire of ['cleanup', 'windowDestroyed', 'contentsDestroyed']) {
    const h = harness(t);
    await h.invoke(request());
    const item = h.templates[0][0];
    if (retire === 'cleanup') h.cleanup();
    else h.state[retire] = true;
    item.click();
    assert.deepEqual(h.sent, []);
  }
});

test('cleanup removes only window.menu, detaches the close listener and is idempotent', async t => {
  const h = harness(t);
  const unrelatedHandler = () => 'unrelated';
  h.ipcMain.handle('unrelated.channel', unrelatedHandler);
  const retiredHandler = h.ipcMain.handlers.get('window.menu');
  h.cleanup();
  h.cleanup();
  h.window.emit('closed');
  assert.equal(h.window.listenerCount('closed'), 0);
  assert.equal(h.ipcMain.handlers.has('window.menu'), false);
  assert.equal(h.ipcMain.handlers.get('unrelated.channel'), unrelatedHandler);
  assert.deepEqual(h.ipcMain.removals, ['window.menu']);
  await assert.rejects(retiredHandler(h.event, 'file', { x: 12, y: 30 }), /current window main frame/);
});

test('closing the current window automatically cleans up its invoke handler', t => {
  const h = harness(t);
  h.state.windowDestroyed = true;
  h.window.emit('closed');
  assert.equal(h.ipcMain.handlers.has('window.menu'), false);
  assert.deepEqual(h.ipcMain.removals, ['window.menu']);
  h.cleanup();
  assert.deepEqual(h.ipcMain.removals, ['window.menu']);
});

test('a new window replaces registration and old close or cleanup cannot remove it', async t => {
  const ipcMain = fakeIpc();
  const old = harness(t, ipcMain);
  await old.invoke(request());
  const retiredHandler = ipcMain.handlers.get('window.menu');
  const staleClick = old.templates[0][0].click;
  const current = harness(t, ipcMain);
  const currentHandler = ipcMain.handlers.get('window.menu');
  assert.notEqual(currentHandler, retiredHandler);
  assert.equal(old.window.listenerCount('closed'), 0);
  assert.deepEqual(ipcMain.registrations, ['window.menu', 'window.menu']);
  assert.deepEqual(ipcMain.removals, ['window.menu']);

  old.window.emit('closed');
  old.cleanup();
  staleClick();
  assert.equal(ipcMain.handlers.get('window.menu'), currentHandler);
  assert.deepEqual(ipcMain.removals, ['window.menu']);
  assert.deepEqual(old.sent, []);
  await assert.rejects(retiredHandler(old.event, 'file', { x: 12, y: 30 }), /current window main frame/);
  await assert.rejects(current.invoke(request(), old.event), /current window main frame/);
  assert.deepEqual(await current.invoke(request('help')), { ok: true });
  assert.equal(current.popups[0].window, current.window);

  current.cleanup();
  assert.equal(ipcMain.handlers.has('window.menu'), false);
  assert.deepEqual(ipcMain.removals, ['window.menu', 'window.menu']);
});

test('registering the same window again safely retires the earlier cleanup', async t => {
  const h = harness(t);
  const secondCleanup = registerWindowMenu(h);
  t.after(secondCleanup);
  const currentHandler = h.ipcMain.handlers.get('window.menu');
  h.cleanup();
  assert.equal(h.ipcMain.handlers.get('window.menu'), currentHandler);
  assert.equal(h.window.listenerCount('closed'), 1);
  assert.deepEqual(await h.invoke(request()), { ok: true });
  h.window.emit('closed');
  assert.equal(h.ipcMain.handlers.has('window.menu'), false);
});

test('registrations and cleanup are independent for separate ipcMain instances', async t => {
  const first = harness(t);
  const second = harness(t);
  first.cleanup();
  assert.equal(first.ipcMain.handlers.has('window.menu'), false);
  assert.deepEqual(await second.invoke(request('edit')), { ok: true });
  assert.deepEqual(second.ipcMain.removals, []);
});
