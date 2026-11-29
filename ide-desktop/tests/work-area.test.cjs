'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const { createWorkAreaService } = require('../electron/work-area.cjs');

function deferred() {
  let resolve;
  const promise = new Promise(done => { resolve = done; });
  return { promise, resolve };
}

async function fixture(action) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'work-area-'));
  const workspace = path.join(root, 'project');
  await fs.mkdir(workspace);
  const file = path.join(root, 'generated.docx');
  await fs.writeFile(file, 'actual file bytes');
  let currentRoot = workspace;
  const tokens = new Map();
  const frames = [];
  const targets = [];
  let callback;
  let unsubscribed = 0;
  const previewService = { registerToken: (token, entry) => tokens.set(token, entry), revokeToken: token => tokens.delete(token), getTokenEntry: token => tokens.get(token) };
  const browser = { getPresentationInfo: () => ({ url: 'https://example.com/', width: 1280, height: 800 }), watchPresentation: (_owner, listener) => { callback = listener; return () => { unsubscribed += 1; }; } };
  const area = createWorkAreaService({ workspaceRoot: () => currentRoot, previewService, backgroundBrowser: browser, onPresentation: target => targets.push(target), showOpenDialog: async () => ({ canceled: true }), openPath: async () => '', openExternal: async () => {} });
  const result = (tool, data, patch = {}) => ({ type: 'tool_result', sessionId: 'session', workspaceRoot: currentRoot, callId: 'call', tool, ok: true, data, ...patch });
  try { await action({ area, root, workspace, file, tokens, frames, targets, browser, result, send: frame => frames.push(frame), emit: frame => callback(frame), unsubscriptions: () => unsubscribed, setRoot: value => { currentRoot = value; } }); }
  finally { area.dispose(); await fs.rm(root, { recursive: true, force: true }); }
}

test('completed generated Office files receive a scoped descriptor without a picker', () => fixture(async ({ area, file, targets, tokens, result, workspace }) => {
  await area.observe(result('create_docx', { path: file }));
  assert.equal(targets.length, 1);
  assert.equal(targets[0].descriptor.absolutePath, await fs.realpath(file));
  assert.equal(targets[0].descriptor.source, 'artifact');
  assert.equal(tokens.get(targets[0].descriptor.token).workspaceRoot, workspace);
}));

test('a native toolCallId HTML write automatically reveals the right work area', () => fixture(async ({ area, workspace, targets }) => {
  const html = path.join(workspace, 'generated.html');
  await fs.writeFile(html, '<!doctype html><title>generated</title><h1>ready</h1>');
  const owner = { sessionId: 'session', workspaceRoot: workspace, tool: 'write_file', toolCallId: 'native-html' };
  await area.observe({ type: 'tool_start', ...owner, input: { path: html } });
  await area.observe({ type: 'tool_result', ...owner, ok: true, data: {} });
  assert.equal(targets.length, 1);
  assert.equal(targets[0].kind, 'file');
  assert.equal(targets[0].reveal, true);
  assert.equal(targets[0].descriptor.kind, 'html');
  assert.equal(targets[0].descriptor.absolutePath, await fs.realpath(html));
}));

test('a successful background Electron screenshot is presented in the results area', () => fixture(async ({ area, targets, workspace }) => {
  const screenshot = path.join(workspace, '.aicode', 'screenshots', 'app-shot.png');
  await fs.mkdir(path.dirname(screenshot), { recursive: true });
  await fs.writeFile(screenshot, Buffer.from('fake-png-bytes'));
  await area.observe({ type: 'tool_result', sessionId: 'session', workspaceRoot: workspace, callId: 'app-shot', tool: 'background_app_screenshot', ok: true, input: {}, data: { appId: '00000000-0000-0000-0000-000000000000', computerImage: { mediaType: 'image/png', path: '.aicode/screenshots/app-shot.png', data: 'AAAA' } } });
  assert.equal(targets.length, 1);
  assert.equal(targets[0].kind, 'file');
  assert.equal(targets[0].descriptor.kind, 'image');
  assert.equal(targets[0].descriptor.absolutePath, await fs.realpath(screenshot));
  assert.deepEqual(targets[0].appFrame, { appId: '00000000-0000-0000-0000-000000000000' });
  await area.restore('session');
  assert.deepEqual(targets[1].appFrame, targets[0].appFrame);
  assert.notEqual(targets[1].descriptor.token, targets[0].descriptor.token);
}));

test('failed, read-only and automation activity never opens a result', () => fixture(async ({ area, file, targets, result }) => {
  await area.observe(result('create_docx', { path: file }, { ok: false }));
  await area.observe(result('read_file', { path: file }, { callId: 'read' }));
  await area.observe(result('create_docx', { path: file }, { callId: 'automation', background: true }));
  assert.deepEqual(targets, []);
}));

test('live page subscriptions stop delivering immediately when hidden or workspace changes', () => fixture(async ({ area, workspace, emit, frames, send, unsubscriptions, setRoot, root }) => {
  const request = { requestId: 'watch', sessionId: 'session', browserId: 'browser', workspaceRoot: workspace };
  await area.watch(request, send);
  emit({ data: 'frame-one' });
  assert.equal(frames.length, 1);
  area.unwatch('watch');
  emit({ data: 'late-frame' });
  assert.equal(frames.length, 1);
  assert.equal(unsubscriptions(), 1);
  setRoot(root);
  await assert.rejects(area.watch(request, send), /工作区/);
}));

test('a cancelled subscription removes a late-installed stream', () => fixture(async ({ area, workspace, browser, send }) => {
  let resolve;
  let stopped = false;
  browser.watchPresentation = () => new Promise(done => { resolve = done; });
  const pending = area.watch({ requestId: 'pending', sessionId: 'session', browserId: 'browser', workspaceRoot: workspace }, send);
  area.unwatch('pending');
  resolve(() => { stopped = true; });
  await pending;
  assert.equal(stopped, true);
}));

test('a completed browser tool follows its existing page rather than loading a clone', () => fixture(async ({ area, result, targets }) => {
  await area.observe(result('background_browser_open', { browserId: 'same-page', url: 'https://example.com/' }));
  assert.equal(targets[0].browserId, 'same-page');
  assert.equal(targets[0].kind, 'browser');
}));

test('coalescing an immediate browser action preserves the opening reveal', () => fixture(async ({ area, result, targets }) => {
  await Promise.all([
    area.observe(result('background_browser_open', { browserId: 'same-page', url: 'https://example.com/' }, { callId: 'open' })),
    area.observe(result('background_browser_inspect', { browserId: 'same-page', url: 'https://example.com/' }, { callId: 'inspect' })),
  ]);
  assert.equal(targets.length, 1);
  assert.equal(targets[0].reveal, true);
}));

test('returning to a conversation regrants its latest completed file', () => fixture(async ({ area, result, file, targets }) => {
  await area.observe(result('create_docx', { path: file }));
  const originalToken = targets[0].descriptor.token;
  assert.equal((await area.restore('session')).restored, true);
  assert.equal(targets.length, 2);
  assert.notEqual(targets[1].descriptor.token, originalToken);
  assert.equal(targets[1].descriptor.absolutePath, await fs.realpath(file));
}));

test('a browser closed while no frame is subscribed still publishes durable closure', () => fixture(async ({ area, result, targets, browser }) => {
  await area.observe(result('background_browser_open', { browserId: 'same-page', url: 'https://example.com/' }, { callId: 'open' }));
  await area.observe(result('background_browser_close', { browserId: 'same-page' }, { callId: 'close' }));
  browser.getPresentationInfo = () => { throw new Error('deleted page must not be read'); };
  assert.equal(targets.at(-1).kind, 'browser-closed');
  await area.restore('session');
  assert.equal(targets.at(-1).kind, 'browser-closed');
}));

test('closing an older browser does not replace the latest Word result on restoration', () => fixture(async ({ area, result, targets, file }) => {
  await area.observe(result('background_browser_open', { browserId: 'old-page', url: 'https://example.com/' }, { callId: 'open' }));
  await area.observe(result('create_docx', { path: file }, { callId: 'document' }));
  await area.observe(result('background_browser_close', { browserId: 'old-page' }, { callId: 'close' }));
  await area.restore('session');
  assert.equal(targets.at(-1).kind, 'file');
  assert.equal(targets.at(-1).descriptor.absolutePath, await fs.realpath(file));
}));

test('the first operation on an existing owned page reveals it without reopening the URL', () => fixture(async ({ area, result, targets }) => {
  await area.observe(result('background_browser_inspect', { browserId: 'existing-page', url: 'https://example.com/' }));
  assert.equal(targets[0].reveal, true);
  assert.equal(targets[0].browserId, 'existing-page');
}));

test('a delayed local browser closure cannot overwrite a Word presentation that finishes meanwhile', () => fixture(async ({ area, result, targets, file, workspace }) => {
  const html = path.join(workspace, 'older.html');
  await fs.writeFile(html, '<h1>older page</h1>');
  await area.observe(result('background_browser_open', { browserId: 'old-page', path: html, url: 'https://example.com/' }, { callId: 'open' }));
  const original = area.files.describeArtifact;
  let release;
  area.files.describeArtifact = candidate => candidate === html ? new Promise(resolve => { release = () => resolve(original(candidate)); }) : original(candidate);
  const closing = area.observe(result('background_browser_close', { browserId: 'old-page' }, { callId: 'close' }));
  await new Promise(setImmediate);
  assert.equal(typeof release, 'function');
  await area.observe(result('create_docx', { path: file }, { callId: 'new-document' }));
  release();
  await closing;
  assert.equal(targets.at(-1).reveal, false);
  await area.restore('session');
  assert.equal(targets.at(-1).descriptor.absolutePath, await fs.realpath(file));
}));

test('closing an older page for the same file preserves the newer live page', () => fixture(async ({ area, result, targets, workspace }) => {
  const html = path.join(workspace, 'shared.html');
  await fs.writeFile(html, '<h1>shared page</h1>');
  await area.observe(result('background_browser_open', { browserId: 'old-page', path: './shared.html' }, { callId: 'open-old' }));
  await area.observe(result('background_browser_open', { browserId: 'new-page', path: process.platform === 'win32' ? html.toUpperCase() : html }, { callId: 'open-new' }));
  await area.observe(result('background_browser_close', { browserId: 'old-page' }, { callId: 'close-old' }));
  assert.equal(targets.at(-1).kind, 'browser-closed');
  assert.equal(targets.at(-1).browserId, 'old-page');
  assert.equal(targets.at(-1).reveal, false);
  assert.equal(targets.some(target => target.kind === 'file'), false);
  await area.restore('session');
  assert.equal(targets.at(-1).kind, 'browser');
  assert.equal(targets.at(-1).browserId, 'new-page');
  await area.observe(result('background_browser_close', { browserId: 'new-page' }, { callId: 'close-new' }));
  assert.equal(targets.at(-1).kind, 'file');
  assert.equal(targets.at(-1).descriptor.absolutePath, await fs.realpath(html));
}));

test('same-file live ownership survives a newer result for another file', () => fixture(async ({ area, result, targets, workspace, file }) => {
  const html = path.join(workspace, 'shared.html');
  await fs.writeFile(html, '<h1>shared page</h1>');
  for (const browserId of ['old-page', 'new-page']) await area.observe(result('background_browser_open', { browserId, path: html }, { callId: `open-${browserId}` }));
  await area.observe(result('create_docx', { path: file }, { callId: 'document' }));
  await area.observe(result('background_browser_close', { browserId: 'old-page' }, { callId: 'close-old' }));
  assert.equal(targets.at(-1).kind, 'browser-closed');
  assert.equal(targets.some(target => target.kind === 'file' && target.descriptor.kind === 'html'), false);
  await area.restore('session');
  assert.equal(targets.at(-1).descriptor.absolutePath, await fs.realpath(file));
  await area.observe(result('background_browser_close', { browserId: 'new-page' }, { callId: 'close-new' }));
  assert.equal(targets.at(-1).descriptor.absolutePath, await fs.realpath(html));
  assert.equal(targets.at(-1).reveal, false);
  await area.restore('session');
  assert.equal(targets.at(-1).descriptor.absolutePath, await fs.realpath(file));
}));

test('closing a different local file still presents that file without replacing the latest live page', () => fixture(async ({ area, result, targets, workspace }) => {
  const olderHtml = path.join(workspace, 'older.html');
  const newerHtml = path.join(workspace, 'newer.html');
  await fs.writeFile(olderHtml, '<h1>older page</h1>');
  await fs.writeFile(newerHtml, '<h1>newer page</h1>');
  await area.observe(result('background_browser_open', { browserId: 'old-page', path: olderHtml }, { callId: 'open-old' }));
  await area.observe(result('background_browser_open', { browserId: 'new-page', path: newerHtml }, { callId: 'open-new' }));
  await area.observe(result('background_browser_close', { browserId: 'old-page' }, { callId: 'close-old' }));
  assert.equal(targets.at(-1).kind, 'file');
  assert.equal(targets.at(-1).descriptor.absolutePath, await fs.realpath(olderHtml));
  assert.equal(targets.at(-1).reveal, false);
  await area.restore('session');
  assert.equal(targets.at(-1).kind, 'browser');
  assert.equal(targets.at(-1).browserId, 'new-page');
}));

test('closing an older remote page preserves the newer local live page', () => fixture(async ({ area, result, targets, workspace, tokens }) => {
  const html = path.join(workspace, 'newer.html');
  await fs.writeFile(html, '<h1>newer page</h1>');
  await area.observe(result('background_browser_open', { browserId: 'old-page', url: 'https://example.com/' }, { callId: 'open-old' }));
  await area.observe(result('background_browser_open', { browserId: 'new-page', path: html }, { callId: 'open-new' }));
  await area.observe(result('background_browser_close', { browserId: 'old-page' }, { callId: 'close-old' }));
  assert.equal(targets.at(-1).kind, 'browser-closed');
  assert.equal(targets.at(-1).browserId, 'old-page');
  assert.equal(tokens.size, 0);
  await area.restore('session');
  assert.equal(targets.at(-1).kind, 'browser');
  assert.equal(targets.at(-1).browserId, 'new-page');
}));

test('a delayed same-file closure cannot downgrade a live page published while it waits', () => fixture(async ({ area, result, targets, workspace, tokens }) => {
  const html = path.join(workspace, 'shared.html');
  await fs.writeFile(html, '<h1>shared page</h1>');
  await area.observe(result('background_browser_open', { browserId: 'old-page', path: html }, { callId: 'open-old' }));
  const entered = deferred();
  const released = deferred();
  const original = area.files.describeArtifact;
  let closingToken;
  area.files.describeArtifact = async candidate => {
    const descriptor = await original(candidate);
    closingToken = descriptor.token;
    entered.resolve();
    await released.promise;
    return descriptor;
  };
  const closing = area.observe(result('background_browser_close', { browserId: 'old-page' }, { callId: 'close-old' }));
  await entered.promise;
  await area.observe(result('background_browser_open', { browserId: 'new-page', path: html }, { callId: 'open-new' }));
  released.resolve();
  await closing;
  assert.equal(targets.at(-1).kind, 'browser-closed');
  assert.equal(targets.at(-1).browserId, 'old-page');
  assert.equal(targets.some(target => target.kind === 'file'), false);
  assert.equal(tokens.has(closingToken), false);
  await area.restore('session');
  assert.equal(targets.at(-1).kind, 'browser');
  assert.equal(targets.at(-1).browserId, 'new-page');
}));

test('a pending same-file browser can publish after the older page finishes closing', () => fixture(async ({ area, result, targets, workspace, browser }) => {
  const html = path.join(workspace, 'shared.html');
  await fs.writeFile(html, '<h1>shared page</h1>');
  await area.observe(result('background_browser_open', { browserId: 'old-page', path: html }, { callId: 'open-old' }));
  const entered = deferred();
  const released = deferred();
  browser.getPresentationInfo = async () => { entered.resolve(); return released.promise; };
  const opening = area.observe(result('background_browser_open', { browserId: 'new-page', path: html }, { callId: 'open-new' }));
  await entered.promise;
  await area.observe(result('background_browser_close', { browserId: 'old-page' }, { callId: 'close-old' }));
  assert.equal(targets.at(-1).kind, 'file');
  released.resolve({ url: 'https://example.com/new' });
  await opening;
  assert.equal(targets.at(-1).kind, 'browser');
  assert.equal(targets.at(-1).browserId, 'new-page');
  await area.restore('session');
  assert.equal(targets.at(-1).kind, 'browser');
  assert.equal(targets.at(-1).browserId, 'new-page');
}));

test('live ownership of the same file is isolated between sessions', () => fixture(async ({ area, result, targets, workspace }) => {
  const html = path.join(workspace, 'shared.html');
  await fs.writeFile(html, '<h1>shared page</h1>');
  await area.observe(result('background_browser_open', { browserId: 'old-page', path: html }, { callId: 'open-old' }));
  await area.observe(result('background_browser_open', { browserId: 'other-page', path: html }, { callId: 'open-other', sessionId: 'other-session' }));
  await area.observe(result('background_browser_close', { browserId: 'old-page' }, { callId: 'close-old' }));
  assert.equal(targets.at(-1).kind, 'file');
  assert.equal(targets.at(-1).sessionId, 'session');
  await area.restore('other-session');
  assert.equal(targets.at(-1).kind, 'browser');
  assert.equal(targets.at(-1).browserId, 'other-page');
}));
