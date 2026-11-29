'use strict';

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const { performance } = require('node:perf_hooks');
const { app, BrowserWindow } = require('electron');

const outputRoot = path.resolve(__dirname, '..', 'out', 'browser-concurrency-review');
const runRoot = path.join(outputRoot, `${new Date().toISOString().replace(/[:.]/g, '-')}-${process.pid}`);
const workspaceRoot = path.join(runRoot, 'workspace');
const profileRoot = path.join(runRoot, 'profile');
fs.mkdirSync(workspaceRoot, { recursive: true });
fs.mkdirSync(profileRoot, { recursive: true });
app.on('window-all-closed', () => {});

const started = performance.now();
const report = {
  startedAt: new Date().toISOString(), runRoot, workspaceRoot, profileRoot,
  runtime: { electron: process.versions.electron, node: process.versions.node, platform: process.platform },
  cases: [], operations: [], events: [], screenshots: [], downloads: [], failures: [],
};
const services = new Set();
const pending = new Set();
const gates = new Map();
const singleUseDownloads = new Map();
const sockets = new Set();
const downloadBytes = Buffer.concat([
  Buffer.from('browser-concurrency-smoke\r\n真实下载字节\r\n', 'utf8'),
  Buffer.from(Array.from({ length: 1024 }, (_, index) => index % 256)),
]);
const colors = { before: [181, 33, 51], after: [29, 74, 193], applied: [24, 154, 79] };
let server;
let baseUrl;
let sharp;
let createBackgroundBrowserService;
let operationSequence = 0;
let completionSequence = 0;
let finishing;
let stopping = false;

function log(kind, details = {}) {
  const event = { atMs: Math.round(performance.now() - started), kind, ...details };
  report.events.push(event);
  fs.appendFileSync(path.join(runRoot, 'smoke.log'), `${JSON.stringify(event)}\n`);
}

function errorText(error) {
  return error?.stack || String(error);
}

function fail(error, source) {
  const message = errorText(error);
  report.failures.push({ source, error: message });
  log('failure', { source, error: message });
  console.error(`${source}: ${message}`);
}

process.on('uncaughtException', error => { fail(error, 'uncaughtException'); void finish(); });
process.on('unhandledRejection', error => { fail(error, 'unhandledRejection'); void finish(); });
for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, () => { fail(new Error(signal), 'signal'); void finish(); });
}

app.on('browser-window-created', (_event, window) => {
  const windowId = window.id;
  log('window-created', { windowId });
  const unexpected = event => {
    fail(new Error(`Hidden window ${windowId} emitted ${event}`), 'window-visibility');
    if (!window.isDestroyed()) window.hide();
  };
  window.on('show', () => unexpected('show'));
  window.on('focus', () => unexpected('focus'));
  window.on('closed', () => log('window-closed', { windowId }));
  window.webContents.on('render-process-gone', (_contentsEvent, details) => {
    fail(new Error(JSON.stringify(details)), 'render-process-gone');
  });
  window.webContents.on('did-finish-load', () => {
    log('page-loaded', { windowId, url: window.webContents.getURL() });
  });
  if (window.isVisible() || window.isFocused()) unexpected('visible-at-creation');
});

function assertHidden() {
  for (const window of BrowserWindow.getAllWindows()) {
    assert.equal(window.isVisible(), false, `Window ${window.id} became visible`);
    assert.equal(window.isFocused(), false, `Window ${window.id} took focus`);
  }
  assert.equal(BrowserWindow.getFocusedWindow(), null, 'Smoke owns a focused window');
}

function delay(milliseconds) {
  return new Promise(resolve => setTimeout(resolve, milliseconds));
}

async function bounded(promise, label, timeoutMs = 10_000) {
  let timer;
  try {
    return await Promise.race([
      promise,
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error(`${label} timed out after ${timeoutMs} ms`)), timeoutMs);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

async function eventually(predicate, label) {
  const deadline = performance.now() + 3000;
  while (!predicate()) {
    assert.ok(performance.now() < deadline, `${label} timed out after 3000 ms`);
    await delay(20);
  }
}

function newGate(label) {
  const id = `${gates.size + 1}-${label}`;
  let entered;
  let release;
  const gate = {
    id, released: false,
    entered: new Promise(resolve => { entered = resolve; }),
    ready: new Promise(resolve => { release = resolve; }),
    markEntered() { log('gate-entered', { gate: id }); entered(); },
    release() {
      if (gate.released) return;
      gate.released = true;
      log('gate-released', { gate: id });
      release();
    },
  };
  gates.set(id, gate);
  return gate;
}

function pageUrl(label, color = 'before', gate, downloadGate) {
  const url = new URL('/page', baseUrl);
  url.searchParams.set('label', label);
  url.searchParams.set('color', color);
  if (gate) url.searchParams.set('gate', gate.id);
  if (downloadGate) url.searchParams.set('downloadGate', downloadGate.id);
  return url.href;
}

function html(label, color, downloadGate) {
  const safeLabel = label.replace(/[&<>"']/g, character => `&#${character.charCodeAt(0)};`);
  return `<!doctype html><html><head><meta charset="utf-8"><title>${safeLabel}</title>
    <link rel="icon" href="data:,"><style>
    body { margin: 20px; font: 18px sans-serif; background: white; }
    input, button, a, output { display: block; margin: 10px; }
    #swatch { position: fixed; inset: 45vh 0 0; background: rgb(${colors[color] || colors.before}); }
    </style></head><body><h1>PAGE:${safeLabel}</h1>
    <label>Value<input id="entry" aria-label="Smoke entry"></label>
    <output id="echo">INPUT:EMPTY</output><button id="apply">Apply value</button>
    <output id="result">APPLIED:EMPTY</output>
    <a id="next-link" href="/page?label=LINK-TARGET&color=after">Next page</a>
    <a id="download-link" href="/download${downloadGate ? `?bodyGate=${encodeURIComponent(downloadGate)}` : ''}">Download exact binary bytes</a>
    <div id="swatch"></div><script>
    const entry = document.getElementById('entry');
    entry.addEventListener('input', () => { document.getElementById('echo').textContent = 'INPUT:' + entry.value; });
    document.getElementById('apply').addEventListener('click', () => {
      document.getElementById('result').textContent = 'APPLIED:' + entry.value;
      document.getElementById('swatch').style.background = 'rgb(${colors.applied})';
    });
    </script></body></html>`;
}

async function serve(request, response) {
  const url = new URL(request.url, baseUrl);
  log('http-request', { method: request.method, path: url.pathname, query: url.search });
  request.resume();
  const gateId = url.searchParams.get('gate');
  if (gateId) {
    const gate = gates.get(gateId);
    assert.ok(gate, `Unknown gate ${gateId}`);
    gate.markEntered();
    await gate.ready;
  }
  if (response.destroyed) return;
  response.setHeader('Cache-Control', 'no-store');
  if (url.pathname === '/download') {
    const token = url.searchParams.get('token');
    if (token) {
      const singleUse = singleUseDownloads.get(token);
      assert.ok(singleUse, `Unknown single-use download token ${token}`);
      assert.equal(url.searchParams.get('bodyGate'), singleUse.gateId, 'Single-use token reached the wrong body gate');
      singleUse.requests += 1;
      log('single-use-download-request', { gate: singleUse.gateId, requests: singleUse.requests });
      if (singleUse.requests > 1) {
        singleUse.rejected += 1;
        response.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' });
        response.end('Single-use download token has already been consumed');
        log('single-use-download-rejected', { gate: singleUse.gateId, requests: singleUse.requests, rejected: singleUse.rejected, status: 403 });
        return;
      }
    }
    response.writeHead(200, {
      'Content-Type': 'application/octet-stream',
      'Content-Disposition': 'attachment; filename="concurrency.bin"',
      'Content-Length': downloadBytes.length,
    });
    const bodyGateId = url.searchParams.get('bodyGate');
    if (bodyGateId) {
      const bodyGate = gates.get(bodyGateId);
      assert.ok(bodyGate, `Unknown download body gate ${bodyGateId}`);
      bodyGate.responseClosed = false;
      bodyGate.responseFinished = false;
      response.once('close', () => {
        bodyGate.responseClosed = true;
        log('download-response-closed', { gate: bodyGateId, finished: bodyGate.responseFinished });
      });
      response.once('finish', () => { bodyGate.responseFinished = true; });
      response.write(downloadBytes.subarray(0, -1));
      bodyGate.markEntered();
      await bodyGate.ready;
      if (response.destroyed) return;
      response.end(downloadBytes.subarray(-1));
    } else {
      response.end(downloadBytes);
    }
  } else if (url.pathname === '/page') {
    response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    response.end(html(url.searchParams.get('label') || 'UNNAMED', url.searchParams.get('color'), url.searchParams.get('downloadGate')));
  } else {
    response.writeHead(404);
    response.end('not found');
  }
}

function issue(context, operation, input = {}, signal) {
  assert.equal(stopping, false, 'Smoke is stopping');
  assert.equal(context.active, true, `Case already ended: ${context.name}`);
  const trace = {
    id: ++operationSequence, case: context.name, operation, input,
    issuedAtMs: Math.round(performance.now() - started), settled: false,
  };
  report.operations.push(trace);
  log('execute-start', { id: trace.id, case: context.name, operation, input });
  const promise = (async () => {
    try {
      const result = await context.service.execute({
        sessionId: context.sessionId, workspaceRoot, tool: `background_browser_${operation}`, input, signal,
      });
      trace.result = {
        ok: result.ok, output: result.output,
        data: result.data && { ...result.data, computerImage: result.data.computerImage && {
          mediaType: result.data.computerImage.mediaType, path: result.data.computerImage.path,
        } },
      };
      return result;
    } catch (error) {
      trace.error = errorText(error);
      throw error;
    } finally {
      trace.settled = true;
      trace.completionOrder = ++completionSequence;
      trace.settledAtMs = Math.round(performance.now() - started);
      trace.aborted = Boolean(signal?.aborted);
      log('execute-end', { id: trace.id, completionOrder: trace.completionOrder, ok: trace.result?.ok, error: trace.error });
    }
  })();
  pending.add(promise);
  promise.then(() => pending.delete(promise), () => pending.delete(promise));
  promise.trace = trace;
  return promise;
}

function ok(result, label) {
  assert.equal(result?.ok, true, `${label}: ${result?.output}`);
  return result;
}

async function openPage(context, label, color = 'before', downloadGate) {
  const result = ok(await bounded(issue(context, 'open', { url: pageUrl(label, color, undefined, downloadGate) }), `open ${label}`), 'open');
  assert.ok(result.data?.browserId, 'Open did not return browserId');
  assert.equal(result.data.hidden, true);
  assertHidden();
  return result.data.browserId;
}

async function assertStillQueued(promises) {
  await delay(200);
  assertHidden();
  for (const promise of promises) {
    assert.equal(promise.trace.settled, false, `${promise.trace.operation} overtook held navigation`);
  }
}

function assertOrder(promises) {
  for (let index = 1; index < promises.length; index += 1) {
    assert.ok(promises[index - 1].trace.completionOrder < promises[index].trace.completionOrder,
      `${promises[index].trace.operation} completed out of issue order`);
  }
}

async function checkScreenshot(result, expectedColor, label) {
  ok(result, label);
  const image = result.data?.computerImage;
  assert.equal(image?.mediaType, 'image/png');
  assert.equal(result.data.hidden, true);
  const png = Buffer.from(image.data, 'base64');
  const filename = artifactPath(image.path, '.aicode/screenshots/');
  assert.deepEqual(await fs.promises.readFile(filename), png, 'Screenshot result differs from saved PNG');
  const { data, info } = await sharp(png).toColourspace('srgb').removeAlpha().raw().toBuffer({ resolveWithObject: true });
  assert.equal(info.channels, 3);
  assert.ok(info.width >= 320 && info.height >= 240, `Unexpected screenshot size ${info.width}x${info.height}`);
  const samples = [];
  for (const [fractionX, fractionY] of [[0.1, 0.75], [0.8, 0.85]]) {
    const left = Math.floor(info.width * fractionX);
    const top = Math.floor(info.height * fractionY);
    let matched = 0;
    let firstPixel;
    for (let row = top; row < top + 12; row += 1) {
      for (let column = left; column < left + 12; column += 1) {
        const offset = (row * info.width + column) * info.channels;
        const pixel = [...data.subarray(offset, offset + 3)];
        firstPixel ??= pixel;
        if (pixel.every((channel, channelIndex) => Math.abs(channel - expectedColor[channelIndex]) <= 5)) matched += 1;
      }
    }
    samples.push({ left, top, matched, total: 144, firstPixel });
  }
  const evidence = { label, filename, width: info.width, height: info.height, expectedColor, samples };
  report.screenshots.push(evidence);
  assert.ok(samples.every(sample => sample.matched === sample.total), `Wrong page pixels: ${JSON.stringify(evidence)}`);
  assertHidden();
}

function artifactPath(relative, prefix) {
  assert.equal(typeof relative, 'string');
  assert.ok(relative.replace(/\\/g, '/').startsWith(prefix), `Unexpected artifact path ${relative}`);
  const filename = path.resolve(workspaceRoot, relative);
  const contained = path.relative(workspaceRoot, filename);
  assert.ok(contained && !contained.startsWith('..') && !path.isAbsolute(contained), `Artifact escaped workspace: ${relative}`);
  return filename;
}

async function checkDownload(result, label) {
  ok(result, label);
  const filename = artifactPath(result.data?.path, 'downloads/');
  const actual = await fs.promises.readFile(filename);
  const evidence = { label, filename, bytes: actual.length, sha256: crypto.createHash('sha256').update(actual).digest('hex') };
  report.downloads.push(evidence);
  assert.deepEqual(actual, downloadBytes, `Downloaded bytes differ: ${JSON.stringify(evidence)}`);
  assert.equal(result.data.bytes, downloadBytes.length, 'Reported download size differs from actual bytes');
}

async function startHeldArmedDownload(context, label) {
  const gate = newGate(label);
  const browserId = await openPage(context, label, 'before', gate);
  const window = BrowserWindow.getAllWindows().find(candidate => candidate.webContents.getURL() === pageUrl(label, 'before', undefined, gate));
  assert.ok(window, 'Cannot identify hidden armed-download window');
  const pageSession = window.webContents.session;
  const transfer = { doneState: null };
  const downloadUrl = `${baseUrl}/download?bodyGate=${encodeURIComponent(gate.id)}`;
  let onDownload;
  const startedDownload = new Promise(resolve => {
    onDownload = (_event, item) => {
      if (item.getURL() !== downloadUrl) return;
      item.once('done', (_doneEvent, state) => {
        transfer.doneState = state;
        log('armed-transfer-done', { gate: gate.id, state });
      });
      resolve(item);
    };
    pageSession.on('will-download', onDownload);
  });
  try {
    const armed = ok(await bounded(issue(context, 'download', { browserId, name: `${label}.bin`, timeoutMs: 10_000 }), `${label} arm`), `${label} arm`);
    assert.equal(armed.data.armed, true);
    const click = issue(context, 'click', { browserId, selector: '#download-link' });
    await bounded(gate.entered, `${label} partial HTTP body`);
    const item = await bounded(startedDownload, `${label} native download start`);
    await eventually(() => transfer.doneState !== null || item.getReceivedBytes() > 0, `${label} native received bytes`);
    assert.equal(transfer.doneState, null, 'Armed download ended before its response body was released');
    const receivedBytes = item.getReceivedBytes();
    assert.ok(receivedBytes > 0 && receivedBytes < downloadBytes.length, 'Native download must receive a strict partial body');
    assert.equal(click.trace.settled, false, 'Armed click settled while its download body was held');
    assert.equal(gate.responseClosed, false, 'Partial download response closed before release');
    log('armed-transfer-started', { gate: gate.id, receivedBytes, totalBytes: downloadBytes.length });
    return { browserId, window, gate, click, item, transfer };
  } finally {
    pageSession.removeListener('will-download', onDownload);
  }
}

async function check(name, callback) {
  assert.equal(stopping, false, 'Smoke is stopping');
  const context = { name, active: true, sessionId: `concurrency-${report.cases.length + 1}`, service: createBackgroundBrowserService() };
  const entry = { name, ok: false };
  const failureCount = report.failures.length;
  report.cases.push(entry);
  services.add(context.service);
  log('case-start', { name });
  try {
    await bounded(callback(context), name, 25_000);
    assertHidden();
    assert.equal(report.failures.length, failureCount, 'Asynchronous failure occurred during case');
    entry.ok = true;
  } catch (error) {
    entry.error = errorText(error);
    fail(error, name);
  } finally {
    context.active = false;
    for (const gate of gates.values()) gate.release();
    context.service.dispose();
    try {
      await bounded(context.service.disposeAll(), `${name} cleanup`, 3000);
      await bounded(Promise.allSettled([...pending]), `${name} pending operations`, 3000);
      assert.equal(context.service.status().length, 0, 'Page registration survived cleanup');
      assert.equal(BrowserWindow.getAllWindows().length, 0, 'Hidden window survived cleanup');
    } catch (error) {
      entry.ok = false;
      fail(error, `${name} cleanup`);
      for (const window of BrowserWindow.getAllWindows()) window.destroy();
    }
    entry.ok = entry.ok && report.failures.length === failureCount;
    log('case-end', { name, ok: entry.ok });
    fs.writeFileSync(path.join(runRoot, 'results.json'), JSON.stringify(report, null, 2));
    console.log(`${entry.ok ? 'PASS' : 'FAIL'} ${name}`);
  }
}

async function main() {
  const logsRoot = path.join(runRoot, 'electron-logs');
  fs.mkdirSync(logsRoot, { recursive: true });
  app.setPath('userData', profileRoot);
  app.setPath('sessionData', profileRoot);
  app.setPath('logs', logsRoot);
  app.commandLine.appendSwitch('enable-logging', 'file');
  app.commandLine.appendSwitch('log-file', path.join(runRoot, 'chromium.log'));
  app.disableHardwareAcceleration();
  sharp = require('sharp');
  ({ createBackgroundBrowserService } = require('../electron/background-browser.cjs'));
  await app.whenReady();
  server = http.createServer((request, response) => {
    void serve(request, response).catch(error => { fail(error, 'http-server'); response.destroy(); });
  });
  server.on('connection', socket => { sockets.add(socket); socket.on('close', () => sockets.delete(socket)); });
  server.on('error', error => { fail(error, 'http-server'); void finish(); });
  await bounded(new Promise(resolve => server.listen(0, '127.0.0.1', resolve)), 'HTTP listen');
  baseUrl = `http://127.0.0.1:${server.address().port}`;
  log('started', { baseUrl, profileRoot });

  await check('same page navigate -> inspect -> fill -> click -> screenshot -> inspect', async context => {
    const browserId = await openPage(context, 'ORDER-BEFORE');
    const gate = newGate('order');
    const target = pageUrl('ORDER-AFTER', 'after', gate);
    const navigation = issue(context, 'navigate', { browserId, url: target });
    await bounded(gate.entered, 'slow navigation request');
    const inspectionBefore = issue(context, 'inspect', { browserId });
    const fill = issue(context, 'fill', { browserId, selector: '#entry', value: 'ORDER-填写-731' });
    const click = issue(context, 'click', { browserId, selector: '#apply' });
    const screenshot = issue(context, 'screenshot', { browserId });
    const inspectionAfter = issue(context, 'inspect', { browserId });
    const operations = [navigation, inspectionBefore, fill, click, screenshot, inspectionAfter];
    await assertStillQueued(operations);
    gate.release();
    const results = await bounded(Promise.all(operations), 'ordered page operations');
    results.forEach((result, index) => ok(result, operations[index].trace.operation));
    assertOrder(operations);
    assert.equal(results[1].data.url, target);
    assert.match(results[1].data.text, /PAGE:ORDER-AFTER/);
    assert.doesNotMatch(results[1].data.text, /ORDER-BEFORE|ORDER-填写-731/);
    assert.match(results[5].data.text, /INPUT:ORDER-填写-731/);
    assert.match(results[5].data.text, /APPLIED:ORDER-填写-731/);
    assert.ok(results[5].data.links.some(link => link.href === `${baseUrl}/download`));
    assert.equal(results[4].data.url, target);
    await checkScreenshot(results[4], colors.applied, 'ordered screenshot contains newly applied page');
  });

  await check('a held navigation does not block another page in the same session', async context => {
    const slowId = await openPage(context, 'INDEPENDENT-SLOW');
    const fastId = await openPage(context, 'INDEPENDENT-FAST');
    const gate = newGate('independent');
    const navigation = issue(context, 'navigate', { browserId: slowId, url: pageUrl('SLOW-FINISHED', 'after', gate) });
    await bounded(gate.entered, 'independent slow request');
    await bounded((async () => {
      ok(await issue(context, 'fill', { browserId: fastId, selector: '#entry', value: 'FAST-READY' }), 'independent fill');
      ok(await issue(context, 'click', { browserId: fastId, selector: '#apply' }), 'independent click');
      const inspection = ok(await issue(context, 'inspect', { browserId: fastId }), 'independent inspect');
      assert.match(inspection.data.text, /PAGE:INDEPENDENT-FAST/);
      assert.match(inspection.data.text, /APPLIED:FAST-READY/);
      await checkScreenshot(await issue(context, 'screenshot', { browserId: fastId }), colors.applied, 'independent screenshot');
    })(), 'second page while first page remains held', 7000);
    assert.equal(gate.released, false);
    assert.equal(navigation.trace.settled, false, 'Slow navigation ended before its server gate opened');
    gate.release();
    ok(await bounded(navigation, 'independent slow navigation'), 'slow navigation');
  });

  await check('aborting a queued item leaves active navigation and later items alive', async context => {
    const browserId = await openPage(context, 'CANCEL-BEFORE');
    const window = BrowserWindow.getAllWindows().find(candidate => candidate.webContents.getURL().includes('CANCEL-BEFORE'));
    assert.ok(window, 'Cannot identify hidden page before cancellation');
    const gate = newGate('queued-cancel');
    const navigation = issue(context, 'navigate', { browserId, url: pageUrl('CANCEL-AFTER', 'after', gate) });
    await bounded(gate.entered, 'cancel slow request');
    const controller = new AbortController();
    const cancelled = issue(context, 'fill', { browserId, selector: '#entry', value: 'MUST-NOT-BE-FILLED' }, controller.signal);
    const inspection = issue(context, 'inspect', { browserId });
    const screenshot = issue(context, 'screenshot', { browserId });
    controller.abort(new Error('cancel only the queued fill'));
    await assertStillQueued([navigation, inspection, screenshot]);
    assert.equal(window.isDestroyed(), false, 'Queued cancellation destroyed the active page');
    assert.equal(context.service.status().length, 1, 'Queued cancellation removed the active page');
    gate.release();
    const results = await bounded(Promise.all([navigation, cancelled, inspection, screenshot]), 'cancelled queue drain');
    ok(results[0], 'active navigation after queued cancellation');
    assert.equal(results[1].ok, false, 'Aborted queued fill succeeded');
    ok(results[2], 'healthy inspection after queued cancellation');
    assert.match(results[2].data.text, /PAGE:CANCEL-AFTER/);
    assert.match(results[2].data.text, /INPUT:EMPTY/);
    assert.doesNotMatch(results[2].data.text, /MUST-NOT-BE-FILLED/);
    await checkScreenshot(results[3], colors.after, 'uncancelled page after queued cancellation');
    ok(await bounded(issue(context, 'fill', { browserId, selector: '#entry', value: 'QUEUE-RECOVERED' }), 'healthy follow-up fill'), 'follow-up fill');
    assert.match(ok(await bounded(issue(context, 'inspect', { browserId }), 'follow-up inspect'), 'follow-up inspect').data.text, /INPUT:QUEUE-RECOVERED/);
  });

  await check('no-URL arm returns before a later click and saves exact bytes', async context => {
    const browserId = await openPage(context, 'ARM-BEFORE');
    const gate = newGate('arm');
    const navigation = issue(context, 'navigate', { browserId, url: pageUrl('ARM-AFTER', 'after', gate) });
    await bounded(gate.entered, 'armed slow request');
    const armed = issue(context, 'download', { browserId, name: 'armed.bin', timeoutMs: 6000 });
    const click = issue(context, 'click', { browserId, selector: '#download-link' });
    const inspection = issue(context, 'inspect', { browserId });
    await assertStillQueued([navigation, armed, click, inspection]);
    gate.release();
    const results = await bounded(Promise.all([navigation, armed, click, inspection]), 'arm + click queue (download must not wait for click while holding the queue)', 8000);
    ok(results[0], 'armed navigation');
    assert.equal(ok(results[1], 'arm without URL').data.armed, true);
    assertOrder([navigation, armed, click, inspection]);
    await checkDownload(results[2], 'armed click');
    assert.match(ok(results[3], 'inspection after armed click').data.text, /PAGE:ARM-AFTER/);
    assert.equal(results[3].data.url, pageUrl('ARM-AFTER', 'after', gate));
    const laterArm = ok(await bounded(issue(context, 'download', { browserId }), 'sequential arm returns without click', 3000), 'sequential arm');
    assert.equal(laterArm.data.armed, true);
    await checkDownload(await bounded(issue(context, 'click', { browserId, selector: '#download-link' }), 'click after awaiting arm', 5000), 'sequential armed click');
  });

  await check('armed click waits for a started transfer beyond 1500 ms and saves exact bytes', async context => {
    const { browserId, window, gate, click, item, transfer } = await startHeldArmedDownload(context, 'ARM-SLOW-TRANSFER');
    const heldAt = performance.now();
    await delay(1800);
    const heldMs = performance.now() - heldAt;
    assert.ok(heldMs >= 1700, `Download body was held for only ${heldMs} ms`);
    assert.equal(gate.released, false, 'Slow download gate opened before the assertion');
    assert.equal(transfer.doneState, null, 'Started armed download was completed or cancelled before release');
    assert.equal(click.trace.settled, false, 'Armed click settled before its slow transfer completed');
    assert.equal(gate.responseClosed, false, 'Slow download transport was cancelled before release');
    assert.equal(gate.responseFinished, false, 'Slow download response finished before release');
    assert.equal(window.isDestroyed(), false, 'Slow download destroyed its hidden window');
    assert.ok(item.getReceivedBytes() > 0 && item.getReceivedBytes() < downloadBytes.length);
    assertHidden();
    log('armed-transfer-held', { gate: gate.id, heldMs, receivedBytes: item.getReceivedBytes(), clickSettled: click.trace.settled });
    gate.release();
    await checkDownload(await bounded(click, 'slow armed click completion', 5000), 'slow armed click');
    assert.equal(transfer.doneState, 'completed');
    assert.equal(gate.responseFinished, true);
    assert.match(ok(await bounded(issue(context, 'inspect', { browserId }), 'inspect after slow armed transfer'), 'post-transfer inspect').data.text, /PAGE:ARM-SLOW-TRANSFER/);
  });

  await check('closing a page promptly fails its transferring armed click and releases the window', async context => {
    const { browserId, window, gate, click, transfer } = await startHeldArmedDownload(context, 'ARM-CLOSE-TRANSFER');
    const queued = issue(context, 'inspect', { browserId });
    const closeAt = performance.now();
    const closing = issue(context, 'close', { browserId });
    const results = await bounded(Promise.all([closing, click, queued]), 'close transferring armed download and queued inspection', 2000);
    ok(results[0], 'close transferring page');
    assert.equal(results[1].ok, false, 'Closed armed click unexpectedly succeeded');
    assert.equal(results[2].ok, false, 'Queued inspection survived closing the transferring page');
    await eventually(() => transfer.doneState !== null && gate.responseClosed, 'closed transfer cancellation');
    assert.equal(transfer.doneState, 'cancelled');
    assert.equal(gate.released, false, 'Close waited for the held body to be released');
    assert.equal(gate.responseFinished, false, 'Cancelled transfer finished its HTTP response');
    assert.equal(window.isDestroyed(), true, 'Transferring hidden window survived close');
    assert.equal(BrowserWindow.getAllWindows().length, 0, 'Close leaked a hidden window');
    assert.equal(context.service.status().length, 0, 'Closed download page remained registered');
    log('armed-transfer-closed', { gate: gate.id, closeMs: performance.now() - closeAt, state: transfer.doneState });
  });

  await check('slow native URL download survives beyond 1500 ms without retrying its single-use token', async context => {
    const label = 'URL-SLOW-SINGLE-USE';
    const browserId = await openPage(context, label);
    const window = BrowserWindow.getAllWindows().find(candidate => candidate.webContents.getURL() === pageUrl(label));
    assert.ok(window, 'Cannot identify hidden single-use URL download window');
    const gate = newGate('url-slow-single-use');
    const token = crypto.randomBytes(16).toString('hex');
    const singleUse = { gateId: gate.id, requests: 0, rejected: 0 };
    singleUseDownloads.set(token, singleUse);
    const downloadUrl = `${baseUrl}/download?bodyGate=${encodeURIComponent(gate.id)}&token=${token}`;
    const pageSession = window.webContents.session;
    const transfer = { doneState: null };
    let onDownload;
    const startedDownload = new Promise(resolve => {
      onDownload = (_event, item) => {
        if (item.getURL() !== downloadUrl) return;
        item.once('done', (_doneEvent, state) => {
          transfer.doneState = state;
          log('url-native-transfer-done', { gate: gate.id, state });
        });
        resolve(item);
      };
      pageSession.on('will-download', onDownload);
    });
    try {
      const download = issue(context, 'download', { browserId, url: downloadUrl, name: 'single-use-native.bin', timeoutMs: 10_000 });
      await bounded(gate.entered, 'single-use URL partial HTTP body');
      const item = await bounded(startedDownload, 'single-use URL native download start');
      await eventually(() => transfer.doneState !== null || item.getReceivedBytes() > 0, 'single-use URL native received bytes');
      assert.equal(transfer.doneState, null, 'Single-use native transfer ended before its body was released');
      const receivedBytes = item.getReceivedBytes();
      assert.ok(receivedBytes > 0 && receivedBytes < downloadBytes.length, 'Single-use native download must receive a strict partial body');
      assert.equal(download.trace.settled, false, 'Single-use URL download settled before the hold');
      log('url-native-transfer-started', { gate: gate.id, receivedBytes, totalBytes: downloadBytes.length });
      const heldAt = performance.now();
      await delay(1800);
      const heldMs = performance.now() - heldAt;
      log('url-native-transfer-held', { gate: gate.id, heldMs, requests: singleUse.requests, rejected: singleUse.rejected, doneState: transfer.doneState, downloadSettled: download.trace.settled });
      assert.ok(heldMs >= 1700, `Single-use download body was held for only ${heldMs} ms`);
      assert.equal(singleUse.requests, 1, 'Healthy slow native URL transfer triggered an extra fallback request');
      assert.equal(singleUse.rejected, 0, 'Healthy slow native URL transfer reused its single-use token');
      assert.equal(transfer.doneState, null, 'Healthy slow native URL transfer was cancelled before release');
      assert.equal(download.trace.settled, false, 'Single-use URL download returned before its native transfer completed');
      assert.equal(gate.released, false, 'Single-use URL body gate opened before its hold assertion');
      assert.equal(gate.responseClosed, false, 'Single-use URL transport closed before release');
      assert.equal(gate.responseFinished, false, 'Single-use URL response finished before release');
      assert.equal(window.isDestroyed(), false, 'Single-use URL download destroyed its hidden window');
      assert.ok(item.getReceivedBytes() > 0 && item.getReceivedBytes() < downloadBytes.length);
      assertHidden();
      gate.release();
      await checkDownload(await bounded(download, 'single-use URL download completion', 5000), 'single-use slow native URL download');
      assert.equal(transfer.doneState, 'completed');
      assert.equal(gate.responseFinished, true);
      assert.equal(singleUse.requests, 1, 'Single-use URL download issued an extra request during completion');
      assert.equal(singleUse.rejected, 0);
      log('url-native-transfer-completed', { gate: gate.id, requests: singleUse.requests, rejected: singleUse.rejected, state: transfer.doneState });
      assert.match(ok(await bounded(issue(context, 'inspect', { browserId }), 'inspect after single-use URL download'), 'post-single-use download inspect').data.text, /PAGE:URL-SLOW-SINGLE-USE/);
    } finally {
      pageSession.removeListener('will-download', onDownload);
    }
  });

  await check('URL download saves exact bytes while another page continues', async context => {
    const browserId = await openPage(context, 'DIRECT-DOWNLOAD');
    const independentId = await openPage(context, 'DOWNLOAD-INDEPENDENT');
    const gate = newGate('direct-download');
    const download = issue(context, 'download', { browserId, url: `${baseUrl}/download?gate=${gate.id}`, timeoutMs: 8000 });
    await bounded(gate.entered, 'direct download request');
    const inspection = ok(await bounded(issue(context, 'inspect', { browserId: independentId }), 'inspect during held download', 4000), 'inspect during download');
    assert.match(inspection.data.text, /PAGE:DOWNLOAD-INDEPENDENT/);
    assert.equal(download.trace.settled, false);
    gate.release();
    await checkDownload(await bounded(download, 'direct download'), 'URL download');
    assert.match(ok(await bounded(issue(context, 'inspect', { browserId }), 'inspect after direct download'), 'post-download inspect').data.text, /PAGE:DIRECT-DOWNLOAD/);
  });

  await check('aborting an in-flight open closes its unregistered hidden window', async context => {
    const gate = newGate('open-abort');
    const controller = new AbortController();
    const opening = issue(context, 'open', { url: pageUrl('ABORTED-OPEN', 'before', gate) }, controller.signal);
    await bounded(gate.entered, 'abort open request');
    assert.equal(BrowserWindow.getAllWindows().length, 1);
    controller.abort(new Error('cancel pending open'));
    assert.equal((await bounded(opening, 'cancel pending open', 3000)).ok, false);
    await eventually(() => BrowserWindow.getAllWindows().length === 0, 'aborted open window cleanup');
    assert.equal(context.service.status().length, 0);
    gate.release();
    await openPage(context, 'OPEN-AFTER-ABORT');
  });

  for (const method of ['closeSession', 'disposeAll']) {
    await check(`${method} during open prevents late page registration`, async context => {
      const gate = newGate(`open-${method}`);
      const opening = issue(context, 'open', { url: pageUrl(`LATE-${method}`, 'before', gate) });
      await bounded(gate.entered, `${method} open request`);
      await bounded(context.service[method](context.sessionId), `${method} while open is pending`, 3000);
      gate.release();
      assert.equal((await bounded(opening, `${method} pending open result`)).ok, false, `${method} allowed stale open to succeed`);
      await eventually(() => BrowserWindow.getAllWindows().length === 0, `${method} pending window cleanup`);
      assert.equal(context.service.status().length, 0, `${method} resurrected a page`);
      await openPage(context, `FRESH-AFTER-${method}`);
    });
  }
}

async function finish() {
  if (finishing) return finishing;
  stopping = true;
  finishing = (async () => {
    const emergency = setTimeout(() => {
      fail(new Error('Final cleanup exceeded 8000 ms'), 'cleanup-watchdog');
      writeReport();
      app.exit(1);
    }, 8000);
    try {
      for (const gate of gates.values()) gate.release();
      for (const service of services) {
        try { service.dispose(); await bounded(service.disposeAll(), 'final service cleanup', 1500); }
        catch (error) { fail(error, 'final service cleanup'); }
      }
      for (const window of BrowserWindow.getAllWindows()) window.destroy();
      await bounded(Promise.allSettled([...pending]), 'final pending operations', 1500).catch(error => fail(error, 'final pending operations'));
      if (server) {
        await bounded(new Promise(resolve => {
          server.close(resolve);
          for (const socket of sockets) socket.destroy();
        }), 'HTTP server cleanup', 1500).catch(error => fail(error, 'HTTP server cleanup'));
      }
      assertHidden();
      assert.equal(BrowserWindow.getAllWindows().length, 0);
    } catch (error) {
      fail(error, 'final cleanup');
    } finally {
      clearTimeout(emergency);
      writeReport();
      console.log(`BROWSER CONCURRENCY: ${report.summary.passed}/${report.summary.total} passed; ${report.summary.failures} failures`);
      console.log(`Report: ${path.join(runRoot, 'results.json')}`);
      app.exit(report.summary.failures === 0 ? 0 : 1);
    }
  })();
  return finishing;
}

function writeReport() {
  report.finishedAt = new Date().toISOString();
  report.cleanup = { windows: BrowserWindow.getAllWindows().length, sockets: sockets.size, pendingOperations: pending.size, serverListening: Boolean(server?.listening) };
  report.summary = {
    total: report.cases.length, passed: report.cases.filter(entry => entry.ok).length,
    failures: report.failures.length, operations: report.operations.length,
    screenshots: report.screenshots.length, downloads: report.downloads.length,
  };
  fs.writeFileSync(path.join(runRoot, 'results.json'), JSON.stringify(report, null, 2));
}

const watchdog = setTimeout(() => {
  fail(new Error('Smoke exceeded the 120000 ms overall deadline'), 'watchdog');
  void finish();
}, 120_000);
main().catch(error => fail(error, 'main')).finally(() => { clearTimeout(watchdog); void finish(); });
