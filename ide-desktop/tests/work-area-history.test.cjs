'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { createWorkAreaService } = require('../electron/work-area.cjs');

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((success, failure) => { resolve = success; reject = failure; });
  return { promise, resolve, reject };
}

async function fixture(action) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'work-area-history-'));
  const workspace = path.join(root, 'project');
  const file = path.join(root, 'outside.docx');
  const html = path.join(workspace, 'index.html');
  await fs.mkdir(workspace);
  await fs.writeFile(file, 'document bytes');
  await fs.writeFile(html, '<h1>saved HTML</h1>');
  const tokens = new Map();
  const events = [];
  const areas = [];
  let currentRoot = workspace;
  let loads = 0;
  let browserReads = 0;
  const browser = { getPresentationInfo: () => { browserReads += 1; throw new Error('historical browsers must never be opened'); } };
  let read = async () => ({ id: 'session', workspaceRoot: workspace, toolCalls: [{ tool: 'create_docx', input: { path: file }, ok: true, data: { path: file } }] });
  const create = () => {
    const area = createWorkAreaService({
      workspaceRoot: () => currentRoot,
      loadSession: async sessionId => { loads += 1; return read(sessionId); },
      previewService: { registerToken: (token, entry) => tokens.set(token, entry), revokeToken: token => tokens.delete(token), getTokenEntry: token => tokens.get(token) },
      backgroundBrowser: browser,
      onPresentation: event => events.push(event), showOpenDialog: async () => ({ canceled: true }), openPath: async () => '', openExternal: async () => {},
    });
    areas.push(area);
    return area;
  };
  try {
    await action({ root, workspace, file, html, tokens, events, create, browser, loads: () => loads, browserReads: () => browserReads, setRead: value => { read = value; }, setRoot: value => { currentRoot = value; } });
  } finally {
    for (const area of areas) area.dispose();
    await fs.rm(root, { recursive: true, force: true });
  }
}

test('a new service rebuilds the successful external Word result with fresh file authorization', () => fixture(async ({ create, workspace, file, events, tokens }) => {
  const first = create();
  await first.observe({ type: 'tool_result', tool: 'create_docx', callId: 'write', ok: true, data: { path: file }, sessionId: 'session', workspaceRoot: workspace });
  const originalToken = events.at(-1).descriptor.token;
  first.dispose();
  tokens.clear();
  const second = create();
  assert.deepEqual(await second.restore('session'), { ok: true, restored: true });
  const result = events.at(-1);
  assert.equal(result.kind, 'file');
  assert.equal(result.reveal, true);
  assert.equal(result.descriptor.absolutePath, await fs.realpath(file));
  assert.notEqual(result.descriptor.token, originalToken);
  assert.equal(tokens.has(originalToken), false);
  assert.equal(tokens.get(result.descriptor.token).workspaceRoot, workspace);
}));

test('historical local browser results reopen the real HTML file without reviving a browser', () => fixture(async ({ create, workspace, html, events, setRead, browserReads }) => {
  setRead(async () => ({ id: 'session', workspaceRoot: workspace, toolCalls: [{ tool: 'background_browser_open', input: { path: 'index.html' }, ok: true, data: { browserId: 'old-local-page', path: html, url: 'file://' + html.replace(/\\/g, '/') } }] }));
  assert.equal((await create().restore('session')).restored, true);
  assert.equal(events.at(-1).kind, 'file');
  assert.equal(events.at(-1).descriptor.kind, 'html');
  assert.equal(events.at(-1).descriptor.absolutePath, await fs.realpath(html));
  assert.equal(browserReads(), 0);
}));

test('historical remote pages become ended results without exposing a URL or starting a connection', () => fixture(async ({ create, workspace, events, setRead, browserReads, tokens }) => {
  setRead(async () => ({ id: 'session', workspaceRoot: workspace, toolCalls: [{ tool: 'background_browser_open', input: { url: 'https://example.com/?private=history' }, ok: true, data: { browserId: 'old-remote-page', url: 'https://example.com/?private=history' } }] }));
  const area = create();
  assert.equal((await area.restore('session')).restored, true);
  assert.equal(events.at(-1).kind, 'browser');
  assert.equal(events.at(-1).closed, true);
  assert.equal(events.at(-1).browserId, 'old-remote-page');
  assert.equal(events.at(-1).url, undefined);
  assert.equal(tokens.size, 0);
  assert.equal(browserReads(), 0);
  await area.restore('session');
  assert.equal(browserReads(), 0);
}));

test('concurrent restoration reads one session and grants one fresh descriptor', () => fixture(async ({ create, workspace, file, events, loads, setRead }) => {
  const gate = deferred();
  setRead(() => gate.promise);
  const area = create();
  const first = area.restore('session');
  const second = area.restore('session');
  assert.equal(first, second);
  gate.resolve({ id: 'session', workspaceRoot: workspace, toolCalls: [{ tool: 'create_docx', ok: true, data: { path: file } }] });
  assert.equal((await first).restored, true);
  assert.equal((await second).restored, true);
  assert.equal(loads(), 1);
  assert.equal(events.length, 1);
}));

test('a live result arriving during history loading wins over the old saved result', () => fixture(async ({ create, workspace, file, html, events, setRead }) => {
  const gate = deferred();
  setRead(() => gate.promise);
  const area = create();
  const pending = area.restore('session');
  await area.observe({ type: 'tool_result', tool: 'write_file', callId: 'new', ok: true, data: { path: html }, sessionId: 'session', workspaceRoot: workspace });
  gate.resolve({ id: 'session', workspaceRoot: workspace, toolCalls: [{ tool: 'create_docx', ok: true, data: { path: file } }] });
  assert.equal((await pending).restored, true);
  assert.ok(events.every(event => event.descriptor.absolutePath === html));
}));

test('a workspace change discards delayed history and never grants the old file', () => fixture(async ({ create, root, workspace, file, events, tokens, setRead, setRoot }) => {
  const gate = deferred();
  setRead(() => gate.promise);
  const area = create();
  const pending = area.restore('session');
  setRoot(root);
  area.activateWorkspace();
  gate.resolve({ id: 'session', workspaceRoot: workspace, toolCalls: [{ tool: 'create_docx', ok: true, data: { path: file } }] });
  assert.deepEqual(await pending, { ok: true, restored: false });
  assert.equal(events.length, 0);
  assert.equal(tokens.size, 0);
}));

test('missing historical files return an actionable failure and can be restored after repair', () => fixture(async ({ create, file, events, tokens }) => {
  await fs.unlink(file);
  const area = create();
  const failed = await area.restore('session');
  assert.equal(failed.ok, false);
  assert.match(failed.error, /ENOENT/);
  assert.equal(events.length, 0);
  assert.equal(tokens.size, 0);
  await fs.writeFile(file, 'repaired bytes');
  assert.equal((await area.restore('session')).restored, true);
}));

test('a new unsaved session has no result and does not report a recovery error', () => fixture(async ({ create, events, setRead }) => {
  setRead(async () => { throw Object.assign(new Error('not saved yet'), { code: 'ENOENT' }); });
  assert.deepEqual(await create().restore('new-session'), { ok: true, restored: false });
  assert.equal(events.length, 0);
}));

test('a pending live result wins over a history snapshot before its descriptor resolves', () => fixture(async ({ create, workspace, file, html, events, setRead }) => {
  const history = deferred();
  const describe = deferred();
  const entered = deferred();
  setRead(() => history.promise);
  const area = create();
  const original = area.files.describeArtifact;
  area.files.describeArtifact = async candidate => {
    if (candidate === html) { entered.resolve(); await describe.promise; }
    return original(candidate);
  };
  const restoring = area.restore('session');
  const live = area.observe({ type: 'tool_result', tool: 'write_file', callId: 'new-pending', ok: true, data: { path: html }, sessionId: 'session', workspaceRoot: workspace });
  try {
    await entered.promise;
    history.resolve({ id: 'session', workspaceRoot: workspace, toolCalls: [{ tool: 'create_docx', ok: true, data: { path: file } }] });
    await new Promise(setImmediate);
    assert.equal(events.some(event => event.descriptor?.absolutePath === file), false, 'Old history must wait for the new pending result');
    describe.resolve();
    await Promise.all([restoring, live]);
    await area.restore('session');
    assert.ok(events.every(event => event.descriptor.absolutePath === html));
  } finally {
    describe.resolve();
    await Promise.allSettled([restoring, live]);
  }
}));

test('a late historical HTML descriptor cannot replace the new live browser for that file', () => fixture(async ({ create, workspace, html, events, setRead, browser }) => {
  const describe = deferred();
  const entered = deferred();
  setRead(async () => ({ id: 'session', workspaceRoot: workspace, toolCalls: [{ tool: 'write_file', ok: true, data: { path: html } }] }));
  browser.getPresentationInfo = () => ({ url: 'file://' + html.replace(/\\/g, '/') });
  const area = create();
  const original = area.files.describeArtifact;
  area.files.describeArtifact = async candidate => { entered.resolve(); await describe.promise; return original(candidate); };
  const restoring = area.restore('session');
  try {
    await entered.promise;
    await area.observe({ type: 'tool_result', tool: 'background_browser_open', callId: 'new-browser', ok: true, data: { path: html, browserId: 'new-live' }, sessionId: 'session', workspaceRoot: workspace });
    describe.resolve();
    assert.deepEqual(await restoring, { ok: true, restored: true });
    assert.ok(events.length >= 1);
    assert.ok(events.every(event => event.kind === 'browser' && event.browserId === 'new-live'));
  } finally {
    describe.resolve();
    await restoring;
  }
}));

test('a late failed historical descriptor yields to the new successful result', () => fixture(async ({ create, workspace, file, html, events }) => {
  const describe = deferred();
  const entered = deferred();
  const area = create();
  const original = area.files.describeArtifact;
  area.files.describeArtifact = candidate => {
    if (candidate === file) { entered.resolve(); return describe.promise; }
    return original(candidate);
  };
  const restoring = area.restore('session');
  await entered.promise;
  await area.observe({ type: 'tool_result', tool: 'write_file', callId: 'new-success', ok: true, data: { path: html }, sessionId: 'session', workspaceRoot: workspace });
  describe.reject(Object.assign(new Error('ENOENT: old result disappeared'), { code: 'ENOENT' }));
  assert.deepEqual(await restoring, { ok: true, restored: true });
  assert.ok(events.every(event => event.descriptor.absolutePath === html));
}));

test('a late failed history read yields to a result published while loading', () => fixture(async ({ create, workspace, html, events, setRead }) => {
  const loading = deferred();
  const entered = deferred();
  setRead(() => { entered.resolve(); return loading.promise; });
  const area = create();
  const restoring = area.restore('session');
  await entered.promise;
  await area.observe({ type: 'tool_result', tool: 'write_file', callId: 'new-success', ok: true, data: { path: html }, sessionId: 'session', workspaceRoot: workspace });
  loading.reject(Object.assign(new Error('EACCES: old history read failed'), { code: 'EACCES' }));
  assert.deepEqual(await restoring, { ok: true, restored: true });
  assert.ok(events.every(event => event.descriptor.absolutePath === html));
}));

test('session identity and workspace mismatches cannot reauthorize another conversation result', () => fixture(async ({ create, file, events, tokens, setRead, workspace }) => {
  for (const record of [
    { id: 'another-session', workspaceRoot: workspace },
    { id: 'session', workspaceRoot: path.dirname(workspace) },
  ]) {
    setRead(async () => ({ ...record, toolCalls: [{ tool: 'create_docx', ok: true, data: { path: file } }] }));
    assert.deepEqual(await create().restore('session'), { ok: true, restored: false });
  }
  assert.equal(events.length, 0);
  assert.equal(tokens.size, 0);
}));
