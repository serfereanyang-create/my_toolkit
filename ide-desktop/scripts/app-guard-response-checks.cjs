'use strict';
require('./lib/probe-guard.cjs');
const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert/strict');
const sharp = require('sharp');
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
      assert.equal(await evaluate('!!document.querySelector("#guard-confirm-safety")'), true);
      assert.match(await evaluate('document.querySelector("#guard-confirm-safety")?.textContent || ""'), /网页、文件和工具输出/);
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
      const renderedState = await evaluate(`(() => {
        const alert = document.querySelector('.approval-modal [role=alert]');
        const rect = alert.getBoundingClientRect();
        return { text: alert.textContent, color: getComputedStyle(alert).color, rect: { x: rect.x, y: rect.y, width: rect.width, height: rect.height }, viewport: { width: innerWidth, height: innerHeight } };
      })()`);
      let observation;
      const acceptFrame = async (image) => {
        const encoded = image.toPNG();
        const { width, height } = await sharp(encoded).metadata();
        const size = { width, height };
        const scaleX = size.width / renderedState.viewport.width;
        const scaleY = size.height / renderedState.viewport.height;
        const crop = { left: Math.max(0, Math.floor(renderedState.rect.x * scaleX)), top: Math.max(0, Math.floor(renderedState.rect.y * scaleY)), width: Math.max(1, Math.floor(renderedState.rect.width * scaleX)), height: Math.max(1, Math.floor(renderedState.rect.height * scaleY)) };
        const pixels = await sharp(encoded).extract(crop).removeAlpha().raw().toBuffer();
        const expected = renderedState.color.match(/[\d.]+/g).slice(0, 3).map(Number);
        let matchingPixels = 0;
        for (let offset = 0; offset < pixels.length; offset += 3) {
          if (expected.every((channel, index) => Math.abs(pixels[offset + index] - channel) < 30)) matchingPixels += 1;
        }
        observation = { ...renderedState, crop, imageSize: size, matchingPixels, expectedColor: expected };
        return matchingPixels > 10;
      };
      await capture('guard-broker-expired-response', { acceptFrame });
      fs.writeFileSync(path.join(output, 'error-frame-observation.json'), JSON.stringify(observation, null, 2));
      assert.ok(observation.matchingPixels > 10, `The screenshot must contain the current error text colour, found ${observation.matchingPixels} matching pixels`);
      await evaluate('[...document.querySelectorAll(".approval-modal button")].find(button => button.textContent.trim() === "停止当前任务").click()');
      await waitFor('!document.querySelector(".guard-options")', 'expired task cancelled through its popup');
      await waitFor('window.guardResponseEvents.some(event => event.type === "turn_done" && event.status === "cancelled")', 'backend cancellation completion');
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
