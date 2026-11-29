'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const { clipboard } = require('electron');

module.exports = async function outputFormatChecks({ appWindow, evaluate, click, waitFor, settle, check, capture, fixture, reload }) {
  const output = path.resolve(__dirname, '../out/output-format-followup-20261122');
  fs.mkdirSync(output, { recursive: true });
  const originalSettings = await evaluate('window.zcodeDesktop.settings.get()');
  const originalClipboard = clipboard.readText();
  const nativeWriteText = clipboard.writeText;
  const clipboardWrites = [];
  // Some unattended Windows sessions provide no native clipboard at all.
  // Keep actual IPC/payload checks separate from OS readback availability.
  nativeWriteText.call(clipboard, 'YOYcode native clipboard availability probe');
  const nativeClipboardAvailable = clipboard.readText() === 'YOYcode native clipboard availability probe';
  nativeWriteText.call(clipboard, originalClipboard);
  clipboard.writeText = (text, ...args) => { clipboardWrites.push(String(text)); return nativeWriteText.call(clipboard, text, ...args); };
  const logs = Array.from({ length: 40 }, (_, i) => `OUTPUT_LINE_${String(i + 1).padStart(2, '0')} ${'实际文件内容 '.repeat(30)}`).join('\n');
  fs.writeFileSync(path.join(fixture, 'src', 'output-review.log'), logs);
  const code = Array.from({ length: 32 }, (_, i) => 'const longLine' + i + ' = "' + 'line_source_'.repeat(45) + '";').join('\n');
  const head = '# 输出报告\n\n| 项目 | 状态 |\n| ---';
  const middle = ' | --- |\n| 测试 | 通过 |\n\n```js\n' + code + '\n';
  const tail = '```\n\n## 后续分析\n\n| 表达式 | 结果 |\n| --- | --- |\n| ``a `b` \\| c`` | 通过 |\n\n~~~ts\nconst second = true;\n~~~\n\n第一行  \n第二行\n\n---\n\n~~旧状态~~ 已更新。\n最后这一句没有换行。';
  const reply = head + middle + tail;
  let held;
  let call = 0;
  let readIssued = false;
  const requests = [];
  const records = [];
  const sockets = new Set();
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', chunk => { body += chunk; });
    req.on('end', () => {
      try {
        const request = JSON.parse(body || '{}');
        const tools = new Set((request.tools || []).map(tool => tool.function?.name));
        const hasRead = (request.messages || []).some(message => message.role === 'tool' && String(message.content || '').includes('OUTPUT_LINE_40'));
        requests.push({ call: ++call, hasRead, availableRead: tools.has('read_file') });
        res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' });
        if (!readIssued && tools.has('read_file')) {
          readIssued = true;
          res.end(`data: ${JSON.stringify({ choices: [{ delta: { tool_calls: [{ index: 0, id: 'output-read', type: 'function', function: { name: 'read_file', arguments: JSON.stringify({ path: 'src/output-review.log', maxBytes: 64 * 1024 }) } }] }, finish_reason: 'tool_calls' }] })}\n\ndata: [DONE]\n\n`);
        } else {
          held = res;
          res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: head } }] })}\n\n`);
        }
      } catch (error) { res.destroy(error); }
    });
  });
  server.on('connection', socket => { sockets.add(socket); socket.on('close', () => sockets.delete(socket)); });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const q = selector => `document.querySelector(${JSON.stringify(selector)})`;
  const domClick = selector => evaluate(`${q(selector)}.click()`);
  const record = async (name, action) => { const ok = await check(`OUTPUT ${name}`, action); records.push({ name, ok }); assert.equal(ok, true, name); };
  const setInput = async (selector, value) => { await evaluate(`(() => {const field=${q(selector)};Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype,'value').set.call(field,${JSON.stringify(value)});field.dispatchEvent(new Event('input',{bubbles:true}));})()`); await settle(); };
  try {
    const provider = { id: 'output-fixture', type: 'custom', label: 'Output fixture', apiFormat: 'openai-chat', baseUrl: `http://127.0.0.1:${server.address().port}`, model: 'fixture', models: [{ id: 'fixture' }] };
    await evaluate('window.zcodeDesktop.secrets.setApiKey("output-fixture","test-only")');
    await evaluate(`window.zcodeDesktop.settings.set(${JSON.stringify({ ...originalSettings, approval: 'auto', activeProviderId: provider.id, providers: [...originalSettings.providers.filter(item => item.id !== provider.id), provider], recentWorkspaces: [fixture], preferences: { ...originalSettings.preferences, theme: 'light', taskExecutionMode: 'auto', 'gen.turnNotify': 'never', 'gen.permissionNotify': false } })})`);
    await reload();
    await waitFor(`${q('.rail-primary-new')} !== null`, 'output fixture workspace');
    await evaluate(`window.zcodeDesktop.messageQueue.save(${JSON.stringify(fixture)},{messages:[],pausedSessions:[]})`);
    await domClick('.rail-primary-new');
    const input = 'textarea[aria-label="输入任务或问题"]';
    await waitFor(`${q(input)} !== null`, 'output composer');
    await evaluate('window.outputFormatEvents=[];window.outputUnsubscribe=window.zcodeDesktop.agent.onEvent(e=>window.outputFormatEvents.push(e));undefined');
    await setInput(input, '请输出一份 Markdown 报告，包含对项目日志的分析，日志位于 src/output-review.log。');
    await domClick('button[aria-label="发送消息"]');
    await record('a real file tool and partial stream use the production event chain', async () => {
      await waitFor('window.outputFormatEvents.some(e=>e.type==="tool_result" && e.ok===true && String(e.output||"").includes("OUTPUT_LINE_40"))', 'actual file read');
      await waitFor('window.outputFormatEvents.some(e=>e.type==="assistant_delta" && String(e.text||"").includes("| ---"))', 'actual partial stream');
      assert.ok(held);
      await waitFor(`${q('.msg-assistant')}?.textContent.includes('输出报告')`, 'committed heading');
      assert.equal(await evaluate(`${q('.msg-assistant')}?.textContent.includes('| ---')`), false);
      assert.equal(await evaluate('document.querySelectorAll(".msg-assistant table").length'), 0);
    });
    await record('progress sits above the composer and outside scroll history', async () => {
      await waitFor(`${q('.task-status')} !== null`, 'live status');
      await domClick('.task-files-trigger');
      await waitFor(`${q('.task-file-row')} !== null`, 'actual task file entry');
      await domClick('.task-file-row');
      await waitFor(`${q('.preview-sidebar')} !== null`, 'actual file in right output pane');
      const layout = await evaluate(`(() => {const status=${q('.task-status')}, composer=${q('.composer-wrap')}, stream=${q('.stream')};const s=status.getBoundingClientRect(),c=composer.getBoundingClientRect();return {inside:stream.contains(status),bottom:s.bottom,composerTop:c.top,details:getComputedStyle(${q('.task-status-details')}).webkitLineClamp,title:${q('.task-status-title')}.textContent};})()`);
      assert.equal(layout.inside, false); assert.ok(layout.bottom <= layout.composerTop + 1); assert.equal(layout.details, '3');
      const bounds = await evaluate(`(() => {const status=${q('.task-status')}.getBoundingClientRect(),sidebar=${q('.preview-sidebar')}.getBoundingClientRect();return {right:status.right,sidebarLeft:sidebar.left,overflow:document.documentElement.scrollWidth>innerWidth};})()`);
      assert.ok(bounds.right <= bounds.sidebarLeft); assert.equal(bounds.overflow, false);
      assert.equal(await evaluate(`${q('.stream .workflow-progress')} !== null`), false);
      await capture('output-progress-light');
    });
    await record('a completed table header becomes a table and code keeps original lines', async () => {
      held.write(`data: ${JSON.stringify({ choices: [{ delta: { content: middle } }] })}\n\n`);
      await waitFor(`${q('.msg-assistant .md-table tbody')}?.textContent.includes('通过')`, 'complete table');
      await waitFor(`${q('.msg-assistant pre code')}?.textContent.startsWith(${JSON.stringify(code)})`, 'complete code source line');
      assert.equal(await evaluate(`${q('.code-block-btn')}?.disabled`), true);
      assert.equal(await evaluate(`${q('.msg-reply-copy')} !== null`), false);
    });
    await record('finalization flushes the trailing line and retires all running UI', async () => {
      held.write(`data: ${JSON.stringify({ choices: [{ delta: { content: tail }, finish_reason: 'stop' }] })}\n\n`); held.end('data: [DONE]\n\n'); held = null;
      await waitFor('window.outputFormatEvents.some(e=>e.type==="turn_done")', 'real turn completion');
      await waitFor(`${q('.msg-assistant')}?.textContent.includes('最后这一句没有换行') && !${q('.task-status')} && !${q('.composer-stop')}`, 'final output and idle composer');
      assert.equal(await evaluate(`${q('.msg-stream-caret')} !== null`), false);
      assert.equal(await evaluate(`${q('.final-message-separator')} !== null`), true);
      assert.equal(await evaluate(`${q('.msg-assistant del')}?.textContent`), '旧状态');
      assert.equal(await evaluate(`${q('.msg-assistant .md-rule')} !== null`), true);
    });
    await record('long replies retain later sections, tilde code, inline code and explicit breaks', async () => {
      assert.equal(await evaluate('document.querySelectorAll(".msg-assistant .code-block-header").length'), 2);
      assert.equal(await evaluate('document.querySelectorAll(".msg-assistant .md-table").length'), 2);
      assert.equal(await evaluate(`${q('.msg-assistant .md-code-inline')}?.textContent`), 'a `b` | c');
      assert.equal(await evaluate(`${q('.msg-assistant br')} !== null`), true);
      assert.ok(await evaluate(`${q('.msg-assistant')}?.textContent.includes('后续分析')`));
    });
    await record('tool preview preserves the tail and full copying preserves the actual payload', async () => {
      const toolText = await evaluate('window.outputFormatEvents.filter(e=>e.type==="tool_result" && e.tool==="read_file").at(-1).output');
      assert.ok(toolText.includes('OUTPUT_LINE_40'));
      assert.equal(await evaluate(`${q('.step-row .tool-output-text')}?.textContent.includes('OUTPUT_LINE_40')`), true);
      const full = '.step-row .tool-output-actions button[aria-controls]';
      if (await evaluate(`${q(full)} !== null`)) { await domClick(full); assert.equal(await evaluate(`${q('.step-row .tool-output-text')}?.textContent`), toolText); }
      await domClick('.step-row button[aria-label="复制完整原文"]');
      await waitFor(`${q('.step-row .tool-output-actions')}?.textContent.includes('已复制')`, 'actual tool clipboard');
      assert.equal(clipboardWrites.at(-1), toolText, 'production IPC receives the full tool payload');
      if (nativeClipboardAvailable) assert.equal(clipboard.readText(), toolText);
      await domClick('.msg-reply-copy'); await waitFor(`${q('.msg-reply-copy')}?.textContent.includes('已复制')`, 'whole reply clipboard');
      assert.equal(clipboardWrites.at(-1), reply, 'production IPC receives the original whole Markdown');
      if (nativeClipboardAvailable) assert.equal(clipboard.readText(), reply);
      await domClick('.code-block-actions .code-block-btn');
      await waitFor(`${q('.code-block-actions .code-block-btn')}?.textContent.includes('已复制')`, 'code clipboard');
      assert.equal(clipboardWrites.at(-1), code, 'production IPC receives the complete first code block');
      if (nativeClipboardAvailable) assert.equal(clipboard.readText(), code);
    });
    await record('a narrow viewport scrolls code horizontally without widening the page', async () => {
      appWindow.setContentSize(1000, 780); await settle();
      const codeLayout = await evaluate(`(() => {const p=${q('.msg-assistant pre')};return {whiteSpace:getComputedStyle(p).whiteSpace,scroll:p.scrollWidth,client:p.clientWidth,overflow:document.documentElement.scrollWidth>innerWidth};})()`);
      assert.equal(codeLayout.whiteSpace, 'pre'); assert.ok(codeLayout.scroll > codeLayout.client); assert.equal(codeLayout.overflow, false);
      await evaluate(`${q('.msg-assistant .md-h2')}.scrollIntoView({block:'start'})`);
      await settle();
      const section = await evaluate(`(() => {const h=${q('.msg-assistant .md-h2')}.getBoundingClientRect(),s=${q('.stream')}.getBoundingClientRect();return {top:h.top,bottom:h.bottom,viewTop:s.top,viewBottom:s.bottom};})()`);
      assert.ok(section.top >= section.viewTop - 1 && section.bottom <= section.viewBottom, 'the screenshot must show the formatted answer');
      await capture('output-finished-narrow');
    });
    await record('the existing reduced-motion preference disables status animation', async () => {
      // Explicitly labelled synthetic lifecycle event: verifies the presentation
      // preference without starting a second unrelated backend task.
      const sessionId = await evaluate(`${q('.rail-session.active')}?.dataset.sessionId`);
      appWindow.webContents.send('agent.event', { type: 'turn_start', sessionId });
      await waitFor(`${q('.task-status')} !== null`, 'controlled status presentation');
      await evaluate('document.documentElement.setAttribute("data-reduce-motion","on")');
      assert.equal(await evaluate(`getComputedStyle(${q('.task-status-title')}).animationName`), 'none');
      appWindow.webContents.send('agent.event', { type: 'turn_done', status: 'ok', sessionId });
      await waitFor(`!${q('.task-status')}`, 'controlled turn retired');
    });
  } finally {
    fs.writeFileSync(path.join(output, 'production.json'), JSON.stringify({ records, requests, realFileReadAndProviderStream: true, reducedMotionLifecycleSynthetic: true, nativeClipboardAvailable, nativeClipboardReadback: nativeClipboardAvailable ? 'verified when copy checks pass' : 'blocked: independent native write/read returns empty', productionCopyPayloads: clipboardWrites.map(text => ({ chars: text.length })), passed: records.length === 8 && records.every(record => record.ok), events: await evaluate('window.outputFormatEvents || []').catch(() => []) }, null, 2));
    await evaluate('window.outputUnsubscribe?.();undefined').catch(() => {});
    await evaluate(`window.zcodeDesktop.settings.set(${JSON.stringify(originalSettings)})`).catch(() => {});
    clipboard.writeText = nativeWriteText;
    clipboard.writeText(originalClipboard);
    for (const socket of sockets) socket.destroy();
    await new Promise(resolve => server.close(resolve));
  }
};
