'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const { createBackgroundBrowserService } = require('../electron/background-browser.cjs');

async function fixture(context) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'yoy-browser-download-cancel-'));
  const service = createBackgroundBrowserService();
  const page = { url: 'https://fixture.invalid/', closeCount: 0, close() { this.closeCount += 1; }, downloads: [], activeDownloads: new Set(), downloadRoot: root, win: { once() {}, webContents: { session: {} } } };
  service._createPage = async () => page;
  const opened = await service.execute({ sessionId: 'owner', workspaceRoot: root, tool: 'background_browser_open', input: { url: page.url } });
  assert.equal(opened.ok, true, opened.output);
  context.after(async () => {
    await service.disposeAll();
    assert.equal(path.dirname(root).toLowerCase(), path.resolve(os.tmpdir()).toLowerCase());
    assert.ok(path.basename(root).startsWith('yoy-browser-download-cancel-'));
    await fs.rm(root, { recursive: true, force: true });
  });
  return { root, service, page, browserId: opened.data.browserId };
}

test('closing a page settles an already claimed download and cancels its active transfer', async context => {
  const { root, service, page, browserId } = await fixture(context);
  let settled = 0;
  let cancelled = 0;
  page.downloadRequest = { settle(result) { settled += 1; assert.equal(result.ok, false); page.downloadRequest = null; } };
  page.activeDownloads.add({ cancel() { cancelled += 1; } });
  page.armedDownload = { maxBytes: 1024 };
  const result = await service.execute({ sessionId: 'owner', workspaceRoot: root, tool: 'background_browser_close', input: { browserId } });
  assert.equal(result.ok, true, result.output);
  assert.equal(settled, 1);
  assert.equal(cancelled, 1);
  assert.equal(page.activeDownloads.size, 0);
  assert.equal(page.armedDownload, null);
  assert.deepEqual(service.status(), []);
  assert.equal((await service.execute({ sessionId: 'owner', workspaceRoot: root, tool: 'background_browser_close', input: { browserId } })).ok, true);
  assert.equal(page.closeCount, 1);
});

test('a pre-cancelled fallback never issues a fetch', async context => {
  const { service, page } = await fixture(context);
  const controller = new AbortController();
  controller.abort(new Error('download-cancelled'));
  page.win.webContents.session.fetch = () => { assert.fail('Cancelled request must not fetch'); };
  await assert.rejects(service._fetchIntoDownloads(page, new URL('https://fixture.invalid/file.bin'), 1024, undefined, controller.signal), /download-cancelled/);
});

test('a fallback fetch receives cancellation and a late response cannot write a file', async context => {
  const { root, service, page } = await fixture(context);
  const controller = new AbortController();
  let resolveFetch;
  page.win.webContents.session.fetch = (_url, options) => {
    assert.equal(options.signal, controller.signal);
    return new Promise(resolve => { resolveFetch = resolve; });
  };
  const result = assert.rejects(service._fetchIntoDownloads(page, new URL('https://fixture.invalid/file.bin'), 1024, undefined, controller.signal), /download-cancelled/);
  controller.abort(new Error('download-cancelled'));
  resolveFetch({ ok: true, arrayBuffer: async () => Buffer.from('late bytes') });
  await result;
  assert.deepEqual(page.downloads, []);
  await assert.rejects(fs.stat(path.join(root, 'downloads')), error => error.code === 'ENOENT');
});

test('cancellation while the fallback reads the body cannot save late bytes', async context => {
  const { root, service, page } = await fixture(context);
  const controller = new AbortController();
  let resolveBody;
  let bodyStarted;
  const started = new Promise(resolve => { bodyStarted = resolve; });
  page.win.webContents.session.fetch = async () => ({ ok: true, arrayBuffer: () => {
    bodyStarted();
    return new Promise(resolve => { resolveBody = resolve; });
  } });
  const result = assert.rejects(service._fetchIntoDownloads(page, new URL('https://fixture.invalid/file.bin'), 1024, undefined, controller.signal), /download-cancelled/);
  await started;
  controller.abort(new Error('download-cancelled'));
  resolveBody(Buffer.from('late body bytes'));
  await result;
  assert.deepEqual(page.downloads, []);
  await assert.rejects(fs.stat(path.join(root, 'downloads')), error => error.code === 'ENOENT');
});

test('an uncancelled fallback still saves exactly the received bytes', async context => {
  const { root, service, page } = await fixture(context);
  const bytes = Buffer.from([0, 7, 16, 200, 255]);
  page.win.webContents.session.fetch = async () => ({ ok: true, headers: { get: name => name === 'content-type' ? 'application/octet-stream' : '' }, arrayBuffer: async () => bytes });
  const result = await service._fetchIntoDownloads(page, new URL('https://fixture.invalid/file.bin'), 1024, undefined, new AbortController().signal);
  assert.equal(result.ok, true, result.output);
  assert.deepEqual(await fs.readFile(path.join(root, result.data.path)), bytes);
});

test('a hung active browser operation times out, closes its page and never reports late success', { timeout: 2000 }, async context => {
  const { root, service, page, browserId } = await fixture(context);
  service._operationTimeoutMs = 20;
  let resolveInspect;
  service.inspect = () => new Promise(resolve => { resolveInspect = resolve; });
  const result = await service.execute({ sessionId: 'owner', workspaceRoot: root, tool: 'background_browser_inspect', input: { browserId } });
  assert.equal(result.ok, false);
  assert.match(result.output, /执行超时/);
  assert.equal(page.closeCount, 1);
  assert.deepEqual(service.status(), []);
  resolveInspect({ ok: true, output: 'late-success' });
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(service.status(), []);
});

test('a waiting operation has its own deadline without closing the active page', { timeout: 2000 }, async context => {
  const { root, service, page, browserId } = await fixture(context);
  service._operationTimeoutMs = 1000;
  let resolveInspect;
  let inspectStarted;
  const started = new Promise(resolve => { inspectStarted = resolve; });
  service.inspect = () => { inspectStarted(); return new Promise(resolve => { resolveInspect = resolve; }); };
  const active = service.execute({ sessionId: 'owner', workspaceRoot: root, tool: 'background_browser_inspect', input: { browserId } });
  await started;
  service._operationTimeoutMs = 20;
  let filled = false;
  service.fill = async () => { filled = true; return { ok: true }; };
  const queued = await service.execute({ sessionId: 'owner', workspaceRoot: root, tool: 'background_browser_fill', input: { browserId, selector: '#field', value: 'never-written' } });
  assert.equal(queued.ok, false);
  assert.match(queued.output, /等待超时/);
  assert.equal(page.closeCount, 0);
  resolveInspect({ ok: true, output: 'active-completed' });
  assert.equal((await active).ok, true);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(filled, false);
  assert.equal(service.status().length, 1);
});

test('an opening deadline closes a late-created page instead of registering a zombie handle', { timeout: 2000 }, async context => {
  const { root, service } = await fixture(context);
  service._operationTimeoutMs = 20;
  let resolvePage;
  let closed = 0;
  service._createPage = () => new Promise(resolve => { resolvePage = resolve; });
  const result = await service.execute({ sessionId: 'late-owner', workspaceRoot: root, tool: 'background_browser_open', input: { url: 'https://fixture.invalid/late' } });
  assert.equal(result.ok, false);
  assert.match(result.output, /打开超时/);
  resolvePage({ url: 'https://fixture.invalid/late', close() { closed += 1; } });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(closed, 1);
  assert.equal(service.status().some(page => page.sessionId === 'late-owner'), false);
});
