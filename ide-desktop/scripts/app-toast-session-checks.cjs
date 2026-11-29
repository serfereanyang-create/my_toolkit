'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { fileURLToPath } = require('node:url');

module.exports = async function runToastSessionChecks(context) {
  const { appWindow, evaluate, click, waitFor, settle, check, fixture, ownedDirectory, moveMouse } = context;
  const { app } = require('electron');
  const canonical = value => fs.realpathSync.native(value).toLowerCase();
  const reviewRoot = path.resolve(__dirname, '..', 'out', 'app-review');
  const assertOwned = (actual, expected) => {
    assert.equal(canonical(actual), canonical(expected), 'toast checks require the app-smoke isolated directories');
    assert.equal(JSON.parse(fs.readFileSync(path.join(actual, '.app-review-owned.json'), 'utf8')).owner, 'yoycode-app-review-v1');
  };
  assertOwned(fixture, path.join(reviewRoot, 'fixture'));
  assertOwned(app.getPath('userData'), path.join(reviewRoot, 'profile'));
  assert.equal(canonical(app.getPath('sessionData')), canonical(path.join(reviewRoot, 'profile', 'chromium')));
  assert.equal(await evaluate('typeof window.zcodeDesktop?.agent?.prompt'), 'function', 'the app-smoke window must expose the real preload bridge');
  assert.equal(canonical(fileURLToPath(appWindow.webContents.getURL())), canonical(path.resolve(__dirname, '..', 'dist', 'index.html')));
  const settings = await evaluate('window.zcodeDesktop.settings.get()');
  assert.equal(settings.providers.find(provider => provider.id === settings.activeProviderId)?.type, 'mock', 'toast checks require the built-in offline mock provider');
  assert.equal(canonical(await evaluate('document.querySelector(".rail-workspace")?.title')), canonical(fixture), 'the active workspace must be the owned fixture');
  assert.equal(typeof moveMouse, 'function');

  const output = ownedDirectory('toast-session-review');
  assertOwned(output, path.join(reviewRoot, 'toast-session-review'));
  const { AgentBridge } = require('../electron/agent-bridge.cjs');
  const originalPrompt = AgentBridge.prototype.prompt;
  const originalStart = AgentBridge.prototype.start;
  const token = randomUUID().replaceAll('-', '');
  const marker = `TOAST_SESSION_${token}`;
  const rendererKey = `__toastSessionCheck_${token}`;
  const rendererState = `window[${JSON.stringify(rendererKey)}]`;
  const sessions = new Set();
  const listeners = new Map();
  const attempts = [];
  const bridgeEvents = [];
  const reports = [];
  const cleanupErrors = [];
  const evidence = {
    provider: 'mock',
    realPreloadAndIPC: true,
    remoteModelValidated: false,
    injections: [
      'Failed turn_done reminders are sent by the main process through the real agent.event channel.',
      'One AgentBridge.prompt call rejects before the original method sends anything to the CLI.',
      'One cold AgentBridge.start waits at an explicit gate before calling the original method.',
    ],
    coverage: ['cross-session retry routing', 'same reminder survives an injected send rejection', 'no send during a held session switch, followed by explicit retry'],
    excluded: ['real remote model or network failures', 'busy queue ordering', 'failed session loading', 'uncommitted React state timing'],
    attempts, bridgeEvents, reports, cleanupErrors,
  };
  let activeCase = 'setup';
  let rejectNextRetry = false;
  let hold;
  let seeding = false;
  let failure;

  const bounded = async (promise, name, timeoutMs = 15000) => {
    let timeout;
    try {
      return await Promise.race([promise, new Promise((_, reject) => {
        timeout = setTimeout(() => reject(new Error(`Timed out waiting for ${name}`)), timeoutMs);
      })]);
    } finally { clearTimeout(timeout); }
  };
  const observe = bridge => {
    if (listeners.has(bridge)) return;
    const listener = event => {
      if (!['bridge_ready', 'turn_start', 'turn_done', 'error', 'agent_offline', 'tool_call'].includes(event.type)) return;
      const sessionId = event.sessionId || bridge.sessionId;
      if (seeding && event.type === 'bridge_ready' && sessionId) sessions.add(sessionId);
      bridgeEvents.push({ type: event.type, sessionId, status: event.status, message: event.message, reason: event.reason, case: activeCase });
    };
    listeners.set(bridge, listener);
    bridge.on('event', listener);
  };
  const isFixtureBridge = bridge => canonical(bridge.workspaceRoot) === canonical(fixture);
  const observedStart = function(...args) {
    if (seeding || (hold && this.resumeSessionId === hold.sessionId)) {
      assert.equal(isFixtureBridge(this), true, 'never start a toast fixture session in another workspace');
      assert.equal(this.provider, 'mock', 'never start a remote provider in toast checks');
      observe(this);
    }
    if (hold?.armed && this.resumeSessionId === hold.sessionId && isFixtureBridge(this)) {
      hold.armed = false;
      hold.entered = true;
      hold.completion = new Promise(resolve => { hold.release = resolve; }).then(() => originalStart.apply(this, args));
      hold.completion.catch(() => undefined);
      hold.started();
      return hold.completion;
    }
    return originalStart.apply(this, args);
  };
  const observedPrompt = async function(text, ...args) {
    if (!String(text).startsWith(marker) && !(text === '/retry' && isFixtureBridge(this))) return originalPrompt.call(this, text, ...args);
    const attempt = { case: activeCase, text, sessionId: this.sessionId, workspaceRoot: this.workspaceRoot, provider: this.provider, originalCalled: false, accepted: false, injectedRejection: false };
    attempts.push(attempt);
    try {
      assert.equal(isFixtureBridge(this), true);
      assert.equal(this.provider, 'mock');
      assert.ok(this.sessionId, 'the actual AgentBridge must have an assigned session');
      if (String(text).startsWith(marker)) sessions.add(this.sessionId);
      else assert.equal(sessions.has(this.sessionId), true, 'retry must not reach a preexisting harness session');
      observe(this);
      if (text === '/retry' && rejectNextRetry) {
        rejectNextRetry = false;
        attempt.injectedRejection = true;
        throw new Error(`Injected toast delivery rejection ${token}`);
      }
      attempt.originalCalled = true;
      const result = await originalPrompt.call(this, text, ...args);
      attempt.accepted = true;
      return result;
    } catch (error) {
      attempt.error = error.stack || String(error);
      throw error;
    }
  };
  const selected = () => evaluate('document.querySelector(".rail-session.active")?.dataset.sessionId');
  const readyExpression = '!document.querySelector(".composer-stop") && !!document.querySelector(".composer-input-row textarea") && document.querySelector(\'button[aria-label="发送消息"]\')?.getAttribute("aria-busy") !== "true"';
  const openSession = async sessionId => {
    const selector = `[data-session-id="${sessionId}"] .rail-convo`;
    await waitFor(`!!document.querySelector(${JSON.stringify(selector)})`, 'toast fixture conversation in the real Rail');
    await click(selector);
    await waitFor(`document.querySelector(${JSON.stringify(selector)})?.getAttribute('aria-current') === 'page' && ${readyExpression}`, 'toast fixture session switch completes');
    assert.equal(await selected(), sessionId);
  };
  const clearToasts = async () => {
    await evaluate('[...document.querySelectorAll(".toast-close")].forEach(button => button.click())');
    await settle();
  };
  const turnCheckpoint = async () => ({ renderer: await evaluate(`${rendererState}.events.length`), bridge: bridgeEvents.length });
  const waitForTurn = async (sessionId, checkpoint) => {
    const events = `${rendererState}.events.slice(${checkpoint.renderer}).filter(event => event.type === 'turn_done' && event.sessionId === ${JSON.stringify(sessionId)} && !event.toastSessionCheckInjected)`;
    await waitFor(`${events}.length > 0 && ${readyExpression}`, 'real mock CLI completion over agent.event');
    const completed = await evaluate(events);
    assert.equal(completed.length, 1, 'one actual renderer completion per accepted retry');
    assert.equal(completed[0].status, 'ok');
    const actual = bridgeEvents.slice(checkpoint.bridge).filter(event => event.sessionId === sessionId && event.type === 'turn_done');
    assert.equal(actual.length, 1, 'the original AgentBridge must emit the same completion');
    assert.equal(actual[0].status, 'ok');
    assert.equal(bridgeEvents.slice(checkpoint.bridge).some(event => event.type === 'tool_call'), false, 'seed and retry must stay free of tools');
  };
  const seedSession = async suffix => {
    await click('.rail-primary-new');
    await waitFor(readyExpression, 'new toast fixture composer');
    assert.equal(await evaluate('document.querySelectorAll(".file-attachment-card, .mention-chip").length'), 0, 'fixture seeds must not inherit attachments or references');
    const queue = await evaluate(`window.zcodeDesktop.messageQueue.load(${JSON.stringify(fixture)})`);
    assert.equal(queue.messages.some(message => !message.sessionId), false, 'a new conversation must not inherit a pending queue');
    const text = `${marker}_${suffix}`;
    await evaluate(`(() => {
      const field = document.querySelector('.composer-input-row textarea');
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set.call(field, ${JSON.stringify(text)});
      field.dispatchEvent(new Event('input', { bubbles: true }));
    })()`);
    await settle();
    const checkpoint = await turnCheckpoint();
    seeding = true;
    try {
      await click('button[aria-label="发送消息"]');
      await waitFor(`${rendererState}.events.some(event => event.type === 'bridge_ready' && event.sessionId && !event.toastSessionCheckInjected) && ${readyExpression}`, 'seed session finishes startup and turn');
      const attempt = attempts.find(item => item.text === text);
      assert.ok(attempt, 'the seed must traverse the real preload and agent.prompt IPC');
      assert.equal(attempt.accepted, true);
      await waitForTurn(attempt.sessionId, checkpoint);
      await waitFor(`!!document.querySelector(${JSON.stringify(`[data-session-id="${attempt.sessionId}"] .rail-convo`)})`, 'seed session persisted and listed');
      const record = await evaluate(`window.zcodeDesktop.sessions.load(${JSON.stringify(attempt.sessionId)})`);
      assert.equal(record.id, attempt.sessionId);
      assert.equal(await selected(), attempt.sessionId);
      return attempt.sessionId;
    } finally { seeding = false; }
  };
  const injectReminder = async (sessionId, name) => {
    const reason = `${marker}_${name}`;
    appWindow.webContents.send('agent.event', { type: 'turn_done', status: 'error', reason, sessionId, workspaceRoot: fixture, toastSessionCheckInjected: token });
    await waitFor(`[...document.querySelectorAll('.toast')].some(toast => toast.querySelector('.toast-body')?.textContent === ${JSON.stringify(reason)} && toast.querySelector('.toast-retry'))`, 'injected reminder received through the real preload');
    await evaluate(`(() => {
      const toast = [...document.querySelectorAll('.toast')].find(item => item.querySelector('.toast-body')?.textContent === ${JSON.stringify(reason)});
      toast.dataset.toastSessionCheck = ${JSON.stringify(`${token}_${name}`)};
    })()`);
    return `[data-toast-session-check="${token}_${name}"]`;
  };
  const assertRetained = async selector => {
    await waitFor(`document.querySelector(${JSON.stringify(`${selector} .toast-retry`)})?.disabled === false && [...document.querySelectorAll('.toast-title')].some(title => title.textContent === '重试未发送')`, 'same reminder is enabled after refused delivery');
    assert.equal(await evaluate(`document.querySelector(${JSON.stringify(`${selector} .toast-main`)})?.disabled`), false);
  };
  const assertRoutes = (offset, expectedSession, outcomes) => {
    const observed = attempts.slice(offset);
    assert.equal(observed.length, outcomes.length, 'no extra or delayed prompt may be sent');
    assert.deepEqual(observed.map(item => item.sessionId), outcomes.map(() => expectedSession), 'retry must use the reminder session rather than the previously visible session');
    assert.deepEqual(observed.map(item => item.text), outcomes.map(() => '/retry'));
    assert.deepEqual(observed.map(item => item.accepted), outcomes);
  };
  const record = async (name, action) => {
    activeCase = name;
    let errorDetail;
    const ok = await check(`TOAST ${name}`, async () => {
      try { await action(); }
      catch (error) { errorDetail = error.stack || String(error); throw error; }
    });
    reports.push({ name, ok, error: errorDetail });
    assert.equal(ok, true, `toast integration gate: ${name}`);
  };

  try {
    await evaluate(`(() => {
      const state = { events: [] };
      state.unsubscribe = window.zcodeDesktop.agent.onEvent(event => {
        if (['bridge_ready', 'turn_start', 'turn_done', 'error', 'agent_offline'].includes(event.type)) {
          state.events.push({ type: event.type, sessionId: event.sessionId, status: event.status, reason: event.reason, message: event.message, toastSessionCheckInjected: event.toastSessionCheckInjected });
        }
      });
      ${rendererState} = state;
    })()`);
    AgentBridge.prototype.start = observedStart;
    AgentBridge.prototype.prompt = observedPrompt;
    await clearToasts();
    const first = await seedSession('A');
    const second = await seedSession('B');
    assert.notEqual(first, second);
    evidence.sessionIds = { first, second };

    await record('a background reminder retries its own session through the real agent.prompt IPC', async () => {
      await openSession(first);
      await clearToasts();
      const toast = await injectReminder(second, 'ROUTE');
      assert.equal(await selected(), first, 'the reminder starts in a background conversation');
      const offset = attempts.length;
      const checkpoint = await turnCheckpoint();
      await click(`${toast} .toast-retry`);
      await waitForTurn(second, checkpoint);
      assertRoutes(offset, second, [true]);
      assert.equal(await selected(), second);
      assert.equal(await evaluate(`!!document.querySelector(${JSON.stringify(toast)})`), false, 'an accepted retry dismisses its reminder');
    });

    await record('an injected IPC delivery rejection preserves the same reminder for a second explicit retry', async () => {
      await openSession(first);
      await clearToasts();
      const toast = await injectReminder(second, 'REJECT');
      const offset = attempts.length;
      const checkpoint = await turnCheckpoint();
      rejectNextRetry = true;
      await click(`${toast} .toast-retry`);
      await assertRetained(toast);
      assertRoutes(offset, second, [false]);
      assert.equal(attempts[offset].injectedRejection, true);
      assert.equal(attempts[offset].originalCalled, false, 'the injected rejection must happen before CLI delivery');
      assert.equal(bridgeEvents.slice(checkpoint.bridge).some(event => event.type === 'turn_start' || event.type === 'turn_done'), false, 'a rejected prompt must not start a real CLI turn');
      assert.equal(await selected(), second);
      const acceptedCheckpoint = await turnCheckpoint();
      await click(`${toast} .toast-retry`);
      await waitForTurn(second, acceptedCheckpoint);
      assertRoutes(offset, second, [false, true]);
      assert.equal(attempts[offset + 1].originalCalled, true);
      assert.equal(await evaluate(`!!document.querySelector(${JSON.stringify(toast)})`), false);
    });

    await record('a held session switch sends nothing until the retained reminder is explicitly retried', async () => {
      await openSession(first);
      assert.equal((await evaluate(`window.zcodeDesktop.agent.stopSession(${JSON.stringify(second)})`)).ok, true);
      hold = { sessionId: second, armed: true, entered: false, released: false };
      const started = new Promise(resolve => { hold.started = resolve; });
      await click(`[data-session-id="${second}"] .rail-convo`);
      await bounded(started, 'the injected cold-start gate', 5000);
      await waitFor('document.querySelector(\'button[aria-label="发送消息"]\')?.getAttribute("aria-busy") === "true"', 'session switching is visibly pending');
      assert.equal(hold.entered, true);
      assert.equal(await selected(), second);
      await clearToasts();
      const toast = await injectReminder(first, 'SWITCH');
      const offset = attempts.length;
      await click(`${toast} .toast-retry`);
      await assertRetained(toast);
      assert.equal(hold.released, false, 'the refusal must be observed while startup is still gated');
      assert.equal(attempts.length, offset, 'no bridge may receive a prompt while switching');
      const queue = await evaluate(`window.zcodeDesktop.messageQueue.load(${JSON.stringify(fixture)})`);
      assert.equal(queue.messages.some(message => sessions.has(message.sessionId) && message.text === '/retry'), false, 'a refused retry must not be silently queued');
      await moveMouse({ x: 1, y: 1 });
      await moveMouse(await evaluate(`(() => { const bounds = document.querySelector(${JSON.stringify(toast)}).getBoundingClientRect(); return { x: bounds.left + bounds.width / 2, y: bounds.top + bounds.height / 2 }; })()`));
      hold.released = true;
      hold.release();
      await bounded(hold.completion, 'the original cold session startup');
      await waitFor(readyExpression, 'held session switch completes');
      assert.equal(await selected(), second);
      assert.equal(attempts.length, offset, 'finishing a switch must not replay a refused action automatically');
      assert.equal(await evaluate(`document.querySelector(${JSON.stringify(`${toast} .toast-retry`)})?.disabled`), false);
      const checkpoint = await turnCheckpoint();
      await click(`${toast} .toast-retry`);
      await waitForTurn(first, checkpoint);
      assertRoutes(offset, first, [true]);
      assert.equal(await selected(), first);
      assert.equal(await evaluate(`!!document.querySelector(${JSON.stringify(toast)})`), false);
    });
    assert.equal(reports.length, 3);
  } catch (error) {
    failure = error;
    evidence.error = error.stack || String(error);
    throw error;
  } finally {
    rejectNextRetry = false;
    AgentBridge.prototype.prompt = originalPrompt;
    AgentBridge.prototype.start = originalStart;
    if (hold) {
      hold.armed = false;
      hold.released = true;
      hold.release?.();
      if (hold.completion) await bounded(hold.completion, 'released startup during cleanup').catch(error => cleanupErrors.push(error.stack || String(error)));
    }
    for (const sessionId of sessions) {
      await bounded(evaluate(`window.zcodeDesktop.agent.stopSession(${JSON.stringify(sessionId)})`), 'owned toast session shutdown').catch(error => cleanupErrors.push(error.stack || String(error)));
    }
    for (const [bridge, listener] of listeners) {
      if (bridge.child) await bounded(bridge.dispose(), 'pending toast bridge shutdown').catch(error => cleanupErrors.push(error.stack || String(error)));
      bridge.removeListener('event', listener);
    }
    await evaluate(`(() => {
      const state = ${rendererState};
      if (!state) return null;
      state.unsubscribe();
      const events = state.events;
      delete ${rendererState};
      document.querySelectorAll('[data-toast-session-check]').forEach(toast => {
        if (toast.dataset.toastSessionCheck.startsWith(${JSON.stringify(token)})) {
          toast.querySelector('.toast-close')?.click();
          delete toast.dataset.toastSessionCheck;
        }
      });
      return events;
    })()`).then(events => { evidence.rendererEvents = events; }).catch(error => cleanupErrors.push(error.stack || String(error)));
    evidence.passed = reports.length === 3 && reports.every(item => item.ok) && !failure && cleanupErrors.length === 0;
    evidence.injectionsObserved = { rejectedPrompts: attempts.filter(item => item.injectedRejection).length, coldStartGateEntered: hold?.entered === true };
    fs.writeFileSync(path.join(output, 'evidence.json'), JSON.stringify(evidence, null, 2));
    if (cleanupErrors.length && !failure) throw new Error(`Toast integration cleanup failed; see ${path.join(output, 'evidence.json')}`);
  }
  return evidence;
};
