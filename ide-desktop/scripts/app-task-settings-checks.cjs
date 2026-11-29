'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { AgentBridge } = require('../electron/agent-bridge.cjs');

/**
 * Production check for the General settings task execution mode. It drives the
 * visible segmented control, persists through real IPC, and verifies the
 * replacement CLI bridge receives or omits --confirm-plan accordingly.
 */
module.exports = async function appTaskSettingsChecks(context) {
  const { evaluate, click, waitFor, settle, check, reload, fixture } = context;
  const output = path.join(__dirname, '..', 'out', 'task-settings-review');
  fs.mkdirSync(output, { recursive: true });
  const originalSettings = await evaluate('window.zcodeDesktop.settings.get()');
  const originalStart = AgentBridge.prototype.start;
  const starts = [];
  let sessionId = null;

  AgentBridge.prototype.start = function (...args) {
    starts.push({ resumeSessionId: this.resumeSessionId, args: this.buildArgs() });
    return originalStart.apply(this, args);
  };

  const selectMode = async (value, label) => {
    await evaluate(`(() => {
      const row = [...document.querySelectorAll('.setting-row')].find(node => node.querySelector('.setting-row-title')?.textContent.trim() === '任务执行方式');
      if (!row) throw new Error('任务执行方式控件不存在');
      const button = [...row.querySelectorAll('button[role="tab"]')].find(node => node.textContent.trim() === ${JSON.stringify(label)});
      if (!button) throw new Error('任务执行方式选项不存在：' + ${JSON.stringify(label)});
      button.click();
    })()`);
    await settle();
    await waitFor(`window.zcodeDesktop.settings.get().then(settings => settings.preferences?.taskExecutionMode === ${JSON.stringify(value)})`, `task execution mode ${value} persisted`);
  };

  const send = async (value) => {
    await evaluate(`(() => {
      const field = document.querySelector('textarea[aria-label="输入任务或问题"]');
      if (!field) throw new Error('composer input missing');
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set.call(field, ${JSON.stringify(value)});
      field.dispatchEvent(new Event('input', { bubbles: true }));
    })()`);
    await settle();
    await click('button[aria-label="发送消息"]');
    // Seeing the user's text is only the optimistic renderer update. The
    // bridge may still be starting at that point, so reading AgentBridge's
    // argv here can observe a previous child. Wait for the real session bind,
    // one assistant response, and an idle composer before inspecting argv.
    await waitFor(
      `document.body.textContent.includes(${JSON.stringify(value)}) && document.querySelector('.rail-session.active[data-session-id]') && document.querySelectorAll('.msg-assistant').length >= 1 && !document.querySelector('.composer-stop')`,
      `${value} turn`,
    );
  };

  try {
    await evaluate(`window.zcodeDesktop.settings.set(${JSON.stringify({
      ...originalSettings,
      activeProviderId: 'mock',
      recentWorkspaces: [fixture],
      preferences: { ...originalSettings.preferences, theme: 'dark', taskExecutionMode: 'plan', 'gen.turnNotify': 'never', 'gen.permissionNotify': false },
    })})`);
    await reload();
    await waitFor('!!document.querySelector(".rail-primary-new")', 'task settings App');
    await waitFor('!document.querySelector("button[aria-label=发送消息]") || document.querySelector("button[aria-label=发送消息]")?.getAttribute("title") !== "正在恢复会话"', 'task settings startup restore');
    await click('.rail-settings');
    await waitFor('!!document.querySelector(".settings-view")', 'settings page');

    await check('Task execution mode is a real settings control', async () => {
      const row = await evaluate(`(() => {
        const node = [...document.querySelectorAll('.setting-row')].find(item => item.querySelector('.setting-row-title')?.textContent.trim() === '任务执行方式');
        return { present: Boolean(node), options: [...(node?.querySelectorAll('button[role="tab"]') ?? [])].map(item => item.textContent.trim()) };
      })()`);
      assert.equal(row.present, true);
      assert.deepEqual(row.options, ['先确认计划', '自动执行']);
      await selectMode('auto', '自动执行');
    });

    await click('.back-button');
    await waitFor('!!document.querySelector(".rail-primary-new")', 'chat page after task mode change');
    await click('.rail-primary-new');
    await waitFor('!!document.querySelector("textarea[aria-label=\\"输入任务或问题\\"]") && !document.querySelector(".rail-session.active[data-session-id]") && document.querySelectorAll(".msg-user-group").length === 0', 'auto execution composer');
    await send('TASK_MODE_E2E_AUTO');
    sessionId = await evaluate('document.querySelector(".rail-session.active")?.dataset.sessionId');
    assert.ok(sessionId);
    const autoStart = starts.at(-1);
    assert.equal(autoStart.args.includes('--confirm-plan'), true, 'auto mode must pass --confirm-plan');

    await click('.rail-settings');
    await waitFor('!!document.querySelector(".settings-view")', 'settings page after auto turn');
    await selectMode('plan', '先确认计划');
    await click('.back-button');
    await waitFor('!!document.querySelector("textarea[aria-label=\\"输入任务或问题\\"]")', 'plan execution composer');
    await send('TASK_MODE_E2E_PLAN');
    const planStart = starts.at(-1);
    assert.equal(planStart.args.includes('--confirm-plan'), false, 'plan mode must omit --confirm-plan');
    assert.equal(planStart.resumeSessionId, sessionId, 'mode change must resume the same conversation');
    fs.writeFileSync(path.join(output, 'task-execution-argv.json'), JSON.stringify({ starts, sessionId }, null, 2));
  } finally {
    AgentBridge.prototype.start = originalStart;
    if (sessionId) await evaluate(`window.zcodeDesktop.agent.stopSession(${JSON.stringify(sessionId)})`).catch(() => undefined);
    await evaluate(`window.zcodeDesktop.settings.set(${JSON.stringify(originalSettings)})`).catch(() => undefined);
    await reload().catch(() => undefined);
  }
};
