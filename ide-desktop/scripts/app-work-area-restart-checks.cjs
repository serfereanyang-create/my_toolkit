'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const crypto = require('node:crypto');
const { app, webContents } = require('electron');
const { AgentBridge } = require('../electron/agent-bridge.cjs');

module.exports = async function workAreaRestartChecks({ appWindow, evaluate, click, waitFor, settle, check, reload, capture, fixture, ownedDirectory }) {
  const phases = ['prepare', 'verify'].filter(phase => process.argv.includes(`--${phase}`));
  assert.equal(phases.length, 1, 'Select exactly one of --prepare and --verify');
  const phase = phases[0];
  const outputIndex = process.argv.indexOf('--restart-output');
  assert.ok(outputIndex >= 0 && process.argv[outputIndex + 1], '--restart-output is required');
  const outputRoot = path.resolve(__dirname, '..', 'out', 'work-area-restart-review');
  const output = path.resolve(process.argv[outputIndex + 1]);
  const outputRelative = path.relative(outputRoot, output);
  assert.ok(outputRelative && !outputRelative.startsWith('..') && !path.isAbsolute(outputRelative), 'Restart reports must stay inside out/work-area-restart-review');
  assert.equal(JSON.parse(fs.readFileSync(path.join(output, '.work-area-restart-owned.json'), 'utf8')).owner, 'yoy-work-area-restart-v1');
  const profile = ownedDirectory('profile');
  assert.equal(fs.realpathSync(app.getPath('userData')), fs.realpathSync(profile), 'Use the existing isolated App profile');
  const manifestPath = path.join(output, 'prepare.json');
  const reportPath = path.join(output, `${phase}-report.json`);
  assert.equal(fs.existsSync(reportPath), false, 'Preserve reports from previous attempts');
  const originalSettings = await evaluate('window.zcodeDesktop.settings.get()');
  assert.equal(originalSettings.activeProviderId, 'mock', 'Only the existing isolated fixture settings may be changed');
  const originalSend = AgentBridge.prototype.send;
  const reports = [];
  const sessionIds = new Set();
  const fixtureErrors = [];
  const marker = { word: 'WORK_AREA_RESTART_WORD_BODY', html: 'WORK_AREA_RESTART_HTML_BODY' };
  const input = 'textarea[aria-label="输入任务或问题"]';
  let modelRequests = 0;
  let submittedTurns = 0;
  let actions = [];
  let passed = false;
  let failure;
  let evidence;
  const sha256 = value => crypto.createHash('sha256').update(value).digest('hex');
  const fileHash = filePath => sha256(fs.readFileSync(filePath));
  const samePath = (left, right) => path.resolve(left).toLowerCase() === path.resolve(right).toLowerCase();
  const server = http.createServer((request, response) => {
    request.resume();
    if (request.method !== 'POST') { response.writeHead(404); response.end(); return; }
    request.on('end', () => {
      modelRequests += 1;
      if (phase === 'verify' || modelRequests > actions.length) {
        fixtureErrors.push(`Unexpected model request during ${phase}: ${modelRequests}`);
        response.writeHead(503, { 'content-type': 'application/json' });
        response.end(JSON.stringify({ error: { message: 'Restoration must not call a model' } }));
        return;
      }
      const action = actions[modelRequests - 1];
      const delta = action.tool ? { tool_calls: [{ index: 0, id: `restart-call-${modelRequests}`, type: 'function', function: { name: action.tool, arguments: JSON.stringify(action.input) } }] } : { content: action.answer };
      response.writeHead(200, { 'content-type': 'text/event-stream' });
      response.end(`data: ${JSON.stringify({ choices: [{ delta }] })}\n\ndata: [DONE]\n\n`);
    });
  });
  AgentBridge.prototype.send = function(command) {
    if (['user_message', 'task_board_action', 'automation_task'].includes(command?.type)) {
      submittedTurns += 1;
      if (phase === 'verify') throw new Error('Restoring a result attempted to submit a model turn');
    }
    return originalSend.call(this, command);
  };

  async function record(name, action) {
    const ok = await check(`WORK AREA RESTART ${phase} ${name}`, action);
    reports.push({ name, ok });
    assert.equal(ok, true, name);
  }

  async function snapshot(kind) {
    const image = await capture(`work-area-restart-${phase}-${kind}-${path.basename(output)}`);
    fs.writeFileSync(path.join(output, `${phase}-${kind}.png`), image.toPNG(), { flag: 'wx' });
  }

  async function assertResultColumn(filePath) {
    await waitFor('!!document.querySelector(".preview-sidebar")', 'automatically expanded result column');
    const state = await evaluate(`(() => {
      const sidebar = document.querySelector('.preview-sidebar');
      const bounds = sidebar.getBoundingClientRect();
      const style = getComputedStyle(sidebar);
      return { width: bounds.width, height: bounds.height, left: bounds.left, right: bounds.right, viewport: innerWidth, visible: style.display !== 'none' && style.visibility !== 'hidden', title: sidebar.querySelector('.preview-tab.active')?.textContent, chooserCount: document.querySelectorAll('.sidebar-app-card,.sidebar-launcher').length, errors: [...sidebar.querySelectorAll('[role="alert"]')].map(node => node.textContent) };
    })()`);
    assert.equal(state.visible, true);
    assert.ok(state.width >= 250 && state.height > 100 && state.left >= 0 && state.right <= state.viewport + 2, JSON.stringify(state));
    assert.ok(state.title?.includes(path.basename(filePath)), 'The restored file must be the active result');
    assert.equal(state.chooserCount, 0, 'Restoration must not require an application or type chooser');
    assert.deepEqual(state.errors, [], 'The result must not show a preview error');
  }

  async function assertWord(filePath) {
    await waitFor(`document.querySelector('.docx-preview-container')?.textContent.includes(${JSON.stringify(marker.word)})`, 'actual restored DOCX body');
    await assertResultColumn(filePath);
    const visible = await evaluate(`(() => {
      const page = [...document.querySelectorAll('section.docx-preview-doc')].find(node => node.textContent.includes(${JSON.stringify(marker.word)}));
      const bounds = page?.getBoundingClientRect();
      const viewport = document.querySelector('.docx-preview-wrapper')?.getBoundingClientRect();
      const paragraph = page && [...page.querySelectorAll('p')].find(node => node.textContent.includes(${JSON.stringify(marker.word)}));
      const textBounds = paragraph?.getBoundingClientRect();
      return !!bounds && !!viewport && !!textBounds && bounds.width > 0 && bounds.height > 0 && bounds.left >= viewport.left - 2 && bounds.right <= viewport.right + 2 && textBounds.width > 0 && textBounds.height > 0 && textBounds.top < viewport.bottom && textBounds.bottom > viewport.top && getComputedStyle(paragraph).visibility !== 'hidden';
    })()`);
    assert.equal(visible, true, 'The actual DOCX page must be rendered inside the result viewport');
    assert.equal(fs.readFileSync(filePath).subarray(0, 2).toString(), 'PK', 'The artifact must be a real DOCX ZIP');
  }

  async function assertHtml(filePath) {
    await assertResultColumn(filePath);
    let guest;
    for (let attempt = 0; attempt < 200; attempt += 1) {
      const guests = webContents.getAllWebContents().filter(contents => {
        if (contents.isDestroyed() || contents === appWindow.webContents) return false;
        try {
          const url = new URL(contents.getURL());
          return ['file:', 'yoycode-preview:'].includes(url.protocol) && decodeURIComponent(url.pathname).replace(/\\/g, '/').endsWith(`/${path.basename(filePath)}`);
        } catch { return false; }
      });
      for (const candidate of guests) {
        const ready = await candidate.executeJavaScript(`document.readyState === 'complete' && document.querySelector('#restart-result')?.textContent === ${JSON.stringify(marker.html)}`).catch(() => false);
        if (ready) { guest = candidate; break; }
      }
      if (guest) break;
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    assert.ok(guest, 'The actual native HTML WebContents must contain the generated page marker');
    const view = appWindow.contentView.children.find(child => child.webContents?.id === guest.id);
    assert.ok(view, 'The HTML WebContents must be attached to the real application window');
    if (typeof view.getVisible === 'function') assert.equal(view.getVisible(), true, 'The attached native HTML view must be visible');
    const bounds = view.getBounds();
    const host = await evaluate('(() => { const bounds = document.querySelector(".sidebar-native-host")?.getBoundingClientRect(); return bounds && { left: bounds.left, top: bounds.top, right: bounds.right, bottom: bounds.bottom }; })()');
    assert.ok(host && bounds.width > 100 && bounds.height > 100 && bounds.x >= host.left - 2 && bounds.y >= host.top - 2 && bounds.x + bounds.width <= host.right + 2 && bounds.y + bounds.height <= host.bottom + 2, 'The actual HTML view must have visible bounds inside the result column');
    assert.equal(await guest.executeJavaScript(`(() => { const node = document.querySelector('#restart-result'); const bounds = node.getBoundingClientRect(); return node.textContent === ${JSON.stringify(marker.html)} && bounds.width > 0 && bounds.height > 0 && bounds.top >= 0 && bounds.bottom <= innerHeight && getComputedStyle(node).visibility !== 'hidden'; })()`), true, 'The real native HTML page marker must be visible');
    return guest;
  }

  async function authorizationHash(sessionId, filePath) {
    await waitFor(`window.workAreaRestartPresentations.some(event => event.sessionId === ${JSON.stringify(sessionId)} && event.path === ${JSON.stringify(filePath)} && event.token)`, 'fresh artifact presentation capability');
    const token = await evaluate(`window.workAreaRestartPresentations.filter(event => event.sessionId === ${JSON.stringify(sessionId)} && event.path === ${JSON.stringify(filePath)} && event.token).at(-1).token`);
    return sha256(token);
  }

  async function readSession(sessionId, kind, filePath) {
    assert.match(sessionId, /^sess_[A-Za-z0-9_-]+$/);
    const session = await evaluate(`window.zcodeDesktop.sessions.load(${JSON.stringify(sessionId)})`);
    assert.equal(session.id, sessionId);
    assert.ok(samePath(session.workspaceRoot, fixture), 'The restored session must belong to the fixture workspace');
    const call = session.toolCalls?.find(item => item.tool === (kind === 'word' ? 'create_docx' : 'write_file') && item.ok === true && item.data && typeof item.data === 'object' && typeof item.data.path === 'string' && samePath(path.resolve(fixture, item.data.path), filePath));
    assert.ok(call, 'The persisted session must contain a successful structured artifact tool result');
    const sessionPath = path.join(fixture, '.aicode', 'sessions', `${sessionId}.json`);
    assert.equal(JSON.parse(fs.readFileSync(sessionPath, 'utf8')).id, sessionId, 'The real CLI session must be on disk');
    return { sessionId, sessionPath, path: filePath, sha256: fileHash(filePath), toolCallsSha256: sha256(JSON.stringify(session.toolCalls)), authorizationSha256: await authorizationHash(sessionId, filePath) };
  }

  async function submit(prompt, answer) {
    await click('.rail-primary-new');
    await waitFor(`!!document.querySelector(${JSON.stringify(input)})`, 'new restart fixture conversation');
    await evaluate(`(() => { const field = document.querySelector(${JSON.stringify(input)}); Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set.call(field, ${JSON.stringify(prompt)}); field.dispatchEvent(new Event('input', { bubbles: true })); })()`);
    await settle();
    await waitFor('document.querySelector("button[aria-label=发送消息]")?.disabled === false', 'restart seed send ready');
    await click('button[aria-label="发送消息"]');
    await waitFor(`document.body.textContent.includes(${JSON.stringify(answer)}) && !document.querySelector('.composer-stop')`, 'real CLI artifact creation finished');
    const sessionId = await evaluate('document.querySelector(".rail-session.active")?.dataset.sessionId');
    assert.ok(sessionId, 'The real App must expose the created session ID');
    sessionIds.add(sessionId);
    await waitFor(`window.workAreaRestartEvents.some(event => event.sessionId === ${JSON.stringify(sessionId)} && event.type === 'turn_done' && event.status === 'ok')`, 'successful CLI turn persisted');
    const session = await evaluate(`window.zcodeDesktop.sessions.load(${JSON.stringify(sessionId)})`);
    const completed = session.toolCalls?.at(-1);
    assert.equal(completed?.ok, true, `Actual artifact creation failed: ${completed?.output?.slice(0, 240) || 'missing successful tool result'}`);
    return sessionId;
  }

  async function restore(saved) {
    await waitFor('!!document.querySelector(".composer-input-row textarea") && document.querySelector("button[aria-label=发送消息]")?.getAttribute("aria-busy") !== "true" && !document.querySelector(".composer-stop")', 'previous conversation bridge finishes restoring');
    await click('.rail-primary-new');
    await waitFor('!document.querySelector(".preview-sidebar")', 'new conversation hides previous result');
    const selector = `[data-session-id="${saved.sessionId}"] .rail-convo`;
    await waitFor(`!!document.querySelector(${JSON.stringify(selector)})`, 'persisted fixture conversation in sidebar');
    await click(selector);
    sessionIds.add(saved.sessionId);
    await waitFor(`document.querySelector(${JSON.stringify(selector)})?.getAttribute('aria-current') === 'page'`, 'restored conversation selected');
  }

  try {
    if (phase === 'prepare') {
      assert.equal(fs.existsSync(manifestPath), false, 'Do not replace a previous prepare manifest');
      ownedDirectory('fixture/work-area-restart');
      const documents = ownedDirectory(`fixture/work-area-restart/${path.basename(output)}`);
      const wordPath = path.join(documents, '重启恢复文档.docx');
      const htmlPath = path.join(documents, '重启恢复页面.html');
      assert.equal(fs.existsSync(wordPath) || fs.existsSync(htmlPath), false, 'Do not overwrite existing artifacts');
      const html = `<!doctype html><html><head><meta charset="utf-8"><title>Restart result</title><link rel="icon" href="data:,"><style>body{margin:0;padding:28px;background:#edf4fb;font:22px system-ui}h1{font-size:26px}</style></head><body><h1 id="restart-result">${marker.html}</h1><p>真实进程重启后的本地 HTML 成果。</p></body></html>`;
      actions = [
        { tool: 'create_docx', input: { path: wordPath, title: '跨进程恢复 Word', body: `${marker.word}\n真实进程重启后的文档正文。` } },
        { answer: 'RESTART_WORD_PREPARED' },
        { tool: 'write_file', input: { path: htmlPath, content: html } },
        { answer: 'RESTART_HTML_PREPARED' },
      ];
    }
    await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
    const provider = { id: 'work-area-restart-fixture', type: 'custom', label: 'Work area restart fixture', apiFormat: 'openai-chat', baseUrl: `http://127.0.0.1:${server.address().port}`, model: 'fixture', models: [{ id: 'fixture' }] };
    await evaluate("window.zcodeDesktop.secrets.setApiKey('work-area-restart-fixture', 'test-only')");
    await evaluate(`window.zcodeDesktop.settings.set(${JSON.stringify({ ...originalSettings, approval: 'auto', activeProviderId: provider.id, providers: [...originalSettings.providers.filter(item => item.id !== provider.id), provider], recentWorkspaces: [fixture], preferences: { ...originalSettings.preferences, toolScope: 'full', requestTimeoutMs: 30000, 'gen.turnNotify': 'never', 'gen.permissionNotify': false } })})`);
    await reload();
    await waitFor('!!document.querySelector(".rail-primary-new")', 'restart fixture App');
    await evaluate(`(() => {
      window.workAreaRestartEvents = [];
      window.workAreaRestartPresentations = [];
      window.workAreaRestartUnsubscribe = window.zcodeDesktop.agent.onEvent(event => window.workAreaRestartEvents.push({ type: event.type, sessionId: event.sessionId, status: event.status }));
      window.workAreaRestartPresentationUnsubscribe = window.zcodeDesktop.preview.onPresentation(event => window.workAreaRestartPresentations.push({ sessionId: event.sessionId, path: event.descriptor?.absolutePath, token: event.descriptor?.token }));
    })()`);
    if (phase === 'prepare') {
      const sessions = {};
      await record('real CLI creates and renders a persisted Word conversation', async () => {
        const sessionId = await submit('创建一个 Word 文档，正文保留重启验证标记，并显示成果。', 'RESTART_WORD_PREPARED');
        await assertWord(actions[0].input.path);
        sessions.word = await readSession(sessionId, 'word', actions[0].input.path);
        await snapshot('word');
      });
      await record('real CLI creates and displays a separate local HTML conversation', async () => {
        const sessionId = await submit('创建一个本地 HTML 页面，保留重启验证标记，并显示成果。', 'RESTART_HTML_PREPARED');
        await assertHtml(actions[2].input.path);
        sessions.html = await readSession(sessionId, 'html', actions[2].input.path);
        await snapshot('html');
      });
      assert.notEqual(sessions.word.sessionId, sessions.html.sessionId, 'Word and HTML must have independent conversations');
      assert.equal(modelRequests, 4, 'Only the two artifact creation turns may call the local model fixture');
      assert.equal(submittedTurns, 2);
      assert.deepEqual(fixtureErrors, []);
      fs.writeFileSync(manifestPath, JSON.stringify({ fixture, profile, sessions }, null, 2), { flag: 'wx' });
      evidence = { actualCLI: true, separateConversations: true };
    } else {
      const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
      assert.ok(samePath(manifest.fixture, fixture) && samePath(manifest.profile, profile), 'Reuse exactly the prepare fixture and profile');
      const prepared = JSON.parse(fs.readFileSync(path.join(output, 'prepare-report.json'), 'utf8'));
      assert.equal(prepared.passed, true, 'Prepare must have completed successfully');
      assert.notEqual(prepared.pid, process.pid, 'Verify must run in a different Electron process');
      for (const kind of ['word', 'html']) {
        const saved = manifest.sessions[kind];
        assert.match(saved.sessionId, /^sess_[A-Za-z0-9_-]+$/);
        const relative = path.relative(fixture, saved.path);
        assert.ok(relative && !relative.startsWith('..') && !path.isAbsolute(relative), 'Artifacts must stay inside the fixture');
        assert.equal(saved.sessionPath, path.join(fixture, '.aicode', 'sessions', `${saved.sessionId}.json`));
        await record(`${kind} restores actual content and a fresh capability without sending a task`, async () => {
          assert.equal(fileHash(saved.path), saved.sha256, 'The artifact bytes must survive the process restart');
          await restore(saved);
          if (kind === 'word') await assertWord(saved.path);
          else await assertHtml(saved.path);
          const restored = await readSession(saved.sessionId, kind, saved.path);
          assert.equal(restored.toolCallsSha256, saved.toolCallsSha256, 'Restoration must not reexecute or append artifact tools');
          assert.notEqual(restored.authorizationSha256, saved.authorizationSha256, 'Old process capabilities must be reauthorized');
          assert.equal(modelRequests, 0);
          assert.equal(submittedTurns, 0);
          await snapshot(kind);
        });
      }
      await record('both restored results stay usable without model calls or new tools', async () => {
        await evaluate('new Promise(resolve => setTimeout(resolve, 1000))');
        assert.equal(modelRequests, 0, 'The model canary endpoint must receive no requests');
        assert.equal(submittedTurns, 0, 'No user, task board, or automation turn may be submitted');
        assert.deepEqual(fixtureErrors, []);
        assert.deepEqual(await evaluate('window.workAreaRestartEvents.filter(event => ["turn_start","tool_start","tool_call","tool_result"].includes(event.type)).map(event => event.type)'), [], 'Restoration must not start a new model or tool turn');
        for (const kind of ['word', 'html']) assert.equal(fileHash(manifest.sessions[kind].path), manifest.sessions[kind].sha256);
      });
      evidence = { preparePid: prepared.pid, freshCapabilities: true, actualDocxBody: true, actualNativeHtmlPage: true, nativeHtmlDomAndBounds: true, noModelCalls: true };
    }
    passed = true;
  } catch (error) {
    failure = error;
    throw error;
  } finally {
    const cleanupErrors = [];
    try {
      const observedIds = await evaluate('window.workAreaRestartEvents?.filter(event => event.type === "bridge_ready").map(event => event.sessionId).filter(Boolean) || []');
      for (const sessionId of observedIds) sessionIds.add(sessionId);
    } catch (error) { cleanupErrors.push(error.message); }
    for (const sessionId of sessionIds) {
      try { await evaluate(`window.zcodeDesktop.agent.stopSession(${JSON.stringify(sessionId)})`); }
      catch (error) { cleanupErrors.push(error.message); }
    }
    try { await evaluate('window.workAreaRestartUnsubscribe?.(); window.workAreaRestartPresentationUnsubscribe?.(); undefined;'); }
    catch (error) { cleanupErrors.push(error.message); }
    try { await evaluate(`window.zcodeDesktop.settings.set(${JSON.stringify(originalSettings)})`); }
    catch (error) { cleanupErrors.push(error.message); }
    AgentBridge.prototype.send = originalSend;
    server.closeAllConnections();
    if (server.listening) await new Promise(resolve => server.close(resolve));
    fs.writeFileSync(reportPath, JSON.stringify({ phase, pid: process.pid, passed: passed && cleanupErrors.length === 0, reports, modelRequests, submittedTurns, evidence, fixtureErrors, cleanupErrors, error: failure?.message }, null, 2), { flag: 'wx' });
    if (!failure && cleanupErrors.length) throw new Error(`Restart fixture cleanup failed: ${cleanupErrors.join('; ')}`);
  }
};
