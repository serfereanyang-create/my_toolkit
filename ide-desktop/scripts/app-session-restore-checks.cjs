'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { createServer } = require('node:http');
const { AgentBridge } = require('../electron/agent-bridge.cjs');

module.exports = async function sessionRestoreChecks({ evaluate, click, waitFor, settle, check, reload, capture, fixture }) {
  const output = path.join(__dirname, '..', 'out', 'session-restore-review');
  fs.mkdirSync(output, { recursive: true });
  const originalSettings = await evaluate('window.zcodeDesktop.settings.get()');
  const originalStart = AgentBridge.prototype.start;
  const requests = [];
  const reports = [];
  let sessionId;
  let armed = false;
  let releaseStart;
  let startCompletion;
  let failStart = false;
  const server = createServer((request, response) => {
    let body = '';
    request.on('data', chunk => { body += chunk.toString(); });
    request.on('end', () => {
      requests.push(JSON.parse(body).messages.filter(message => message.role === 'user').at(-1));
      response.writeHead(200, { 'content-type': 'text/event-stream' });
      response.end(`data: ${JSON.stringify({ choices: [{ delta: { content: `RESTORE_ACCEPTED_${requests.length}` } }] })}\n\ndata: [DONE]\n\n`);
    });
  });
  AgentBridge.prototype.start = function(...args) {
    if (armed && this.resumeSessionId === sessionId) {
      armed = false;
      const failure = failStart;
      failStart = false;
      startCompletion = new Promise(resolve => { releaseStart = resolve; }).then(() => {
        if (failure) throw new Error('Injected cold session startup failure');
        return originalStart.apply(this, args);
      });
      return startCompletion;
    }
    return originalStart.apply(this, args);
  };
  const writeDraft = async value => {
    await evaluate(`(() => { const field = document.querySelector('.composer-input-row textarea'); Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set.call(field, ${JSON.stringify(value)}); field.dispatchEvent(new Event('input', { bubbles: true })); })()`);
    await settle();
  };
  const record = async (name, action) => {
    const ok = await check(`RESTORE ${name}`, action);
    if (!ok) {
      const debug = await evaluate(`(() => {
        const send = document.querySelector('button[aria-label="发送消息"]');
        const field = document.querySelector('.composer-input-row textarea');
        return {
          model: document.querySelector('.composer-model-label')?.textContent ?? null,
          draft: field?.value ?? null,
        activeRailSession: document.querySelector('.rail-session.active')?.dataset.sessionId ?? null,
        activeRailCurrent: document.querySelector('.rail-convo[aria-current="page"]')?.closest('.rail-session')?.dataset.sessionId ?? null,
          sendDisabled: send?.disabled ?? null,
          sendBusy: send?.getAttribute('aria-busy') ?? null,
          sendTitle: send?.getAttribute('title') ?? null,
          restoring: document.querySelector('.composer')?.className ?? null,
          bodyTail: document.body.textContent?.slice(-800) ?? '',
        };
      })()`).catch((error) => ({ error: String(error?.message ?? error) }));
      console.log('RESTORE_DEBUG', JSON.stringify(debug));
    }
    reports.push({ name, ok });
    assert.equal(ok, true, name);
  };
  const openHeldSession = async (expectedDraft, failure = false) => {
    await click('.rail-primary-new');
    armed = true;
    failStart = failure;
    const selector = `[data-session-id="${sessionId}"] .rail-convo`;
    await waitFor(`!!document.querySelector(${JSON.stringify(selector)})`, 'restore conversation');
    await click(selector);
    for (let attempt = 0; attempt < 60 && !releaseStart; attempt += 1) await new Promise(resolve => setTimeout(resolve, 50));
    assert.equal(typeof releaseStart, 'function', 'cold start must reach the controlled delay');
    await waitFor(`document.querySelector(${JSON.stringify(selector)})?.getAttribute('aria-current') === 'page'`, 'loaded transcript before bridge startup');
    await waitFor(`document.querySelector('.composer-input-row textarea')?.value === ${JSON.stringify(expectedDraft)}`, 'preexisting session draft');
  };
  try {
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const provider = { id: 'session-restore-fixture', type: 'custom', label: 'Session restore fixture', apiFormat: 'openai-chat', baseUrl: `http://127.0.0.1:${server.address().port}`, model: 'fixture', models: [{ id: 'fixture' }] };
    await evaluate("window.zcodeDesktop.secrets.setApiKey('session-restore-fixture', 'test-only')");
    await evaluate(`window.zcodeDesktop.settings.set(${JSON.stringify({ ...originalSettings, activeProviderId: provider.id, providers: [...originalSettings.providers.filter(item => item.id !== provider.id), provider], recentWorkspaces: [fixture], preferences: { ...originalSettings.preferences, 'gen.turnNotify': 'never', 'gen.permissionNotify': false } })})`);
    await reload();
    await waitFor('!!document.querySelector(".rail-primary-new")', 'restore App');
    await waitFor(`window.zcodeDesktop.settings.get().then(settings => settings.activeProviderId === ${JSON.stringify(provider.id)})`, 'restore fixture provider');
    await click('.rail-primary-new');
    await waitFor('!!document.querySelector(".composer-input-row textarea")', 'restore seed composer');
    await writeDraft('RESTORE_SEED');
    await waitFor('document.querySelector(".composer-model-label")?.textContent === "fixture" && document.querySelector("button[aria-label=发送消息]")?.disabled === false', 'restore seed send ready');
    await click('button[aria-label="发送消息"]');
    await waitFor('document.body.textContent.includes("RESTORE_ACCEPTED_1") && !document.querySelector(".composer-stop")', 'seed turn');
    sessionId = await evaluate('document.querySelector(".rail-session.active")?.dataset.sessionId');
    assert.ok(sessionId);
    await writeDraft('RESTORE_PENDING_DRAFT');
    await evaluate(`window.zcodeDesktop.agent.stopSession(${JSON.stringify(sessionId)})`);
    await openHeldSession('RESTORE_PENDING_DRAFT');
    await record('loading disables sending while the restored draft stays editable', async () => {
      const control = await evaluate('(() => { const button = document.querySelector("button[aria-label=发送消息]"); return { disabled: button?.disabled, busy: button?.getAttribute("aria-busy"), title: button?.title }; })()');
      console.log('RESTORE_CONTROL', JSON.stringify(control));
      assert.equal(control.disabled, true);
      assert.equal(control.busy, 'true');
      assert.match(control.title, /恢复|切换/);
      await writeDraft('RESTORE_EDITED_DRAFT');
      await evaluate('document.querySelector(".composer-input-row textarea").dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }))');
      await settle();
      assert.equal(await evaluate('document.querySelector(".composer-input-row textarea").value'), 'RESTORE_EDITED_DRAFT');
      assert.equal(requests.length, 1);
      await capture('session-restoring');
    });
    await record('new conversation keyboard and command palette entries honor an in-progress restoration', async () => {
      await evaluate('window.dispatchEvent(new KeyboardEvent("keydown", { key: "n", ctrlKey: true, bubbles: true }))');
      await settle();
      assert.equal(await evaluate('document.querySelector(".rail-session.active")?.dataset.sessionId'), sessionId);
      assert.equal(await evaluate('document.querySelector(".composer-input-row textarea").value'), 'RESTORE_EDITED_DRAFT');
      await evaluate('window.dispatchEvent(new KeyboardEvent("keydown", { key: "p", ctrlKey: true, shiftKey: true, bubbles: true }))');
      await waitFor('!!document.querySelector(".cmd-overlay")', 'restoring command palette');
      await evaluate('[...document.querySelectorAll(".cmd-row")].find(node => node.textContent.includes("新建对话")).click()');
      await settle();
      assert.equal(await evaluate('document.querySelector(".rail-session.active")?.dataset.sessionId'), sessionId);
      assert.equal(await evaluate('document.querySelector(".composer-input-row textarea").value'), 'RESTORE_EDITED_DRAFT');
      assert.equal(requests.length, 1);
    });
    releaseStart();
    releaseStart = undefined;
    await record('a restored session sends its retained draft once after the bridge becomes ready', async () => {
      await waitFor('document.querySelector("button[aria-label=发送消息]")?.disabled === false', 'restored send ready');
      await click('button[aria-label="发送消息"]');
      await waitFor('document.body.textContent.includes("RESTORE_ACCEPTED_2") && !document.querySelector(".composer-stop")', 'resumed real CLI turn');
      assert.equal(requests.length, 2);
      assert.match(JSON.stringify(requests.at(-1)), /RESTORE_EDITED_DRAFT/);
      assert.equal(await evaluate('document.querySelector(".composer-input-row textarea").value'), '');
      await capture('session-restored-sent');
    });
    await writeDraft('RESTORE_FAILURE_DRAFT');
    await evaluate(`window.zcodeDesktop.agent.stopSession(${JSON.stringify(sessionId)})`);
    await openHeldSession('RESTORE_FAILURE_DRAFT', true);
    releaseStart();
    releaseStart = undefined;
    await record('a failed cold startup unlocks sending and retains the existing draft for a real retry', async () => {
      await waitFor('document.body.textContent.includes("Injected cold session startup failure") && document.querySelector("button[aria-label=发送消息]")?.disabled === false', 'failed restore releases send control');
      assert.equal(await evaluate('document.querySelector(".composer-input-row textarea").value'), 'RESTORE_FAILURE_DRAFT');
      assert.equal(requests.length, 2);
      await click('button[aria-label="发送消息"]');
      await waitFor('document.body.textContent.includes("RESTORE_ACCEPTED_3") && !document.querySelector(".composer-stop")', 'actual retry after cold start failure');
      assert.equal(requests.length, 3);
      assert.match(JSON.stringify(requests.at(-1)), /RESTORE_FAILURE_DRAFT/);
      assert.equal(await evaluate('document.querySelector(".composer-input-row textarea").value'), '');
      await capture('session-restore-failure-retried');
    });
  } finally {
    if (releaseStart) releaseStart();
    await startCompletion?.catch(() => undefined);
    AgentBridge.prototype.start = originalStart;
    if (sessionId) await evaluate(`window.zcodeDesktop.agent.stopSession(${JSON.stringify(sessionId)})`).catch(() => undefined);
    await evaluate(`window.zcodeDesktop.settings.set(${JSON.stringify(originalSettings)})`).catch(() => undefined);
    await reload().catch(() => undefined);
    server.closeAllConnections();
    if (server.listening) await new Promise(resolve => server.close(resolve));
    const file = process.argv.includes('--restore-baseline') ? 'baseline.json' : 'production.json';
    fs.writeFileSync(path.join(output, file), JSON.stringify({ passed: reports.length === 4 && reports.every(item => item.ok), reports, modelRequests: requests.length, sessionId, controlledColdStartDelay: true, actualCLI: true }, null, 2));
  }
};
