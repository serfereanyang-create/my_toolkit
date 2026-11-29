'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

module.exports = async function runtimeWarningChecks(context) {
  const { evaluate, waitFor, click, check, capture, fixture, reload, settle } = context;
  const warning = '(node:38820) ExperimentalWarning: Importing JSON modules is an experimental feature and might change at any time';
  const hint = '(Use electron --trace-warnings...  to show where the warning was created)';
  const sessionId = 'sess_20261116090000_c0debabe';
  const sessionFile = path.join(fixture, '.aicode', 'sessions', `${sessionId}.json`);
  fs.mkdirSync(path.dirname(sessionFile), { recursive: true });
  if (fs.existsSync(sessionFile)) assert.equal(JSON.parse(fs.readFileSync(sessionFile, 'utf8')).runtimeWarningReview, true, 'only reuse this test fixture');
  const now = new Date().toISOString();
  fs.writeFileSync(sessionFile, JSON.stringify({ id: sessionId, createdAt: now, updatedAt: now, provider: 'mock', model: 'mock-code-agent-v1', workspaceRoot: fixture,
    runtimeWarningReview: true, messages: [
      { role: 'user', content: 'LEGACY_RUNTIME_WARNING_REVIEW', createdAt: now },
      { role: 'assistant', content: warning, createdAt: now },
      { role: 'assistant', content: hint, createdAt: now },
      { role: 'assistant', content: 'LEGACY_WARNING_CLEAN_MARKER', createdAt: now },
    ], toolCalls: [], finalAnswers: [] }));
  await reload();
  const session = `.rail-session[data-session-id="${sessionId}"] .rail-convo`;
  const ready = await check('RUNTIME WARNINGS historical diagnostic-only messages are invisible after reopening', async () => {
    await waitFor(`Boolean(document.querySelector(${JSON.stringify(session)}))`, 'owned historical warning session');
    await evaluate(`document.querySelector(${JSON.stringify(session)}).click()`);
    await waitFor(`document.querySelector('.stream')?.textContent.includes('LEGACY_WARNING_CLEAN_MARKER')`, 'actual historical conversation');
    const text = await evaluate(`document.querySelector('.stream').textContent`);
    assert.ok(!text.includes('ExperimentalWarning'));
    assert.ok(!text.includes('trace-warnings'));
    assert.equal(await evaluate(`document.querySelectorAll('.msg-error, .toast-layer').length`), 0);
    await capture('runtime-warning-history-clean');
  });
  assert.equal(ready, true, 'history warning gate');
  await evaluate(`window.runtimeWarningReviewEvents=[]; window.runtimeWarningReviewUnsubscribe=window.zcodeDesktop.agent.onEvent(event=>{if(['bridge_warning','error','turn_done','tool_result'].includes(event.type)) window.runtimeWarningReviewEvents.push(event)}); undefined`);
  try {
    await waitFor(`document.querySelector('button[aria-label="发送消息"]')?.getAttribute('aria-busy') !== 'true'`, 'historical session fully restored');
    await click('.rail-primary-new');
    await waitFor(`document.querySelector('button[aria-label="发送消息"]')?.getAttribute('aria-busy') !== 'true'`, 'new conversation ready');
    const input = 'textarea[aria-label="输入任务或问题"]';
    for (const [file, marker] of [['src/session.ts', 'tokenVersion'], ['src/new.ts', 'greeting']]) {
      const passed = await check(`RUNTIME WARNINGS actual local request ${file} completes with no warning banner`, async () => {
        await waitFor(`Boolean(document.querySelector(${JSON.stringify(input)}))`, 'real Composer');
        await evaluate(`(() => {const field=document.querySelector(${JSON.stringify(input)}); Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype,'value').set.call(field,${JSON.stringify(`读取 ${file}`)}); field.dispatchEvent(new Event('input',{bubbles:true}));})()`);
        await settle();
        await waitFor(`document.querySelector('button[aria-label="发送消息"]')?.disabled === false`, 'ready send control');
        const doneBefore = await evaluate(`window.runtimeWarningReviewEvents.filter(event=>event.type==='turn_done').length`);
        await click('button[aria-label="发送消息"]');
        await waitFor(`window.runtimeWarningReviewEvents.filter(event=>event.type==='turn_done').length > ${doneBefore} && window.runtimeWarningReviewEvents.some(event=>event.type==='tool_result' && event.tool==='read_file' && event.ok===true && String(event.output||'').includes(${JSON.stringify(marker)})) && !document.querySelector('.composer-stop')`, 'actual local read completes');
        const text = await evaluate(`document.querySelector('.stream').textContent`);
        assert.ok(!text.includes('ExperimentalWarning'));
        assert.ok(!text.includes('trace-warnings'));
        assert.equal(await evaluate(`document.querySelectorAll('.msg-error, .toast-layer').length`), 0);
      });
      assert.equal(passed, true, 'local request gate');
    }
    await capture('runtime-warning-two-prompts-clean');
    const events = await evaluate('window.runtimeWarningReviewEvents');
    assert.ok(events.filter(event => event.type === 'turn_done').length >= 2);
    assert.equal(events.filter(event => event.type === 'error' && /ExperimentalWarning|trace-warnings/.test(event.message)).length, 0);
    fs.writeFileSync(path.join(__dirname, '../out/runtime-warning-review/production-events.json'), JSON.stringify(events, null, 2));
  } finally {
    const events = await evaluate('window.runtimeWarningReviewEvents').catch(() => []);
    fs.writeFileSync(path.join(__dirname, '../out/runtime-warning-review/production-events.json'), JSON.stringify(events, null, 2));
    await evaluate('window.runtimeWarningReviewUnsubscribe?.(); delete window.runtimeWarningReviewUnsubscribe;').catch(() => undefined);
  }
};
