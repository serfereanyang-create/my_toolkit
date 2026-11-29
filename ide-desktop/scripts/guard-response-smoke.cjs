'use strict';
require('./lib/probe-guard.cjs');
const { app, BrowserWindow } = require('electron');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const root = path.resolve(__dirname, '..');
const output = path.join(root, 'out', 'guard-response-review');
const profile = path.join(output, 'profile');
fs.mkdirSync(profile, { recursive: true });
app.setPath('userData', profile);
app.setPath('sessionData', profile);
app.disableHardwareAcceleration();

const reports = [];
const errors = [];
const allowLabel = '允许执行';
const inspectLabel = '仅检查';
let server;
let reviewWindow;
let fatalError;

const evaluate = expression => reviewWindow.webContents.executeJavaScript(expression, true);
const snapshot = () => evaluate('window.guardResponseReview.snapshot()');
const settle = () => evaluate('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))');

function requestFor(requestId, sessionId = `session-${requestId}`) {
  return {
    requestId,
    sessionId,
    title: `守门确认 ${requestId}`,
    question: `是否继续 ${requestId}（${sessionId}）？`,
    options: [
      { label: allowLabel, description: '执行当前需求' },
      { label: inspectLabel, description: '先检查再决定' },
    ],
  };
}

async function waitFor(expression) {
  const deadline = Date.now() + 8000;
  while (Date.now() < deadline) {
    if (await evaluate(expression)) return;
    await new Promise(resolve => setTimeout(resolve, 25));
  }
  assert.fail(`Timed out: ${expression}`);
}

async function reset(requestId, sessionId) {
  const request = requestFor(requestId, sessionId);
  await evaluate(`window.guardResponseReview.reset(${JSON.stringify(request)})`);
  await settle();
  await assertOpen(request);
  assert.deepEqual((await snapshot()).calls, []);
  assert.deepEqual((await snapshot()).decisions, []);
  return request;
}

async function replace(request) {
  await evaluate(`window.guardResponseReview.replace(${JSON.stringify(request)})`);
  await settle();
}

async function click(selector = '.guard-options button:first-child', twice = false) {
  await evaluate(`(() => {
    const button = document.querySelector(${JSON.stringify(selector)});
    if (!button) throw new Error('Missing guard control: ' + ${JSON.stringify(selector)});
    button.click();
    ${twice ? 'button.click();' : ''}
  })()`);
  await settle();
}

async function finish(index, reply) {
  await evaluate(`window.guardResponseReview.finish(${index}, ${JSON.stringify(reply)})`);
  await settle();
}

async function reject(index, reason) {
  await evaluate(`window.guardResponseReview.reject(${index}, ${JSON.stringify(reason)})`);
  await settle();
}

async function assertOpen(request, busy = false, error = '') {
  const state = await snapshot();
  assert.deepEqual(state.request, request, 'the live request remains queued');
  assert.equal(await evaluate('document.querySelectorAll("[role=dialog]").length'), 1);
  assert.equal(await evaluate('document.querySelector("#guard-confirm-title")?.textContent'), request.title);
  assert.equal(await evaluate('document.querySelector("#guard-confirm-message")?.textContent'), request.question);
  const controls = await evaluate('[...document.querySelectorAll("[role=dialog] button")].map(button => ({ disabled: button.disabled, text: button.textContent }))');
  assert.equal(controls.length, request.options.length + 1, 'options and cancel remain mounted');
  assert.equal(controls.every(button => button.disabled === busy), true, 'all guard controls track this request pending state');
  const actualError = await evaluate('document.querySelector("[role=alert]")?.textContent || ""');
  if (error === null) assert.ok(actualError.trim(), 'a fallback error is visible');
  else assert.equal(actualError, error, 'only the live request error is visible');
}

async function assertCall(index, request, label = allowLabel) {
  assert.deepEqual((await snapshot()).calls[index], {
    index, requestId: request.requestId, label, sessionId: request.sessionId,
  }, 'the production helper forwards the exact request, choice and session');
}

async function assertClosed(decisions) {
  const state = await snapshot();
  assert.equal(state.request, null);
  assert.deepEqual(state.decisions, decisions, 'only backend-confirmed requests are decided');
  assert.deepEqual(state.pending, [], 'all controlled responses are settled');
  assert.equal(await evaluate('document.querySelectorAll("[role=dialog], .approval-modal-backdrop, [role=alert]").length'), 0, 'modal, backdrop and errors are removed');
}

async function check(name, action) {
  try {
    await action();
    reports.push({ name, ok: true, evidence: await snapshot() });
    console.log(`PASS ${name}`);
  } catch (error) {
    reports.push({ name, ok: false, error: error.stack || String(error), evidence: await snapshot().catch(() => null) });
    console.error(`FAIL ${name}: ${error.message}`);
  }
}

app.whenReady().then(async () => {
  console.log('Real GuardConfirmationModal and production submitGuardResponse with manually settled responses; no CLI is started.');
  const { createServer } = require('vite');
  server = await createServer({
    root,
    configFile: false,
    publicDir: false,
    cacheDir: path.join(output, 'vite-cache'),
    optimizeDeps: { entries: ['scripts/guard-response-fixture.tsx'] },
    esbuild: { jsx: 'automatic' },
    clearScreen: false,
    server: { host: '127.0.0.1', port: 0, strictPort: false },
    plugins: [{
      name: 'guard-response-fixture',
      configureServer(vite) {
        vite.middlewares.use('/__guard-response', async (_request, response, next) => {
          try {
            const html = await vite.transformIndexHtml('/__guard-response', '<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"></head><body><div id="root"></div><script type="module" src="/scripts/guard-response-fixture.tsx"></script></body></html>');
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
    width: 1100,
    height: 800,
    webPreferences: { offscreen: true, backgroundThrottling: false, sandbox: true, contextIsolation: true, nodeIntegration: false },
  });
  reviewWindow.webContents.on('console-message', (_event, level, message) => { if (level >= 3) errors.push(message); });
  reviewWindow.webContents.on('render-process-gone', (_event, details) => errors.push(`Renderer exited: ${details.reason}`));
  await reviewWindow.loadURL(`http://127.0.0.1:${server.httpServer.address().port}/__guard-response`);
  await waitFor('document.documentElement.dataset.guardResponseReady === "true"');
  assert.equal(reviewWindow.isVisible(), false, 'the probe window stays hidden');
  assert.equal(reviewWindow.isFocused(), false, 'the probe does not activate a user window');
  assert.equal(path.resolve(app.getPath('userData')), profile, 'the probe uses its isolated profile');

  const rejectedReplies = [
    { name: 'ok:false resolved:false preserves reason and allows retry', reply: { ok: false, resolved: false, reason: 'GUARD_NOT_ACCEPTED' } },
    { name: 'ok:true resolved:false preserves reason and allows retry', reply: { ok: true, resolved: false, reason: 'GUARD_UNRESOLVED' } },
    { name: 'ok:false resolved:true still refuses to decide', reply: { ok: false, resolved: true, reason: 'GUARD_NOT_OK' } },
    { name: 'ok:true without resolved:true shows fallback and allows retry', reply: { ok: true } },
    { name: 'failure without reason shows fallback and allows retry', reply: { ok: false, resolved: false } },
  ];
  for (const [caseIndex, testCase] of rejectedReplies.entries()) {
    await check(testCase.name, async () => {
      const request = await reset(`failure-${caseIndex}`);
      await click();
      await assertCall(0, request);
      await assertOpen(request, true);
      assert.deepEqual((await snapshot()).decisions, [], 'sending alone cannot decide');
      await finish(0, testCase.reply);
      await assertOpen(request, false, testCase.reply.reason ?? null);
      assert.deepEqual((await snapshot()).decisions, []);
      await click('.guard-options button:nth-child(2)');
      await assertCall(1, request, inspectLabel);
      await assertOpen(request, true);
      await finish(1, { ok: true, resolved: true });
      await assertClosed([request.requestId]);
    });
  }

  await check('Promise rejection is visible and the same modal can retry', async () => {
    const request = await reset('transport-retry');
    await click();
    await reject(0, 'GUARD_TRANSPORT_REJECTED');
    await assertOpen(request, false, 'GUARD_TRANSPORT_REJECTED');
    assert.deepEqual((await snapshot()).decisions, []);
    await click();
    await assertOpen(request, true);
    await assertCall(1, request);
    await finish(1, { ok: true, resolved: true });
    await assertClosed([request.requestId]);
  });

  await check('confirmed success cleans the modal and leaves the next request usable', async () => {
    const request = await reset('success-cleanup');
    await click();
    await assertOpen(request, true);
    assert.deepEqual((await snapshot()).decisions, []);
    await finish(0, { ok: true, resolved: true });
    await assertClosed([request.requestId]);
    const next = requestFor('after-success');
    await replace(next);
    await assertOpen(next);
    await click();
    await assertCall(1, next);
    await finish(1, { ok: true, resolved: true });
    await assertClosed([request.requestId, next.requestId]);
  });

  await check('a double click and pending controls submit only once', async () => {
    const request = await reset('deduplication');
    await click('.guard-options button:first-child', true);
    await assertOpen(request, true);
    await click('.guard-options button:nth-child(2)');
    await click('.approval-btn.deny');
    await evaluate('document.querySelector("[role=dialog]").dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }))');
    await settle();
    assert.equal((await snapshot()).calls.length, 1);
    await assertCall(0, request);
    assert.deepEqual((await snapshot()).decisions, []);
    await finish(0, { ok: true, resolved: true });
    await assertClosed([request.requestId]);
  });

  await check('cancel waits for backend confirmation and forwards the cancel label', async () => {
    const request = await reset('cancel-success');
    await click('.approval-btn.deny');
    await assertCall(0, request, '取消');
    await assertOpen(request, true);
    assert.deepEqual((await snapshot()).decisions, []);
    await finish(0, { ok: true, resolved: true });
    await assertClosed([request.requestId]);
  });

  await check('a rejected cancel preserves the request and can retry another choice', async () => {
    const request = await reset('cancel-failure');
    await click('.approval-btn.deny');
    await finish(0, { ok: false, resolved: false, reason: 'GUARD_CANCEL_REFUSED' });
    await assertOpen(request, false, 'GUARD_CANCEL_REFUSED');
    assert.deepEqual((await snapshot()).decisions, []);
    await click();
    await assertCall(1, request);
    await finish(1, { ok: true, resolved: true });
    await assertClosed([request.requestId]);
  });

  for (const outcome of ['not-ok', 'unresolved', 'reject']) {
    await check(`replacing a pending request isolates its late ${outcome} from the new pending modal`, async () => {
      const previous = await reset(`old-${outcome}`);
      await click();
      await assertCall(0, previous);
      const next = requestFor(`new-${outcome}`);
      await replace(next);
      await assertOpen(next);
      await click('.guard-options button:first-child', true);
      await assertCall(1, next);
      await assertOpen(next, true);
      if (outcome === 'reject') await reject(0, 'STALE_GUARD_REJECTION');
      else await finish(0, { ok: outcome === 'unresolved', resolved: false, reason: 'STALE_GUARD_FAILURE' });
      await assertOpen(next, true);
      assert.deepEqual((await snapshot()).decisions, []);
      assert.deepEqual((await snapshot()).pending, [1]);
      await click('.guard-options button:first-child', true);
      assert.equal((await snapshot()).calls.length, 2, 'a stale finally cannot unlock the new request');
      await finish(1, { ok: true, resolved: true });
      await assertClosed([next.requestId]);
    });
  }

  await check('same requestId across sessions isolates old rejection and pending cleanup', async () => {
    const previous = await reset('shared-request-id', 'old-session');
    await click();
    await assertCall(0, previous);
    const next = requestFor(previous.requestId, 'new-session');
    await replace(next);
    await assertOpen(next);
    await click('.guard-options button:first-child', true);
    await assertCall(1, next);
    await assertOpen(next, true);
    await reject(0, 'STALE_SESSION_REJECTION');
    await assertOpen(next, true);
    assert.deepEqual((await snapshot()).decisions, []);
    assert.deepEqual((await snapshot()).pending, [1]);
    await click();
    assert.equal((await snapshot()).calls.length, 2, 'the old session cannot unlock the replacement');
    await finish(1, { ok: true, resolved: true });
    await assertClosed([next.requestId]);
    assert.deepEqual((await snapshot()).decisionContexts, [{ requestId: next.requestId, sessionId: next.sessionId }]);
  });

  await check('same requestId across sessions keeps the replacement when the old session succeeds', async () => {
    const previous = await reset('shared-success-id', 'old-success-session');
    await click();
    const next = requestFor(previous.requestId, 'new-success-session');
    await replace(next);
    await assertOpen(next);
    await click();
    await assertCall(1, next);
    await finish(0, { ok: true, resolved: true });
    await assertOpen(next, true);
    assert.deepEqual((await snapshot()).decisionContexts, [{ requestId: previous.requestId, sessionId: previous.sessionId }]);
    await finish(1, { ok: true, resolved: true });
    await assertClosed([previous.requestId, next.requestId]);
    assert.deepEqual((await snapshot()).decisionContexts, [
      { requestId: previous.requestId, sessionId: previous.sessionId },
      { requestId: next.requestId, sessionId: next.sessionId },
    ]);
  });

  await check('an old success decides only its own request and keeps the replacement pending', async () => {
    const previous = await reset('old-success');
    await click();
    const next = requestFor('new-after-old-success');
    await replace(next);
    await click();
    await finish(0, { ok: true, resolved: true });
    await assertOpen(next, true);
    assert.deepEqual((await snapshot()).decisions, [previous.requestId]);
    assert.deepEqual((await snapshot()).pending, [1]);
    await finish(1, { ok: true, resolved: true });
    await assertClosed([previous.requestId, next.requestId]);
  });

  await check('replacing a failed request clears its error and enables the replacement', async () => {
    await reset('failed-before-replace');
    await click();
    await reject(0, 'GUARD_ERROR_TO_CLEAR');
    const next = requestFor('clean-after-replace');
    await replace(next);
    await assertOpen(next);
    await click();
    await assertCall(1, next);
    await finish(1, { ok: true, resolved: true });
    await assertClosed([next.requestId]);
  });

  await check('an older failure cannot overwrite the replacement error or block its retry', async () => {
    await reset('old-error-order');
    await click();
    const next = requestFor('new-error-order');
    await replace(next);
    await click();
    await reject(1, 'CURRENT_GUARD_ERROR');
    await assertOpen(next, false, 'CURRENT_GUARD_ERROR');
    await reject(0, 'STALE_GUARD_ERROR');
    await assertOpen(next, false, 'CURRENT_GUARD_ERROR');
    assert.deepEqual((await snapshot()).decisions, []);
    await click();
    await assertCall(2, next);
    await finish(2, { ok: true, resolved: true });
    await assertClosed([next.requestId]);
  });

  await check('clearing the request during a pending rejection leaves no modal or error', async () => {
    await reset('clear-while-pending');
    await click();
    await replace(null);
    await reject(0, 'GUARD_ERROR_AFTER_CLEAR');
    await assertClosed([]);
  });

  await check('a failed confirmation offers stop and keeps the modal if backend cancellation fails', async () => {
    const request = await reset('stop-after-failure');
    await evaluate('window.guardResponseReview.enableStop()');
    await click();
    await finish(0, { ok: false, resolved: false, reason: '确认已失效' });
    await evaluate('[...document.querySelectorAll(".approval-modal button")].find(button => button.textContent.trim() === "停止当前任务").click()');
    await settle();
    assert.deepEqual((await snapshot()).stops, [{ requestId: request.requestId, sessionId: request.sessionId }]);
    assert.equal(await evaluate('[...document.querySelectorAll(".approval-modal button")].every(button => button.disabled)'), true);
    await finish(10000, { ok: false, reason: '停止任务被拒绝' });
    assert.equal((await snapshot()).request.requestId, request.requestId);
    assert.equal(await evaluate('document.querySelector("[role=alert]").textContent'), '停止任务被拒绝');
  });
  await check('stopping an expired guard waits for one backend cancellation and then closes it', async () => {
    await reset('stop-acknowledged');
    await evaluate('window.guardResponseReview.enableStop()');
    await click();
    await finish(0, { ok: false, reason: '确认已失效' });
    await evaluate('(() => { const button = [...document.querySelectorAll(".approval-modal button")].find(item => item.textContent.trim() === "停止当前任务"); button.click(); button.click(); })()');
    await settle();
    assert.equal((await snapshot()).stops.length, 1);
    assert.equal(await evaluate('!!document.querySelector(".guard-options")'), true);
    await finish(10000, { ok: true });
    await assertClosed([]);
  });
  await check('a late stop rejection cannot contaminate a replacement session with the same request ID', async () => {
    const original = await reset('same-stop-id', 'session-before-stop');
    await evaluate('window.guardResponseReview.enableStop()');
    await click();
    await finish(0, { ok: false, reason: '确认失效' });
    await evaluate('[...document.querySelectorAll(".approval-modal button")].find(button => button.textContent.trim() === "停止当前任务").click()');
    await settle();
    const next = { ...original, sessionId: 'session-after-stop' };
    await replace(next);
    await reject(10000, 'OLD_STOP_REJECTED');
    await assertOpen(next);
    assert.equal((await snapshot()).stops.length, 1);
  });

  assert.equal(reviewWindow.isVisible(), false, 'the window was never shown');
  assert.equal(reviewWindow.isFocused(), false, 'the window was never activated');
  assert.equal(reports.length, 22, 'the complete controlled-response matrix ran');
  assert.equal(errors.length, 0, JSON.stringify(errors));
  assert.equal(reports.filter(report => !report.ok).length, 0, 'all controlled guard response checks pass');
}).catch(error => {
  fatalError = error.stack || String(error);
  console.error(fatalError);
}).finally(async () => {
  const failed = Boolean(fatalError) || errors.length > 0 || reports.some(report => !report.ok);
  try {
    if (failed && reviewWindow && !reviewWindow.isDestroyed()) {
      try { fs.writeFileSync(path.join(output, 'failure.png'), (await reviewWindow.webContents.capturePage()).toPNG()); }
      catch (error) { errors.push(`Failure capture: ${error.message}`); }
    }
    fs.writeFileSync(path.join(output, 'results.json'), JSON.stringify({
      kind: 'real-guard-modal-production-helper-controlled-response',
      component: 'src/components/GuardConfirmationModal.tsx',
      helper: 'src/lib/guardResponse.ts',
      executesCli: false,
      offscreen: true,
      show: false,
      profile,
      reports,
      errors,
      fatalError,
    }, null, 2));
    console.log(`Guard responses: ${reports.filter(report => report.ok).length}/${reports.length}; report: ${path.join(output, 'results.json')}`);
  } finally {
    if (reviewWindow && !reviewWindow.isDestroyed()) reviewWindow.destroy();
    try { await server?.close(); }
    finally { app.exit(failed ? 1 : 0); }
  }
});
