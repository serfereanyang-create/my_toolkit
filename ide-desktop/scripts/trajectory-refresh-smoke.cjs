'use strict';
require('./lib/probe-guard.cjs');
const { app, BrowserWindow } = require('electron');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');

const root = path.resolve(__dirname, '..');
const output = path.join(root, 'out', 'trajectory-refresh-review');
const baseline = process.argv.includes('--baseline');
const mode = baseline ? 'baseline' : 'fixed';
const baselinePath = path.join(output, 'baseline-panel.tsx');
const componentPath = path.join(root, 'src', 'components', 'ModelTrajectoryPanel.tsx');
const sourcePath = baseline ? baselinePath : componentPath;
const reportPath = path.join(output, baseline ? 'baseline-results.json' : 'results.json');
const profile = path.join(output, `${mode}-profile`);
const totalTimeoutMs = 75000;
const scenarioTimeoutMs = 10000;
const pollHoldMs = 3250;
const refreshSelector = 'button[aria-label="刷新模型轨迹"]';
const reports = [];
const errors = [];
const startedAt = Date.now();
let server;
let reviewWindow;
let fatalError;
let sourceHash;
let finalSnapshot;
let shuttingDown = false;
let stopped = false;

fs.mkdirSync(output, { recursive: true });
fs.mkdirSync(profile, { recursive: true });
app.setPath('userData', profile);
app.setPath('sessionData', profile);
app.disableHardwareAcceleration();
app.on('window-all-closed', () => {});

function bounded(operation, timeoutMs, label) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => {
      const error = new Error(`Timed out after ${timeoutMs}ms: ${label}`);
      error.code = 'TRAJECTORY_TIMEOUT';
      reject(error);
    }, timeoutMs);
  });
  return Promise.race([operation, timeout]).finally(() => clearTimeout(timer));
}

function evaluate(expression) {
  if (stopped || !reviewWindow || reviewWindow.isDestroyed()) return Promise.reject(new Error('Trajectory probe is closed'));
  return bounded(reviewWindow.webContents.executeJavaScript(expression, true), 4500, 'renderer action');
}

const snapshot = () => evaluate('window.trajectoryRefreshReview.snapshot()');
const settle = () => evaluate('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))');
const delay = milliseconds => new Promise(resolve => setTimeout(resolve, milliseconds));

async function waitFor(expression, timeoutMs = 3000) {
  const deadline = Date.now() + timeoutMs;
  while (!stopped && Date.now() < deadline) {
    if (await evaluate(expression)) return;
    await delay(25);
  }
  assert.fail(`Timed out waiting for DOM/IPC state: ${expression}`);
}

async function reset(name) {
  await evaluate(`window.trajectoryRefreshReview.reset("session-A", ${JSON.stringify(name)})`);
  await settle();
  await waitFor('window.trajectoryRefreshReview.calls.length >= 1');
  assert.equal((await snapshot()).calls.length, 1, 'one initial request per mount');
}

async function finish(index, markers) {
  const argument = markers === undefined ? '' : `, ${JSON.stringify(markers)}`;
  await evaluate(`window.trajectoryRefreshReview.finish(${index}${argument})`);
  await settle();
}

async function reject(index, message) {
  await evaluate(`window.trajectoryRefreshReview.reject(${index}, ${JSON.stringify(message)})`);
  await settle();
}

async function click(selector, count = 1) {
  const immediate = await evaluate(`(() => {
    const button = document.querySelector(${JSON.stringify(selector)});
    if (!button) throw new Error('Missing UI button: ' + ${JSON.stringify(selector)});
    for (let index = 0; index < ${count}; index += 1) button.click();
    return window.trajectoryRefreshReview.snapshot();
  })()`);
  await settle();
  return immediate;
}

function assertRows(view, markers) {
  assert.deepEqual(view.rowModels, markers, 'DOM must contain exactly the current session records');
  assert.equal(view.recordCount, markers.length, 'summary count must match the rows');
}

async function check(name, action) {
  const scenarioStart = Date.now();
  let timeoutFailure;
  let evidence;
  let failure;
  try {
    evidence = await bounded((async () => {
      await reset(name);
      return action();
    })(), scenarioTimeoutMs, name);
  } catch (error) {
    failure = error.stack || String(error);
    if (error.code === 'TRAJECTORY_TIMEOUT') timeoutFailure = error;
  }
  let view;
  try { view = await snapshot(); }
  catch (error) {
    failure = failure ?? error.stack ?? String(error);
    timeoutFailure = timeoutFailure ?? error;
  }
  const rendererErrors = view?.errors.filter(error => error.scenario === name) ?? [];
  if (rendererErrors.length && !failure) failure = `Unexpected renderer errors: ${JSON.stringify(rendererErrors)}`;
  if (reviewWindow?.isVisible() || reviewWindow?.isFocused()) failure = failure ?? 'Probe window became visible or focused';
  reports.push({ name, ok: !failure, durationMs: Date.now() - scenarioStart, evidence, snapshot: view, error: failure });
  console.log(`${failure ? 'FAIL' : 'PASS'} ${name}${failure ? `: ${failure.split('\n')[0]}` : ''}`);
  if (timeoutFailure) throw timeoutFailure;
}

async function runScenarios() {
  await check('initial records render streamMetrics in the real component', async () => {
    await finish(0, ['INITIAL_STREAM']);
    await click('.traj-head');
    const view = await snapshot();
    assertRows(view, ['INITIAL_STREAM']);
    for (const text of ['首输出 120ms', '首事件 70ms', 'SSE 8 包', '输出 96 字符', 'P50 37ms', 'P95 83ms', 'PROMPT_INITIAL_STREAM', 'REPLY_INITIAL_STREAM']) {
      assert.ok(view.text.includes(text), `missing rendered stream detail: ${text}`);
    }
    assert.equal(view.busy, false);
    return { streamDetails: view.text };
  });

  await check('same session automatically reads new records after one real 3s poll', async () => {
    await finish(0, ['AUTO_OLD']);
    await evaluate('window.trajectoryRefreshReview.seed("session-A", ["AUTO_OLD", "AUTO_NEW"])');
    await waitFor('window.trajectoryRefreshReview.calls.length >= 2', 4500);
    const polling = await snapshot();
    assert.equal(polling.calls.length, 2, 'exactly one automatic poll, with no retry loop');
    assert.equal(polling.calls[1].sessionId, 'session-A');
    await finish(1);
    const view = await snapshot();
    assertRows(view, ['AUTO_OLD', 'AUTO_NEW']);
    assert.equal(view.calls.length, 2);
    return { waitSinceCompletionMs: polling.calls[1].startedAt - polling.calls[0].completedAt, automaticCalls: 1 };
  });

  await check('manual IPC rejection shows an error, preserves records, and recovers the button', async () => {
    await finish(0, ['REJECT_OLD']);
    await click(refreshSelector);
    await waitFor('window.trajectoryRefreshReview.calls.length >= 2');
    await reject(1, 'TRAJECTORY_MANUAL_REJECT');
    const rejected = await snapshot();
    assert.ok(rejected.error.includes('TRAJECTORY_MANUAL_REJECT'), 'Promise rejection must appear as a DOM alert');
    assert.ok(rejected.error.includes('上次成功读取的记录'), 'retained rows must be labelled as the previous successful snapshot');
    assertRows(rejected, ['REJECT_OLD']);
    assert.equal(rejected.busy, false, 'manual refresh becomes available after failure');
    await click(refreshSelector);
    await waitFor('window.trajectoryRefreshReview.calls.length >= 3');
    await finish(2, ['REJECT_OLD', 'MANUAL_RECOVERED']);
    const recovered = await snapshot();
    assertRows(recovered, ['REJECT_OLD', 'MANUAL_RECOVERED']);
    assert.equal(recovered.error, '');
    assert.equal(recovered.busy, false);
    return { rejected, recovered };
  });

  await check('switch and clear immediately remove old rows and ignore late session replies', async () => {
    await finish(0, ['SESSION_A_OLD']);
    await click(refreshSelector);
    await waitFor('window.trajectoryRefreshReview.calls.length >= 2');
    const switched = await click('#select-session-b');
    await waitFor('window.trajectoryRefreshReview.calls.length >= 3');
    const beforeBReply = await snapshot();
    await finish(2, ['SESSION_B_CURRENT']);
    await finish(1, ['SESSION_A_LATE']);
    const afterAReply = await snapshot();
    await click(refreshSelector);
    await waitFor('window.trajectoryRefreshReview.calls.length >= 4');
    await reject(3, 'SESSION_B_ERROR_BEFORE_CLEAR');
    await click(refreshSelector);
    await waitFor('window.trajectoryRefreshReview.calls.length >= 5');
    const cleared = await click('#clear-session');
    await finish(4, ['SESSION_B_LATE']);
    const afterClearReply = await snapshot();
    assertRows(switched, []);
    assertRows(beforeBReply, []);
    assert.equal(beforeBReply.calls[2].sessionId, 'session-B');
    assertRows(afterAReply, ['SESSION_B_CURRENT']);
    assertRows(cleared, []);
    assert.equal(cleared.error, '', 'clear selection also clears the previous session error');
    assertRows(afterClearReply, []);
    assert.equal(afterClearReply.error, '');
    assert.equal(afterClearReply.calls.length, 5, 'clearing must not request an undefined session');
    assert.equal(afterClearReply.selectedSession, '');
    return { switched, beforeBReply, afterAReply, cleared, afterClearReply };
  });

  await check('one pending request stays serial beyond 3s and busy clicks cannot duplicate IPC', async () => {
    await finish(0, ['SERIAL_OLD']);
    const sameTurn = await click(refreshSelector, 2);
    await click(refreshSelector, 2);
    const busy = await snapshot();
    await delay(pollHoldMs);
    const held = await snapshot();
    await finish(1, ['SERIAL_OLD', 'SERIAL_NEW']);
    const finished = await snapshot();
    assert.equal(sameTurn.calls.length, 2, 'two clicks in the same turn must start only one refresh');
    assert.equal(busy.busy, true, 'the real refresh button must be disabled while pending');
    assert.equal(busy.ariaBusy, 'true');
    assert.equal(held.calls.length, 2, 'polling cannot start a concurrent IPC after the 3s boundary');
    assert.deepEqual(held.pending, [1]);
    assert.equal(held.maxConcurrentBySession['session-A'], 1);
    assertRows(held, ['SERIAL_OLD']);
    assertRows(finished, ['SERIAL_OLD', 'SERIAL_NEW']);
    assert.equal(finished.busy, false);
    return { heldMs: pollHoldMs, sameTurn, busy, held, finished };
  });

  await check('unmount cancels scheduled polling and late success or rejection has no side effects', async () => {
    await finish(0, ['UNMOUNT_IDLE']);
    await click('#unmount-panel');
    await click('#mount-panel');
    await waitFor('window.trajectoryRefreshReview.calls.length >= 2');
    await click('#unmount-panel');
    const beforeLateSuccess = await snapshot();
    await finish(1, ['UNMOUNT_LATE_SUCCESS']);
    const afterLateSuccess = await snapshot();
    await click('#mount-panel');
    await waitFor('window.trajectoryRefreshReview.calls.length >= 3');
    await click('#unmount-panel');
    const beforeLateReject = await snapshot();
    await reject(2, 'UNMOUNT_LATE_REJECT');
    const afterLateReject = await snapshot();
    await delay(pollHoldMs);
    const held = await snapshot();
    assert.equal(afterLateSuccess.hostHtml, beforeLateSuccess.hostHtml);
    assert.equal(afterLateSuccess.hostMutations, beforeLateSuccess.hostMutations, 'late success cannot mutate the unmounted host');
    assert.equal(afterLateReject.hostHtml, beforeLateReject.hostHtml);
    assert.equal(afterLateReject.hostMutations, beforeLateReject.hostMutations, 'late rejection cannot mutate the unmounted host');
    assert.equal(held.panelExists, false);
    assert.equal(held.calls.length, 3, 'neither the idle timer nor late settlements may restart polling');
    assert.equal(held.hostMutations, afterLateReject.hostMutations);
    assert.deepEqual(held.pending, []);
    return { heldMs: pollHoldMs, beforeLateSuccess, afterLateSuccess, beforeLateReject, afterLateReject, held };
  });
}

async function run() {
  sourceHash = createHash('sha256').update(fs.readFileSync(sourcePath)).digest('hex');
  const { createServer } = require('vite');
  const normalizedComponent = componentPath.replace(/\\/g, '/');
  server = await createServer({
    root,
    configFile: false,
    publicDir: false,
    cacheDir: path.join(output, `${mode}-vite-cache`),
    optimizeDeps: { entries: ['scripts/trajectory-refresh-fixture.tsx'] },
    esbuild: { jsx: 'automatic' },
    clearScreen: false,
    server: { host: '127.0.0.1', port: 0, strictPort: false, hmr: false },
    plugins: [{
      name: 'trajectory-refresh-baseline',
      enforce: 'pre',
      load(id) {
        if (baseline && id.split('?')[0].replace(/\\/g, '/') === normalizedComponent) {
          return fs.readFileSync(baselinePath, 'utf8');
        }
        return null;
      },
    }, {
      name: 'trajectory-refresh-review',
      configureServer(vite) {
        vite.middlewares.use('/__trajectory-refresh', async (_request, response, next) => {
          try {
            const html = await vite.transformIndexHtml('/__trajectory-refresh', '<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"></head><body><div id="root"></div><script type="module" src="/scripts/trajectory-refresh-fixture.tsx"></script></body></html>');
            response.setHeader('content-type', 'text/html; charset=utf-8');
            response.end(html);
          } catch (error) { next(error); }
        });
      },
    }],
  });
  await server.listen();
  reviewWindow = new BrowserWindow({
    show: false,
    focusable: false,
    skipTaskbar: true,
    width: 1060,
    height: 760,
    webPreferences: { offscreen: true, backgroundThrottling: false, sandbox: true, contextIsolation: true, nodeIntegration: false },
  });
  reviewWindow.webContents.on('console-message', (_event, level, message) => {
    if (level >= 3) errors.push({ kind: 'console', message });
  });
  reviewWindow.webContents.on('render-process-gone', (_event, details) => errors.push({ kind: 'renderer-exit', message: details.reason }));
  reviewWindow.on('show', () => errors.push({ kind: 'window', message: 'probe window was shown' }));
  reviewWindow.on('focus', () => errors.push({ kind: 'window', message: 'probe window was focused' }));
  await reviewWindow.loadURL(`http://127.0.0.1:${server.httpServer.address().port}/__trajectory-refresh`);
  await waitFor('document.documentElement.dataset.trajectoryRefreshReady === "true"', 12000);
  assert.equal(reviewWindow.isVisible(), false);
  assert.equal(reviewWindow.isFocused(), false);
  assert.equal(path.resolve(app.getPath('userData')), profile);
  assert.equal(path.resolve(app.getPath('sessionData')), profile);
  await runScenarios();
  finalSnapshot = await snapshot();
  assert.equal(reports.length, 6);
  assert.equal(reports.filter(report => !report.ok).length, 0, 'one or more trajectory scenarios failed');
  assert.deepEqual(finalSnapshot.errors, [], 'unexpected renderer error or unhandled rejection');
  assert.deepEqual(errors, [], 'unexpected Electron/console error');
}

async function shutdown() {
  if (shuttingDown) return;
  shuttingDown = true;
  stopped = true;
  clearTimeout(watchdog);
  const forceExit = setTimeout(() => app.exit(1), 4000);
  try {
    if (reviewWindow && !reviewWindow.isDestroyed()) reviewWindow.destroy();
    if (server) await bounded(server.close(), 2500, 'Vite cleanup');
  } catch (error) {
    errors.push({ kind: 'cleanup', message: error.stack || String(error) });
  } finally {
    const failed = Boolean(fatalError || errors.length || reports.length !== 6 || reports.some(report => !report.ok));
    try {
      fs.writeFileSync(reportPath, JSON.stringify({
        kind: 'real-react-trajectory-refresh-controlled-ipc',
        mode,
        component: componentPath,
        sourcePath,
        sourceSha256: sourceHash,
        baselineKeepsOriginalModuleId: baseline,
        timers: 'real',
        uiActions: 'Electron main process executes DOM button clicks and reads committed DOM',
        offscreen: true,
        show: false,
        focusable: false,
        profile,
        totalTimeoutMs,
        scenarioTimeoutMs,
        durationMs: Date.now() - startedAt,
        passed: reports.filter(report => report.ok).length,
        total: 6,
        reports,
        errors,
        finalSnapshot,
        fatalError,
      }, null, 2));
      console.log(`Trajectory refresh (${mode}): ${reports.filter(report => report.ok).length}/6; report: ${reportPath}`);
    } finally {
      clearTimeout(forceExit);
      app.exit(failed ? 1 : 0);
    }
  }
}

const watchdog = setTimeout(() => {
  fatalError = `Global trajectory timeout after ${totalTimeoutMs}ms`;
  console.error(fatalError);
  void shutdown();
}, totalTimeoutMs);

app.whenReady().then(run).catch(error => {
  fatalError = error.stack || String(error);
  console.error(fatalError);
}).finally(shutdown);
