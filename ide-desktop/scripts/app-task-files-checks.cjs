'use strict';
const assert = require('node:assert/strict');
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

module.exports = async function taskFilesChecks(context) {
  const { evaluate, click, check, waitFor, reload, settle, fixture, capture } = context;
  const original = await evaluate('window.zcodeDesktop.settings.get()');
  const gitEnv = { ...process.env };
  for (const key of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_COMMON_DIR', 'GIT_INDEX_FILE']) delete gitEnv[key];
  const branch = execFileSync('git', ['branch', '--show-current'], { cwd: fixture, env: gitEnv, encoding: 'utf8', windowsHide: true }).trim();
  const output = path.join(fixture, 'generated', 'task-files-result.txt');
  fs.mkdirSync(path.dirname(output), { recursive: true });
  const marker = 'TASK_FILES_REAL_WRITE_MARKER';
  let requests = 0, releaseFirst;
  // The provider receives runtime reminders as additional user messages. The
  // exact last-user content therefore changes between round trips even when
  // the board is still on the same task. Key the fixture by the stable board
  // task id instead of the complete prompt, otherwise a reminder can reset
  // the fixture and make it issue the same read forever.
  const taskStates = new Map();
  const firstResponse = new Promise(resolve => { releaseFirst = resolve; });
  const server = http.createServer((request, response) => {
    let body = '';
    request.on('data', chunk => { body += chunk.toString(); });
    request.on('end', async () => {
      const step = ++requests;
      if (step === 1) await firstResponse;
      if (response.destroyed) return;
      const payload = JSON.parse(body || '{}');
      const boardPrompt = (payload.messages || [])
        .filter(message => message.role === 'user' && typeof message.content === 'string' && /Current task:\s*task_[^\s]+/.test(message.content))
        .at(-1);
      const currentTask = String(boardPrompt?.content || '').match(/Current task:\s*(task_[^\s]+)\s+([^\r\n]+)/);
      const taskId = currentTask?.[1] || 'initial-request';
      const taskTitle = currentTask?.[2] || '';
      const state = taskStates.get(taskId) || { read: false, write: false };
      const available = new Set((payload.tools || []).map(tool => tool.function?.name || tool.name));
      // Respect the approved board's per-stage tools: research may read, while
      // write_file becomes available when the implementation stage is entered.
      let tool = null;
      let message = 'TASK_DONE: task stage complete.';
      if (!state.read && available.has('read_file') && (taskId === 'initial-request' || /inspect|read|context|research|implement|change|write|core/i.test(taskTitle))) {
        tool = { name: 'read_file', input: { path: 'src/session.ts' } };
        state.read = true;
      } else if (!state.write && available.has('write_file') && /implement|change|write|core/i.test(taskTitle)) {
        tool = { name: 'write_file', input: { path: output, content: marker } };
        state.write = true;
        message = 'TASK_DONE: task file created.';
      } else if (taskId === 'initial-request') {
        message = 'Done. TASK_FILES_COMPLETE';
      } else if (/test|verify|summarize/i.test(taskTitle)) {
        message = `TASK_DONE: ${taskTitle} completed.${taskId === 'task_4' ? ' TASK_FILES_COMPLETE' : ''}`;
      }
      taskStates.set(taskId, state);
      const delta = tool ? { ...(tool.name === 'write_file' ? { content: '已读取现有代码。接下来创建任务文件文本，随后通过侧栏读取并验证写入内容。' } : {}), tool_calls: [{ index: 0, id: `task-files-${step}`, type: 'function', function: { name: tool.name, arguments: JSON.stringify(tool.input) } }] }
        : { content: message };
      response.writeHead(200, { 'content-type': 'text/event-stream' });
      response.end(`data: ${JSON.stringify({ choices: [{ delta, finish_reason: tool ? 'tool_calls' : 'stop' }] })}\n\ndata: [DONE]\n\n`);
    });
  });
  const input = 'textarea[aria-label="输入任务或问题"]';
  const submit = async message => {
    await evaluate(`(() => { const field=document.querySelector(${JSON.stringify(input)}); Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype,'value').set.call(field,${JSON.stringify(message)}); field.dispatchEvent(new Event('input',{bubbles:true})); })()`);
    await settle();
    await waitFor(`document.querySelector('button[aria-label="发送消息"]')?.disabled === false`, 'send enabled');
    await click('button[aria-label="发送消息"]');
  };
  try {
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const provider = { id: 'task-files-fixture', type: 'custom', label: 'Task files fixture', apiFormat: 'openai-chat', baseUrl: `http://127.0.0.1:${server.address().port}`, model: 'fixture', models: [{ id: 'fixture' }] };
    await evaluate(`window.zcodeDesktop.secrets.setApiKey('task-files-fixture','test-only')`);
    await evaluate(`window.zcodeDesktop.settings.set(${JSON.stringify({ ...original, approval: 'auto', activeProviderId: provider.id,
      providers: [...original.providers.filter(item => item.id !== provider.id), provider], preferences: { ...original.preferences, toolScope: 'full', requestTimeoutMs: 30000, 'gen.turnNotify': 'never', 'gen.permissionNotify': false } })})`);
    await reload();
    await waitFor(`Boolean(document.querySelector('.rail-primary-new'))`, 'loaded task files app');
    await click('.rail-primary-new');
    await waitFor(`Boolean(document.querySelector(${JSON.stringify(input)}))`, 'task files composer');
    const started = await check('TASK FILES sending creates a top-right task entry before any file is generated', async () => {
      await submit('读取 src/session.ts，然后生成任务文件供我查看');
      await waitFor(`Boolean(document.querySelector('.main-topbar .task-files-trigger'))`, 'top-right task files entry');
      await click('.task-files-trigger');
      assert.match(await evaluate(`document.querySelector('.task-files-card')?.textContent`), /任务文件|尚无关联文件/);
      assert.equal(await evaluate(`document.querySelectorAll('.task-file-row').length`), 0);
    });
    assert.equal(started, true, 'start task card gate');
    releaseFirst();
    const finished = await check('TASK FILES real read and write events populate current-task cards', async () => {
      await waitFor(`document.querySelector('.task-files-trigger b')?.textContent === '2' || Array.from(document.querySelectorAll('button')).some(node => node.textContent.trim() === '确认执行计划')`, 'files or required plan confirmation');
      if (await evaluate(`Array.from(document.querySelectorAll('button')).some(node => node.textContent.trim() === '确认执行计划')`)) {
        await evaluate(`Array.from(document.querySelectorAll('button')).find(node => node.textContent.trim() === '确认执行计划').click()`);
      }
      await waitFor(`document.querySelector('.task-files-trigger b')?.textContent === '2'`, 'two real task files');
      await waitFor(`!document.querySelector('.composer-stop') && document.querySelector('.stream')?.textContent.includes('TASK_FILES_COMPLETE')`, 'task completion');
      assert.equal(fs.readFileSync(output, 'utf8'), marker);
      if (!await evaluate(`Boolean(document.querySelector('.task-files-card'))`)) await click('.task-files-trigger');
      assert.equal(await evaluate(`document.querySelectorAll('.task-file-row').length`), 2);
      assert.equal(await evaluate(`Array.from(document.querySelectorAll('.task-file-row strong'), node => node.textContent).includes('session.ts')`), true);
      assert.equal(await evaluate(`Array.from(document.querySelectorAll('.task-file-row strong'), node => node.textContent).includes('task-files-result.txt')`), true);
      assert.equal(await evaluate(`Boolean(document.querySelector('.toast-layer'))`), false);
      await capture('task-files-cards');
    });
    assert.equal(finished, true, 'real task files gate');
    await check('TASK FILES clicking an output opens its real text in the right sidebar', async () => {
      await evaluate(`Array.from(document.querySelectorAll('.task-file-row')).find(node => node.textContent.includes('task-files-result.txt')).click()`);
      await waitFor(`document.querySelector('.task-text-preview')?.textContent === ${JSON.stringify(marker)}`, 'real sidebar file content');
      await waitFor(`Boolean(document.querySelector('.task-files-sidebar'))`, 'task files quick locator');
      assert.match(await evaluate(`document.querySelector('.task-files-sidebar')?.textContent`), /已编辑 1 个文件/);
      assert.equal(await evaluate(`Boolean(document.querySelector('[aria-label="快速定位 task-files-result.txt"]'))`), true);
      assert.equal(await evaluate(`Boolean(document.querySelector(${JSON.stringify(input)}))`), true, 'conversation stays open');
      await capture('task-files-sidebar');
    });
    await check('TASK FILES cards survive a renderer reload and stay scoped to the task', async () => {
      await reload();
      await waitFor(`document.querySelector('.task-files-trigger b')?.textContent === '2'`, 'restored task files from saved conversation');
      await click('.task-files-trigger');
      assert.equal(await evaluate(`document.querySelectorAll('.task-file-row').length`), 2);
    });
  } finally {
    releaseFirst();
    await evaluate(`window.zcodeDesktop.settings.set(${JSON.stringify(original)})`).catch(() => undefined);
    if (branch) execFileSync('git', ['switch', branch], { cwd: fixture, env: gitEnv, windowsHide: true, stdio: 'pipe' });
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  }
};
