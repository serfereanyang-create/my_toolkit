'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { AgentBridge } = require('../electron/agent-bridge.cjs');

/**
 * Real Electron coverage for the settings -> bridge -> CLI delegation path.
 * The unit tests cover argv construction; this check proves the production IPC
 * write invalidates the live child and the next prompt starts a replacement
 * child with the newly saved value.
 */
module.exports = async function appDelegationChecks(context) {
  const { evaluate, click, waitFor, settle, check, reload, fixture } = context;
  const output = path.join(__dirname, '..', 'out', 'delegation-review');
  fs.mkdirSync(output, { recursive: true });
  const originalSettings = await evaluate('window.zcodeDesktop.settings.get()');
  const originalStart = AgentBridge.prototype.start;
  const starts = [];
  let sessionId = null;

  AgentBridge.prototype.start = function (...args) {
    starts.push({
      resumeSessionId: this.resumeSessionId,
      args: this.buildArgs(),
    });
    return originalStart.apply(this, args);
  };

  const writePrompt = async (value) => {
    await evaluate(`(() => {
      const field = document.querySelector('textarea[aria-label="输入任务或问题"]');
      if (!field) throw new Error('composer input missing');
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set.call(field, ${JSON.stringify(value)});
      field.dispatchEvent(new Event('input', { bubbles: true }));
    })()`);
    await settle();
    await click('button[aria-label="发送消息"]');
  };

  try {
    await evaluate(`window.zcodeDesktop.settings.set(${JSON.stringify({
      ...originalSettings,
      activeProviderId: 'mock',
      recentWorkspaces: [fixture],
      preferences: {
        ...originalSettings.preferences,
        theme: 'dark',
        delegation: 'balanced',
        'gen.turnNotify': 'never',
        'gen.permissionNotify': false,
      },
    })})`);
    await reload();
    await waitFor('!!document.querySelector(".rail-primary-new")', 'delegation review App');
    await waitFor('document.querySelector("button[aria-label=发送消息]")?.getAttribute("title") !== "正在恢复会话"', 'delegation startup restore');

    await check('Delegation setting reaches the first real CLI bridge', async () => {
      await click('.rail-primary-new');
      await waitFor('!!document.querySelector("textarea[aria-label=\\"输入任务或问题\\"]") && !document.querySelector(".rail-session.active[data-session-id]") && document.querySelectorAll(".msg-user-group").length === 0', 'delegation fresh composer');
      await writePrompt('DELEGATION_E2E_BALANCED');
      await waitFor('!!document.querySelector(".rail-session.active[data-session-id]")', 'balanced session binding');
      await waitFor('document.querySelectorAll(".msg-assistant").length >= 1 && !document.querySelector(".composer-stop")', 'balanced turn');
      sessionId = await evaluate('document.querySelector(".rail-session.active")?.dataset.sessionId');
      assert.ok(sessionId, 'the real bridge must bind a session');
      const first = starts.find((entry) => entry.args.includes('--delegation'));
      assert.ok(first, 'the real bridge must be observed starting with delegation');
      const at = first.args.indexOf('--delegation');
      assert.equal(first.args[at + 1], 'balanced');
    });

    await evaluate(`window.zcodeDesktop.settings.set({ preferences: { delegation: 'off' } })`);
    await new Promise((resolve) => setTimeout(resolve, 250));

    await check('Changing delegation invalidates the idle bridge and applies on the next prompt', async () => {
      await writePrompt('DELEGATION_E2E_OFF');
      await waitFor('document.querySelectorAll(".msg-user-group").length >= 2 && document.querySelectorAll(".msg-assistant").length >= 2 && !document.querySelector(".composer-stop")', 'off turn');
      for (let attempt = 0; attempt < 120 && starts.length < 2; attempt += 1) {
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      assert.ok(starts.length >= 2, 'replacement bridge must start after the saved setting');
      const replacement = starts.at(-1);
      const at = replacement.args.indexOf('--delegation');
      assert.ok(at >= 0, 'the replacement bridge must carry the saved delegation');
      assert.equal(replacement.args[at + 1], 'off');
      assert.equal(replacement.resumeSessionId, sessionId, 'the replacement must resume the same conversation');
      fs.writeFileSync(path.join(output, 'delegation-argv.json'), JSON.stringify({ starts, sessionId }, null, 2));
    });
  } finally {
    AgentBridge.prototype.start = originalStart;
    if (sessionId) await evaluate(`window.zcodeDesktop.agent.stopSession(${JSON.stringify(sessionId)})`).catch(() => undefined);
    await evaluate(`window.zcodeDesktop.settings.set(${JSON.stringify(originalSettings)})`).catch(() => undefined);
    await reload().catch(() => undefined);
  }
};
