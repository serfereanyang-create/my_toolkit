'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

module.exports = async function taskFileRestoreChecks(context) {
  const { evaluate, waitFor, click, check, fixture, capture, reload, settle } = context;
  const id = process.env.YOYCODE_TASK_FILE_REVIEW_SESSION;
  assert.match(id || '', /^sess_[a-zA-Z0-9_]+$/, 'choose an actual saved review session');
  const saved = JSON.parse(fs.readFileSync(path.join(fixture, '.aicode', 'sessions', `${id}.json`), 'utf8'));
  const output = saved.toolCalls.find(call => call.tool === 'write_file' && call.ok === true && call.input?.path?.endsWith('task-files-result.txt'))?.input.path;
  assert.ok(output && fs.existsSync(output), 'the file must come from a real successful tool call');
  const expected = fs.readFileSync(output, 'utf8');
  const session = `.rail-session[data-session-id="${id}"] .rail-convo`;
  await waitFor(`Boolean(document.querySelector(${JSON.stringify(session)}))`, 'recorded real task in session history');
  await evaluate(`document.querySelector(${JSON.stringify(session)}).click()`);
  const restored = await check('TASK FILES real saved reads and writes restore to the top-right cards', async () => {
    await waitFor(`document.querySelector('.task-files-trigger b')?.textContent === '2'`, 'real saved task file ledger');
    await click('.task-files-trigger');
    assert.equal(await evaluate(`document.querySelectorAll('.task-file-row').length`), 2);
    await capture('task-files-cards');
  });
  assert.equal(restored, true);
  await check('TASK FILES clicking the generated file opens the exact disk content in the right sidebar', async () => {
    await evaluate(`Array.from(document.querySelectorAll('.task-file-row')).find(node => node.textContent.includes('task-files-result.txt')).click()`);
    await waitFor(`document.querySelector('.task-text-preview')?.textContent === ${JSON.stringify(expected)}`, 'right sidebar content matches actual file');
    assert.equal(await evaluate(`Boolean(document.querySelector('.composer'))`), true);
    await capture('task-files-sidebar');
    await click('.task-files-trigger');
    const bounds = await evaluate(`(() => { const card=document.querySelector('.task-files-card').getBoundingClientRect(); const main=document.querySelector('.main').getBoundingClientRect(); return {left:card.left,right:card.right,mainLeft:main.left,mainRight:main.right}; })()`);
    assert.ok(bounds.left >= bounds.mainLeft - 1 && bounds.right <= bounds.mainRight + 1, JSON.stringify(bounds));
  });
  await check('TASK FILES reopening the saved session after reload preserves real task cards', async () => {
    await reload();
    await waitFor(`Boolean(document.querySelector(${JSON.stringify(session)}))`, 'saved session after renderer reload');
    await evaluate(`document.querySelector(${JSON.stringify(session)}).click()`);
    await waitFor(`document.querySelector('.task-files-trigger b')?.textContent === '2'`, 'task cards restored again');
  });
  await check('TASK FILES a new read-only request starts a separate file ledger', async () => {
    const field = 'textarea[aria-label="输入任务或问题"]';
    await evaluate(`(() => { const input=document.querySelector(${JSON.stringify(field)}); Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype,'value').set.call(input,'读取 src/session.ts'); input.dispatchEvent(new Event('input',{bubbles:true})); })()`);
    await settle();
    await waitFor(`document.querySelector('button[aria-label="发送消息"]')?.disabled === false`, 'send new request');
    await click('button[aria-label="发送消息"]');
    await waitFor(`document.querySelector('.task-files-trigger b')?.textContent === '1' && !document.querySelector('.composer-stop')`, 'current request file list');
    await click('.task-files-trigger');
    assert.equal(await evaluate(`document.querySelectorAll('.task-file-row').length`), 1);
    assert.match(await evaluate(`document.querySelector('.task-file-row')?.textContent`), /session.ts/);
  });
};
