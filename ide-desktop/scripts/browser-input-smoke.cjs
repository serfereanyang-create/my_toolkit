'use strict';
require('./lib/probe-guard.cjs');

const assert = require('node:assert/strict');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const http = require('node:http');
const path = require('node:path');
const { app, BrowserWindow } = require('electron');
const { createBackgroundBrowserService } = require('../electron/background-browser.cjs');

const root = path.resolve(__dirname, '..');
const output = path.join(root, 'out', 'browser-input-review');
const profile = path.join(output, 'profile');
const fixturePath = path.join(root, 'tests', 'fixtures', 'browser-input.html');
const report = { startedAt: new Date().toISOString(), cases: [], failures: [], runtime: process.versions };
const service = createBackgroundBrowserService();
const sockets = new Set();
let server;
let browserId;

app.disableHardwareAcceleration();
app.on('window-all-closed', () => {});

function record(name, details = {}) {
  report.cases.push({ name, ok: true, ...details });
  console.log(`PASS ${name}`);
}

async function check(name, action) {
  try { await action(); record(name); }
  catch (error) { report.failures.push({ name, error: error.stack || String(error) }); console.error(`FAIL ${name}: ${error.stack || error}`); }
}

async function waitFor(name, predicate, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise(resolve => setTimeout(resolve, 40));
  }
  throw new Error(`Timed out waiting for ${name}`);
}

function stateFrom(text) {
  const match = /STATE:(\{.*\})/.exec(text);
  assert.ok(match, `state missing from inspect output: ${text.slice(0, 600)}`);
  return JSON.parse(match[1]);
}

async function main() {
  await fsp.mkdir(profile, { recursive: true });
  app.setPath('userData', profile);
  const html = await fsp.readFile(fixturePath);
  server = http.createServer((request, response) => {
    sockets.add(request.socket);
    request.socket.once('close', () => sockets.delete(request.socket));
    const url = new URL(request.url, 'http://127.0.0.1');
    if (url.pathname === '/input') {
      response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      response.end(html);
    } else if (url.pathname === '/next') {
      response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      response.end('<!doctype html><html><body><h1 id="next-page">NEXT_INPUT_PAGE</h1></body></html>');
    } else {
      response.writeHead(404); response.end('not found');
    }
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  const call = (operation, input = {}) => service.execute({
    sessionId: 'browser-input-smoke', workspaceRoot: output,
    tool: `background_browser_${operation}`, input: { ...(operation === 'open' ? {} : { browserId }), ...input },
  });
  const opened = await call('open', { url: baseUrl + '/input' });
  assert.equal(opened.ok, true, opened.output);
  browserId = opened.data.browserId;
  const page = service._page('browser-input-smoke', browserId);

  await check('hidden input page never shows or focuses a window', async () => {
    assert.equal(page.win.isVisible(), false);
    assert.equal(page.win.isFocused(), false);
  });
  await check('selector click produces trusted Canvas pointer input', async () => {
    const result = await call('click', { selector: '#surface' });
    assert.equal(result.ok, true, result.output);
    const inspected = await call('inspect');
    assert.equal(stateFrom(inspected.data.text).pointers, 1);
  });
  await check('double click and right click use real page mouse events', async () => {
    assert.equal((await call('click', { selector: '#surface', double: true })).ok, true);
    assert.equal((await call('click', { selector: '#surface', button: 'right' })).ok, true);
    const state = stateFrom((await call('inspect')).data.text);
    assert.equal(state.doubleClicks, 1);
    assert.equal(state.rightClicks, 1);
    assert.equal(state.pointers, 4);
  });
  await check('Tab moves focus and Control+A plus Unicode inserts trusted text', async () => {
    assert.equal((await call('key', { selector: '#first', key: 'Tab' })).ok, true);
    assert.equal(stateFrom((await call('inspect')).data.text).active, 'second');
    assert.equal((await call('key', { selector: '#second', key: 'Control+A' })).ok, true);
    assert.equal((await call('key', { key: '🚲' })).ok, true);
    const state = stateFrom((await call('inspect')).data.text);
    assert.equal(state.second, '🚲');
    assert.ok(state.trustedInputs > 0);
  });
  await check('Enter performs the default trusted form submit', async () => {
    assert.equal((await call('key', { selector: '#second', key: 'Enter' })).ok, true);
    const state = stateFrom((await call('inspect')).data.text);
    assert.equal(state.submitted, 1);
  });
  await check('fill uses trusted Chromium text input and preserves select support', async () => {
    const before = stateFrom((await call('inspect')).data.text).trustedInputs;
    assert.equal((await call('fill', { selector: '#first', value: '真实填写' })).ok, true);
    assert.equal((await call('fill', { selector: '#choice', value: 'two' })).ok, true);
    const state = stateFrom((await call('inspect')).data.text);
    assert.equal(state.first, '真实填写');
    assert.equal(state.choice, 'two');
    assert.ok(state.trustedInputs > before);
  });
  await check('covered and disabled targets are rejected before dispatch', async () => {
    const covered = await call('click', { selector: '#covered' });
    const disabled = await call('click', { selector: '#disabled' });
    assert.equal(covered.ok, false); assert.match(covered.output, /遮挡|覆盖/);
    assert.equal(disabled.ok, false); assert.match(disabled.output, /可点击|找到/);
    const state = stateFrom((await call('inspect')).data.text);
    assert.equal(state.pointers, 4);
  });
  await check('hostile selector remains data and cannot execute code', async () => {
    const result = await call('click', { selector: '"); window.injected = true; //' });
    assert.equal(result.ok, false);
    assert.equal(await page.win.webContents.executeJavaScript('window.injected'), false);
  });
  await check('click navigation waits for and reports the new hidden page', async () => {
    const result = await call('click', { selector: '#next' });
    assert.equal(result.ok, true, result.output);
    await waitFor('next page inspection', async () => {
      const inspected = await call('inspect');
      return inspected.ok && /NEXT_INPUT_PAGE/.test(inspected.data.text);
    });
    assert.match(service.status()[0].url, /\/next$/);
  });
}

async function finish() {
  try { await service.disposeAll(); } catch (error) { report.failures.push({ name: 'cleanup service', error: error.stack || String(error) }); }
  if (server) await new Promise(resolve => { server.close(resolve); for (const socket of sockets) socket.destroy(); });
  report.finishedAt = new Date().toISOString();
  report.summary = { total: report.cases.length, passed: report.cases.filter(item => item.ok).length, failures: report.failures.length };
  await fsp.mkdir(output, { recursive: true });
  await fsp.writeFile(path.join(output, 'results.json'), JSON.stringify(report, null, 2));
  assert.equal(BrowserWindow.getAllWindows().length, 0);
  app.exit(report.failures.length ? 1 : 0);
}

main().catch(error => { report.failures.push({ name: 'main', error: error.stack || String(error) }); console.error(error.stack || error); }).finally(() => { void finish(); });
