'use strict';
require('./lib/probe-guard.cjs');
const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert/strict');
const { AgentBridge } = require('../electron/agent-bridge.cjs');

module.exports = async function runGuardChecks(context) {
  const { evaluate, click, waitFor, settle, capture, check } = context;
  const output = path.join(__dirname, '..', 'out', 'guard-response-review');
  fs.mkdirSync(output, { recursive: true });
  const originalArgs = AgentBridge.prototype.buildArgs;
  const originalStart = AgentBridge.prototype.start;
  AgentBridge.prototype.buildArgs = function() { return [path.join(__dirname, 'guard-broker-child.cjs'), this.cliRoot]; };
  AgentBridge.prototype.start = function() { this.guardResponseTimeoutMs = 180; return originalStart.call(this); };
  const events = [];
  await evaluate('window.guardResponseEvents = []; window.guardResponseUnsubscribe = window.zcodeDesktop.agent.onEvent(event => window.guardResponseEvents.push(event)); undefined');
  const field = 'textarea[aria-label="输入任务或问题"]';
  let sessionId;
  async function submit(text) {
    await evaluate(`(() => {
      const field = document.querySelector(${JSON.stringify(field)});
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set.call(field, ${JSON.stringify(text)});
      field.dispatchEvent(new Event('input', { bubbles: true }));
    })()`);
    await settle();
    await click('button[aria-label="发送消息"]');
    await waitFor('!!document.querySelector(".guard-options")', 'guard broker popup');
    sessionId = await evaluate('window.guardResponseEvents.filter(event => event.type === "bridge_ready").at(-1)?.sessionId');
    assert.ok(sessionId);
  }
  try {
    await click('.rail-primary-new');
    await waitFor(`!!document.querySelector(${JSON.stringify(field)})`, 'guard fixture composer');
    const answered = await check('GUARD Production App waits for the child broker acknowledgement and sends once', async () => {
      await submit('ACKNOWLEDGED_GUARD_FIXTURE');
      await evaluate('(() => { const button = document.querySelector(".guard-options button"); button.click(); button.click(); })()');
      assert.equal(await evaluate('document.querySelector(".guard-options button")?.disabled'), true);
      await waitFor('document.body.textContent.includes("GUARD_FIXTURE_RESOLVED:继续:responses=1")', 'real broker response');
      await waitFor('!document.querySelector(".guard-options")', 'guard retired after acknowledgement');
    });
    assert.equal(answered, true, 'guard acknowledgement gate');
    await check('GUARD An expired broker response preserves the production popup and actionable reason', async () => {
      await submit('EXPIRED_GUARD_FIXTURE');
      await waitFor('window.guardResponseEvents.some(event => event.message === "EXPIRED_GUARD_FIXTURE_READY")', 'broker expiry');
      await click('.guard-options button');
      await waitFor('!!document.querySelector(".approval-modal [role=alert]")', 'rejected response reason');
      assert.match(await evaluate('document.querySelector(".approval-modal [role=alert]").textContent'), /未确认|超时|失效/);
      assert.equal(await evaluate('!!document.querySelector(".guard-options")'), true);
      assert.equal(await evaluate('document.querySelector(".guard-options button").disabled'), false);
      await capture('guard-broker-expired-response');
      await evaluate(`window.zcodeDesktop.agent.stopSession(${JSON.stringify(sessionId)})`);
      await waitFor('!document.querySelector(".guard-options")', 'expired process stopped');
    });
    await check('GUARD Stale unknown requests return an explicit rejection through production IPC', async () => {
      const result = await evaluate('window.zcodeDesktop.agent.guardConfirmation("unknown_guard", "继续", "unknown_session")');
      assert.equal(result.ok, false);
      assert.equal(result.resolved, false);
      assert.match(result.reason, /未启动|失效/);
    });
  } finally {
    events.push(...await evaluate('window.guardResponseEvents || []').catch(() => []));
    if (sessionId) await evaluate(`window.zcodeDesktop.agent.stopSession(${JSON.stringify(sessionId)})`).catch(() => undefined);
    await evaluate('window.guardResponseUnsubscribe?.(); undefined').catch(() => undefined);
    AgentBridge.prototype.buildArgs = originalArgs;
    AgentBridge.prototype.start = originalStart;
    fs.writeFileSync(path.join(output, 'production-events.json'), JSON.stringify(events, null, 2));
  }
};
