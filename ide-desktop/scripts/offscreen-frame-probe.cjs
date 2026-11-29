'use strict';

process.on('uncaughtException', error => { console.error(error.stack || error); process.exit(1); });
process.on('unhandledRejection', error => { console.error(error.stack || error); process.exit(1); });

const { app, BrowserWindow, nativeImage } = require('electron');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const sharp = require('sharp');

const output = path.resolve(__dirname, '..', 'out', 'offscreen-frame-review', new Date().toISOString().replace(/[:.]/g, '-'));
const profile = path.join(output, 'profile');
fs.mkdirSync(profile, { recursive: true });
app.setPath('userData', profile);
app.setPath('sessionData', profile);
app.disableHardwareAcceleration();
app.commandLine.appendSwitch('disable-gpu');
app.commandLine.appendSwitch('force-device-scale-factor', '1');
app.commandLine.appendSwitch('force-color-profile', 'srgb');
app.on('window-all-closed', () => {});

const width = 1000;
const height = 720;
const timeoutMs = 6000;
const logPath = path.join(output, 'events.jsonl');
const report = { output, versions: process.versions, window: { width, height, show: false, offscreen: true, backgroundThrottling: false, hardwareAccelerationDisabled: true }, timing: { immediate: 'one capture after the JS mutation resolves', settled: 'one capture after 180ms and two requestAnimationFrame callbacks; predetermined checkpoint, no retry' }, methods: [], fatal: [] };
const stages = [
  { sequence: 1, name: 'plain-red', color: 'red' },
  { sequence: 2, name: 'plain-green', color: 'green' },
  { sequence: 3, name: 'plain-blue', color: 'blue' },
  { sequence: 4, name: 'blur-red', color: 'red', modal: true },
  { sequence: 5, name: 'blur-green', color: 'green', modal: true },
  { sequence: 6, name: 'blur-blue', color: 'blue', modal: true },
  { sequence: 7, name: 'guard-pending', color: 'blue', modal: true, pending: true },
  { sequence: 8, name: 'guard-failure-alert', color: 'blue', modal: true, failure: true },
  { sequence: 9, name: 'guard-failure-replaced', color: 'blue', modal: true, failure: true },
];
const colors = { red: [255, 0, 0, 255], green: [0, 255, 0, 255], blue: [0, 0, 255, 255] };
let channelOrder;
let activeWindow;

function log(type, details) {
  const entry = { time: new Date().toISOString(), type, ...details };
  fs.appendFileSync(logPath, `${JSON.stringify(entry)}\n`);
  if (type !== 'paint') console.log(JSON.stringify(entry));
}

function bounded(promise, label) {
  let timer;
  return Promise.race([promise, new Promise((resolve, reject) => { timer = setTimeout(() => reject(new Error(`${label}: timeout after ${timeoutMs}ms`)), timeoutMs); })]).finally(() => clearTimeout(timer));
}

function rgbaAt(bitmap, imageWidth, x, y) {
  const offset = (Math.floor(y) * imageWidth + Math.floor(x)) * 4;
  const pixel = [...bitmap.subarray(offset, offset + 4)];
  return channelOrder === 'BGRA' ? [pixel[2], pixel[1], pixel[0], pixel[3]] : pixel;
}

function grab(image) {
  return { size: image.getSize(), bitmap: Buffer.from(image.getBitmap({ scaleFactor: 1 })), png: image.toPNG({ scaleFactor: 1 }) };
}

function frameSummary(frame) {
  if (frame.size.width !== width || frame.size.height !== height) return { geometry: 'partial-or-unexpected' };
  const color = rgbaAt(frame.bitmap, width, 920, 48);
  const bits = Array.from({ length: 4 }, (_, index) => rgbaAt(frame.bitmap, width, 36 + index * 32, 70));
  return { color, bits, colorseq: bits.reduce((sequence, pixel, index) => sequence + (pixel[0] > 127 ? 1 << index : 0), 0) };
}

function observePaint(window, method) {
  let paintNumber = 0;
  let waiting;
  let latest;
  let currentStage;
  let assembled = Buffer.alloc(width * height * 4);
  const valid = new Uint8Array(width * height);
  window.webContents.on('paint', (_event, dirtyRect, image) => {
    const frame = grab(image);
    let geometry;
    if (frame.size.width === width && frame.size.height === height) {
      geometry = 'whole-frame';
      assembled = Buffer.from(frame.bitmap);
      valid.fill(1);
    } else if (frame.size.width === dirtyRect.width && frame.size.height === dirtyRect.height && dirtyRect.x >= 0 && dirtyRect.y >= 0 && dirtyRect.x + dirtyRect.width <= width && dirtyRect.y + dirtyRect.height <= height) {
      geometry = 'dirty-rect-patch';
      for (let row = 0; row < dirtyRect.height; row++) {
        const target = (dirtyRect.y + row) * width + dirtyRect.x;
        frame.bitmap.copy(assembled, target * 4, row * dirtyRect.width * 4, (row + 1) * dirtyRect.width * 4);
        valid.fill(1, target, target + dirtyRect.width);
      }
    } else geometry = 'unrecognized';
    const complete = geometry !== 'unrecognized' && valid.every(value => value === 1);
    const assembledImage = complete ? nativeImage.createFromBitmap(Buffer.from(assembled), { width, height, scaleFactor: 1 }) : null;
    latest = { ...frame, paintNumber: ++paintNumber, dirtyRect, geometry, complete, pixels: frameSummary(complete ? { bitmap: assembled, size: { width, height } } : frame), assembledBitmap: complete ? Buffer.from(assembled) : null, assembledPng: assembledImage?.toPNG() };
    log('paint', { method, stage: currentStage, paintNumber, dirtyRect, imageSize: frame.size, geometry, complete, ...latest.pixels });
    if (waiting) { const resolve = waiting; waiting = null; resolve(latest); }
  });
  return {
    stage(value) { currentStage = value; },
    latest() { return latest; },
    async capture() {
      assert.equal(waiting, undefined, 'only one paint request at a time');
      const pending = new Promise(resolve => { waiting = resolve; });
      window.webContents.invalidate();
      try { return await bounded(pending, 'paint+invalidate'); }
      finally { waiting = undefined; }
    },
  };
}

async function inspectFrame(frame, stage, state, filename) {
  const sourcePath = path.join(output, `${filename}.png`);
  fs.writeFileSync(sourcePath, frame.png);
  const bitmap = frame.assembledBitmap || frame.bitmap;
  const imageSize = frame.assembledBitmap ? { width, height } : frame.size;
  const png = frame.assembledPng || frame.png;
  if (frame.geometry === 'dirty-rect-patch' && frame.assembledPng) fs.writeFileSync(path.join(output, `${filename}-assembled.png`), frame.assembledPng);
  const failures = [];
  const checks = [];
  const decoded = await sharp(png).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
  if (imageSize.width !== width || imageSize.height !== height || decoded.info.width !== width || decoded.info.height !== height) failures.push(`image geometry ${JSON.stringify(imageSize)}; decoded ${decoded.info.width}x${decoded.info.height}, expected ${width}x${height}`);
  if (bitmap.length !== width * height * 4) failures.push(`bitmap length ${bitmap.length}`);
  function check(label, x, y, expected, tolerance = 2) {
    const actual = rgbaAt(bitmap, imageSize.width, x, y);
    const offset = (Math.floor(y) * decoded.info.width + Math.floor(x)) * decoded.info.channels;
    const pngActual = [...decoded.data.subarray(offset, offset + 4)];
    const ok = actual.length === 4 && expected.every((value, index) => Math.abs(value - actual[index]) <= tolerance) && expected.every((value, index) => Math.abs(value - pngActual[index]) <= tolerance);
    checks.push({ label, x, y, expected, bitmap: actual, png: pngActual, ok });
    if (!ok) failures.push(`${label}: expected ${expected}, bitmap ${actual}, PNG ${pngActual}`);
  }
  check('page-color-witness', 920, 48, colors[stage.color]);
  const background = stage.modal ? colors[stage.color].map((value, index) => index === 3 ? 255 : Math.round(value * .3 + [16, 24, 32][index] * .7)) : colors[stage.color];
  check('page-background-through-backdrop', 950, 650, background);
  state.bits.forEach((rectangle, index) => { const value = stage.sequence & (1 << index) ? 255 : 0; check(`sequence-bit-${index}`, rectangle.x + 12, rectangle.y + 12, [value, value, value, 255]); });
  if (state.button) check('button-enabled-state', state.button.x + 8, state.button.y + 8, stage.pending ? [89, 97, 108, 255] : [40, 123, 213, 255]);
  if (state.alert) check('new-alert-background', state.alert.x + 8, state.alert.y + 8, [186, 18, 52, 255]);
  if (stage.failure && !state.alert) failures.push('fixture failed to append role=alert');
  return { sourcePath, imageSize, dirtyRect: frame.dirtyRect, geometry: frame.geometry || 'capture-whole-frame', paintNumber: frame.paintNumber, sha256: crypto.createHash('sha256').update(png).digest('hex'), colorseq: frameSummary({ bitmap, size: imageSize }), ok: failures.length === 0, checks, failures };
}

async function runMethod(name) {
  const method = { name, checkpoints: [], errors: [] };
  report.methods.push(method);
  const window = new BrowserWindow({ width, height, useContentSize: true, show: false, focusable: false, skipTaskbar: true, backgroundColor: '#ff0000', webPreferences: { offscreen: true, backgroundThrottling: false, sandbox: true, contextIsolation: true, nodeIntegration: false, partition: `frame-probe-${name}` } });
  activeWindow = window;
  window.webContents.setFrameRate(60);
  const observer = observePaint(window, name);
  window.on('show', () => method.errors.push('Window unexpectedly shown'));
  window.on('focus', () => method.errors.push('Window unexpectedly focused'));
  window.webContents.on('render-process-gone', (_event, details) => method.errors.push(`renderer-gone ${details.reason}`));
  const evaluate = expression => bounded(window.webContents.executeJavaScript(expression), `${name}: evaluate`);
  try {
    await bounded(window.loadFile(path.join(__dirname, 'offscreen-frame-fixture.html')), `${name}: load`);
    if (name === 'cdp-surface') {
      window.webContents.debugger.attach('1.3');
      await bounded(window.webContents.debugger.sendCommand('Page.enable'), 'CDP Page.enable');
    }
    log('method-start', { name, offscreen: window.webContents.isOffscreen(), visible: window.isVisible(), focused: window.isFocused(), gpuFeatureStatus: app.getGPUFeatureStatus() });
    for (const stage of stages) {
      observer.stage(stage.name);
      const state = await evaluate(`window.frameProbe.setStage(${JSON.stringify(stage)})`);
      assert.deepEqual(state.viewport, [width, height]);
      assert.equal(state.dpr, 1);
      assert.equal(state.disabled, stage.modal ? Boolean(stage.pending) : null);
      if (stage.modal) assert.equal(state.backdropFilter, 'blur(8px)');
      log('stage-mutated', { method: name, ...state });
      for (const checkpoint of ['immediate', 'settled']) {
        if (checkpoint === 'settled') {
          await new Promise(resolve => setTimeout(resolve, 180));
          await evaluate('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))');
        }
        assert.equal(window.isVisible(), false);
        assert.equal(window.isFocused(), false);
        let frame;
        if (name === 'paint-invalidate') frame = await observer.capture();
        else if (name === 'cdp-surface') {
          const reply = await bounded(window.webContents.debugger.sendCommand('Page.captureScreenshot', { format: 'png', fromSurface: true, captureBeyondViewport: false }), 'CDP Page.captureScreenshot');
          frame = grab(nativeImage.createFromBuffer(Buffer.from(reply.data, 'base64')));
          frame.png = Buffer.from(reply.data, 'base64');
        } else frame = grab(await bounded(window.webContents.capturePage(undefined, name === 'capture-page-stay-hidden' ? { stayHidden: true } : undefined), name));
        const result = await inspectFrame(frame, stage, state, `${name}-${String(stage.sequence).padStart(2, '0')}-${stage.name}-${checkpoint}`);
        const paint = observer.latest();
        const entry = { stage: stage.name, sequence: stage.sequence, checkpoint, state, latestPaint: paint && { paintNumber: paint.paintNumber, dirtyRect: paint.dirtyRect, imageSize: paint.size, ...paint.pixels }, ...result };
        method.checkpoints.push(entry);
        log('checkpoint', { method: name, stage: stage.name, checkpoint, ok: result.ok, dirtyRect: result.dirtyRect, imageSize: result.imageSize, colorseq: result.colorseq, failures: result.failures, sourcePath: result.sourcePath });
      }
    }
  } catch (error) {
    method.errors.push(error.stack || String(error));
    log('method-error', { name, error: method.errors.at(-1) });
  } finally {
    if (!window.isDestroyed()) {
      if (window.webContents.debugger.isAttached()) window.webContents.debugger.detach();
      window.destroy();
    }
    activeWindow = undefined;
  }
  method.summary = Object.fromEntries(['immediate', 'settled'].map(checkpoint => {
    const matching = method.checkpoints.filter(entry => entry.checkpoint === checkpoint);
    return [checkpoint, { fresh: matching.filter(entry => entry.ok).length, total: matching.length, failures: matching.filter(entry => !entry.ok).map(entry => ({ stage: entry.stage, failures: entry.failures })) }];
  }));
  log('method-complete', { name, summary: method.summary, errors: method.errors });
}

function writeReport() {
  report.finishedAt = new Date().toISOString();
  fs.writeFileSync(path.join(output, 'report.json'), JSON.stringify(report, null, 2));
  const lines = [`Output: ${output}`, `Electron ${process.versions.electron}; native bitmap order ${channelOrder}`, 'Each phase has one immediate capture and one predetermined settled capture; no retries.', ...report.methods.map(method => `${method.name}: immediate ${method.summary.immediate.fresh}/${method.summary.immediate.total}; settled ${method.summary.settled.fresh}/${method.summary.settled.total}; API/errors ${method.errors.length}`), ...report.fatal];
  fs.writeFileSync(path.join(output, 'summary.txt'), `${lines.join('\n')}\n`);
  console.log(lines.join('\n'));
}

app.whenReady().then(async () => {
  log('start', { output, versions: process.versions, configuration: report.window });
  const calibrationPng = await sharp({ create: { width: 1, height: 1, channels: 4, background: { r: 17, g: 83, b: 149, alpha: 1 } } }).png().toBuffer();
  const calibrationBitmap = [...nativeImage.createFromBuffer(calibrationPng).getBitmap()];
  channelOrder = calibrationBitmap[0] === 149 && calibrationBitmap[2] === 17 ? 'BGRA' : 'RGBA';
  assert.deepEqual(channelOrder === 'BGRA' ? [calibrationBitmap[2], calibrationBitmap[1], calibrationBitmap[0], calibrationBitmap[3]] : calibrationBitmap, [17, 83, 149, 255]);
  report.channelOrder = channelOrder;
  log('bitmap-calibrated', { channelOrder, calibrationBitmap });
  for (const method of ['paint-invalidate', 'capture-page', 'capture-page-stay-hidden', 'cdp-surface']) await runMethod(method);
}).catch(error => { report.fatal.push(error.stack || String(error)); }).finally(() => {
  if (activeWindow && !activeWindow.isDestroyed()) activeWindow.destroy();
  writeReport();
  const failed = report.fatal.length > 0 || report.methods.length !== 4 || report.methods.some(method => method.errors.length || method.summary.settled.fresh !== stages.length);
  app.exit(failed ? 1 : 0);
});
