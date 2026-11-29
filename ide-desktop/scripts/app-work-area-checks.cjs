'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const crypto = require('node:crypto');
const sharp = require('sharp');
const { webContents } = require('electron');

module.exports = async function workAreaChecks({ evaluate, click, waitFor, capture, check, fixture, ownedDirectory, reload, settle, expectRendererCrash }) {
  const webOnly = process.argv.includes('--work-area-web-only');
  const closeOnly = process.argv.includes('--work-area-close-only');
  const wordOnly = process.argv.includes('--work-area-word-only');
  const closureFresh = process.argv.includes('--work-area-closure-fresh');
  const recoveryAudit = process.argv.includes('--work-area-recovery-audit');
  const output = path.join(__dirname, '..', 'out', 'agent-work-area-review');
  fs.mkdirSync(output, { recursive: true });
  ownedDirectory('profile');
  // This suite uses a persistent Chromium profile so the restart checks can
  // prove restoration. The ordinary work-area flow starts from a fresh chat;
  // remove only the remembered conversation selector before reloading so a
  // prior invocation cannot race the first "新对话" click and reopen its pane.
  await evaluate('Object.keys(localStorage).filter(key => key.startsWith("yoycode.active-session.v1:")).forEach(key => localStorage.removeItem(key));');
  await reload();
  await waitFor('!!document.querySelector(".rail-primary-new")', 'fresh work area App');
  const original = await evaluate('window.zcodeDesktop.settings.get()');
  const documents = path.join(fixture, 'generated');
  fs.mkdirSync(documents, { recursive: true });
  const wordPath = path.join(documents, '自动生成.docx');
  const htmlPath = path.join(documents, '结果页面.html');
  const html = '<!doctype html><html><head><meta charset="utf-8"><title>生成的页面</title><style>body{margin:0;min-height:100vh;padding:36px;box-sizing:border-box;font:24px system-ui;background:#eef2f6}input,button{font:inherit;padding:12px}h1{font-size:32px}</style></head><body><h1 id="result">生成的网页</h1><input id="name" placeholder="输入内容"><button id="apply" onclick="document.getElementById(\'result\').textContent=\'按钮已点击\';document.body.style.background=\'#32a875\'">应用</button></body></html>';
  let requests = closeOnly ? 7 : webOnly ? 2 : 0;
  let modelRequests = 0;
  let seededRemoteId;
  let browserId;
  let sessionId;
  const gates = new Map();
  const reports = [];
  const frameHashes = [];
  const server = http.createServer((request, response) => {
    if (request.method === 'GET') { response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }); response.end(html); return; }
    let body = '';
    request.on('data', chunk => { body += chunk.toString(); });
    request.on('end', () => {
      modelRequests += 1;
      const step = ++requests;
      const ids = [...body.matchAll(/browser_[a-f0-9]{16}/g)];
      if (ids.length) browserId = ids.at(-1)[0];
      const answer = () => {
        let action = step === 1 ? { name: 'create_docx', input: { path: wordPath, title: '自动展示的文档', body: 'WORK_AREA_WORD_MARKER 正文内容已经写入。' } }
          : step === 3 ? { name: 'write_file', input: { path: htmlPath, content: html } }
            : step === 4 ? { name: 'background_browser_open', input: { path: 'generated/结果页面.html' } }
              : step === 5 ? { name: 'background_browser_fill', input: { browserId, selector: '#name', value: '实时输入内容' } }
                : step === 6 ? { name: 'background_browser_click', input: { browserId, selector: '#apply' } }
                  : step === 8 ? { name: 'background_browser_inspect', input: { browserId: seededRemoteId } }
                    : step === 10 ? { name: 'background_browser_close', input: { browserId: seededRemoteId } } : null;
        if (closureFresh) action = step === 2 ? { name: 'background_browser_inspect', input: { browserId: seededRemoteId } } : step === 4 ? { name: 'background_browser_close', input: { browserId: seededRemoteId } } : null;
        response.writeHead(200, { 'content-type': 'text/event-stream' });
        const delta = action ? { tool_calls: [{ index: 0, id: `work-area-call-${step}`, type: 'function', function: { name: action.name, arguments: JSON.stringify(action.input) } }] }
          : { content: step === 2 ? 'WORD_GENERATION_FINISHED' : 'WEB_OPERATION_FINISHED' };
        response.end(`data: ${JSON.stringify({ choices: [{ delta }] })}\n\ndata: [DONE]\n\n`);
      };
      if (!closureFresh && [4, 5, 6, 7].includes(step)) gates.set(step, answer);
      else answer();
    });
  });
  const release = step => { assert.equal(typeof gates.get(step), 'function', `model step ${step} must be waiting`); gates.get(step)(); gates.delete(step); };
  async function record(name, action) {
    const ok = await check(`WORK AREA ${name}`, action);
    reports.push({ name, ok });
    assert.equal(ok, true, name);
  }
  async function waitGate(step) {
    for (let attempt = 0; attempt < 300 && !gates.has(step); attempt += 1) await new Promise(resolve => setTimeout(resolve, 50));
    assert.ok(gates.has(step), `model step ${step} did not arrive; requests=${requests}`);
  }
  const input = 'textarea[aria-label="输入任务或问题"]';
  async function submit(text) {
    await evaluate(`(() => { const field = document.querySelector(${JSON.stringify(input)}); Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype,'value').set.call(field,${JSON.stringify(text)}); field.dispatchEvent(new Event('input',{bubbles:true})); })()`);
    await settle();
    await waitFor('document.querySelector(".composer-send:not(.composer-stop)")?.disabled === false', 'ready send control');
    assert.equal(await evaluate('(()=>{const button=document.querySelector(".composer-send");const bounds=button.getBoundingClientRect();return !!document.elementFromPoint(bounds.left+bounds.width/2,bounds.top+bounds.height/2)?.closest(".composer-send")})()'), true, 'the send control must receive actual pointer input');
    await click('button[aria-label="发送消息"]');
  }
  const imageSource = () => evaluate('document.querySelector(".work-area-live-image")?.src || ""');
  async function imageHash() {
    const source = await imageSource();
    assert.ok(source.startsWith('data:image/png;base64,'));
    const bytes = Buffer.from(source.split(',')[1], 'base64');
    const hash = crypto.createHash('sha256').update(bytes).digest('hex');
    frameHashes.push(hash);
    return { hash, bytes };
  }
  const findControlled = () => webContents.getAllWebContents().find(contents => !contents.isDestroyed() && contents.getURL().startsWith('file:') && decodeURIComponent(new URL(contents.getURL()).pathname).endsWith('/generated/结果页面.html'));
  try {
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const provider = { id: 'work-area-fixture', type: 'custom', label: 'Work area fixture', apiFormat: 'openai-chat', baseUrl: `http://127.0.0.1:${server.address().port}`, model: 'fixture', models: [{ id: 'fixture' }] };
    await evaluate("window.zcodeDesktop.secrets.setApiKey('work-area-fixture','test-only')");
    await evaluate(`window.zcodeDesktop.settings.set(${JSON.stringify({ ...original, approval: 'auto', activeProviderId: provider.id, providers: [...original.providers.filter(item => item.id !== provider.id), provider], recentWorkspaces: [fixture], preferences: { ...original.preferences, toolScope: 'full', requestTimeoutMs: 30000, 'gen.turnNotify': 'never', 'gen.permissionNotify': false } })})`);
    await reload();
    await waitFor('!!document.querySelector(".rail-primary-new")', 'work area App');
    await waitFor('document.querySelector(".composer-send")?.getAttribute("aria-busy") !== "true"', 'work area session restore');
    await evaluate('window.workAreaReviewEvents=[];window.workAreaReviewUnsubscribe=window.zcodeDesktop.agent.onEvent(event=>{if(["bridge_ready","turn_done","error"].includes(event.type))window.workAreaReviewEvents.push(event)});undefined');
    await click('.rail-primary-new');
    await waitFor(`!!document.querySelector(${JSON.stringify(input)})`, 'work area composer');
    await waitFor('!!document.querySelector(".preview-sidebar") === false', 'fresh work area conversation');
    if (closeOnly) {
      sessionId = JSON.parse(fs.readFileSync(path.join(output, 'production-web.json'), 'utf8')).sessionId;
      const selector = `[data-session-id="${sessionId}"] .rail-convo`;
      await waitFor(`!!document.querySelector(${JSON.stringify(selector)})`, 'existing fixture conversation');
      await click(selector);
      await waitFor(`!!document.querySelector(${JSON.stringify(input)})`, 'closure composer');
    }
    if (closureFresh) {
      await submit('准备操作应用。');
      await waitFor('window.workAreaReviewEvents.some(event=>event.type==="turn_done")', 'prepared application session');
      sessionId = await evaluate('window.workAreaReviewEvents.find(event=>event.type==="bridge_ready")?.sessionId');
      assert.ok(sessionId);
    }
    if (!closeOnly && !closureFresh) {
    if (!webOnly) {
    await record('no persistent right column and no application/type chooser', async () => {
      assert.equal(await evaluate('!!document.querySelector(".preview-sidebar")'), false);
      assert.equal(await evaluate('getComputedStyle(document.querySelector(".chat-shell")).getPropertyValue("--context-w").trim()'), '0px');
      assert.equal(await evaluate('document.querySelectorAll(".sidebar-app-card,.sidebar-launcher").length'), 0);
    });
    await record('a real CLI Word creation automatically expands and renders the completed document', async () => {
      await submit('写一个 Word 文档，并把结果给我看到。');
      await waitFor('document.querySelector(".docx-preview-container")?.textContent.includes("WORK_AREA_WORD_MARKER")', 'automatic Word result');
      await waitFor('document.body.textContent.includes("WORD_GENERATION_FINISHED")', 'Word final response');
      await waitFor('window.workAreaReviewEvents.some(event=>event.type==="turn_done" && event.status==="ok")', 'completed Word turn');
      await settle();
      const paper = await evaluate('(()=>{const page=document.querySelector("section.docx-preview-doc").getBoundingClientRect();const viewport=document.querySelector(".docx-preview-wrapper").getBoundingClientRect();return {left:page.left,right:page.right,viewportLeft:viewport.left,viewportRight:viewport.right}})()');
      assert.ok(paper.left >= paper.viewportLeft && paper.right <= paper.viewportRight, JSON.stringify(paper));
      assert.equal(fs.readFileSync(wordPath).subarray(0, 2).toString(), 'PK');
      assert.equal(await evaluate('document.querySelectorAll(".sidebar-app-card,.sidebar-launcher").length'), 0);
      sessionId = await evaluate('window.workAreaReviewEvents.find(event=>event.type==="bridge_ready")?.sessionId');
      assert.ok(sessionId);
      await capture('work-area-word-automatic');
    });
    await record('the right result column is docked and can be stretched', async () => {
      const before = await evaluate('document.querySelector(".preview-sidebar").getBoundingClientRect().width');
      // At narrow test widths the default pane may already be at maxAux. Shrink
      // once first, then grow it again so the assertion exercises both the
      // keyboard resize path and the upper bound instead of depending on a
      // particular viewport width.
      await evaluate('document.querySelector(".preview-resize-handle").dispatchEvent(new KeyboardEvent("keydown",{key:"ArrowRight",bubbles:true}))');
      await settle();
      const reduced = await evaluate('document.querySelector(".preview-sidebar").getBoundingClientRect().width');
      await evaluate('document.querySelector(".preview-resize-handle").dispatchEvent(new KeyboardEvent("keydown",{key:"ArrowLeft",bubbles:true}))');
      await settle();
      const geometry = await evaluate('(()=>{const bounds=document.querySelector(".preview-sidebar").getBoundingClientRect();return {width:bounds.width,right:bounds.right,viewport:window.innerWidth}})()');
      assert.ok(reduced < before, JSON.stringify({ before, reduced }));
      assert.ok(geometry.width > reduced, JSON.stringify({ before, reduced, geometry }));
      assert.ok(Math.abs(geometry.right - geometry.viewport) < 2, JSON.stringify(geometry));
    });
    }
    if (wordOnly) return;
    await record('HTML generated by the same agent automatically appears before any browser-control action', async () => {
      await submit('画一个网页，打开给我看，再在里面输入内容并点击应用按钮。');
      await waitGate(4);
      sessionId = await evaluate('window.workAreaReviewEvents.find(event=>event.type==="bridge_ready")?.sessionId');
      await waitFor('document.querySelector(".preview-tab.active")?.textContent.includes("结果页面.html")', 'automatic generated HTML result');
      assert.equal(fs.readFileSync(htmlPath, 'utf8'), html);
    });
    let controlled;
    let firstSource;
    await record('agent browser control displays the same live page without loading a clone', async () => {
      release(4);
      await waitGate(5);
      await waitFor('document.querySelector(".work-area-live-image")?.naturalWidth > 0', 'initial live browser pixels');
      controlled = findControlled();
      assert.ok(controlled);
      assert.equal(webContents.getAllWebContents().filter(contents => !contents.isDestroyed() && contents.getURL() === controlled.getURL()).length, 1);
      firstSource = await imageSource();
      await imageHash();
      await capture('work-area-live-before');
    });
    await record('trusted agent fill changes both the controlled DOM and the visible real-time pixels', async () => {
      release(5);
      await waitGate(6);
      assert.equal(await controlled.executeJavaScript('document.getElementById("name").value'), '实时输入内容');
      await waitFor(`document.querySelector(".work-area-live-image")?.naturalWidth > 0 && document.querySelector(".work-area-live-image")?.src !== ${JSON.stringify(firstSource)}`, 'filled live frame');
      await imageHash();
      await capture('work-area-live-filled');
    });
    await record('agent click updates the live displayed page to the actual green result', async () => {
      release(6);
      await waitGate(7);
      assert.equal(await controlled.executeJavaScript('document.getElementById("result").textContent'), '按钮已点击');
      let matched = false;
      for (let attempt = 0; attempt < 60; attempt += 1) {
        const frame = await imageHash();
        const pixel = await sharp(frame.bytes).extract({ left: 5, top: 5, width: 1, height: 1 }).removeAlpha().raw().toBuffer();
        if (pixel[0] === 50 && pixel[1] === 168 && pixel[2] === 117) { matched = true; break; }
        await new Promise(resolve => setTimeout(resolve, 50));
      }
      assert.equal(matched, true, 'live PNG must contain the actual changed page background');
      await capture('work-area-live-clicked');
      release(7);
      await waitFor('document.body.textContent.includes("WEB_OPERATION_FINISHED")', 'web final response');
    });
    await record('hiding and reopening the result preserves the operated page and the latest frame', async () => {
      await evaluate('document.querySelector(".sidebar-apps-header button").click()');
      await waitFor('!document.querySelector(".preview-sidebar")', 'collapsed result area');
      assert.equal(controlled.isDestroyed(), false);
      await click('button[aria-label="展开结果栏"]');
      await waitFor('document.querySelector(".work-area-live-image")?.naturalWidth > 0', 'restored live page');
      assert.equal(await controlled.executeJavaScript('document.getElementById("name").value'), '实时输入内容');
      assert.equal(await controlled.executeJavaScript('document.getElementById("result").textContent'), '按钮已点击');
      await capture('work-area-live-restored');
    });
    await record('returning to the conversation restores its same running application', async () => {
      const identity = controlled.id;
      await click('.rail-primary-new');
      await waitFor('!document.querySelector(".preview-sidebar")', 'result scoped away from new chat');
      const selector = `[data-session-id="${sessionId}"] .rail-convo`;
      await waitFor(`!!document.querySelector(${JSON.stringify(selector)})`, 'original conversation in rail');
      await click(selector);
      await waitFor('document.querySelector(".work-area-live-image")?.naturalWidth > 0', 'restored conversation live app');
      assert.equal(controlled.id, identity);
      assert.equal(await controlled.executeJavaScript('document.getElementById("name").value'), '实时输入内容');
    });
    if (!webOnly) {
    await record('a crashed page exposes reconnect and resumes the same recovered browser', async () => {
      const identity = controlled.id;
      const previous = await imageSource();
      const crashed = expectRendererCrash(controlled);
      controlled.forcefullyCrashRenderer();
      await crashed;
      await waitFor('!!document.querySelector(".work-area-live .work-area-live-recovery button")', 'recoverable crashed page');
      assert.equal(await evaluate('document.querySelector(".work-area-live-status")?.textContent.includes("操作已结束")'), false);
      await new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('crashed page reload did not finish')), 10000);
        controlled.once('did-finish-load', () => { clearTimeout(timer); resolve(); });
        controlled.reload();
      });
      await waitFor('document.querySelector(".work-area-live .work-area-live-recovery button")?.disabled === false', 'crash reconnect control');
      await click('.work-area-live .work-area-live-recovery button');
      await waitFor(`document.querySelector(".work-area-live-image")?.naturalWidth > 0 && document.querySelector(".work-area-live-image")?.src !== ${JSON.stringify(previous)} && !document.querySelector(".work-area-live [role=alert]")`, 'recovered browser pixels');
      assert.equal(controlled.id, identity);
      assert.equal(await controlled.executeJavaScript('document.getElementById("result").textContent'), '生成的网页');
      await capture('work-area-crash-recovered');
    });
    }
    }
    await record('closing an application while its panel is hidden leaves a finished result instead of a reconnect error', async () => {
      const seeded = await evaluate(`window.zcodeDesktop.backgroundBrowser.execute('background_browser_open',{url:${JSON.stringify(`http://127.0.0.1:${server.address().port}/application`)}},${JSON.stringify(sessionId)})`);
      assert.equal(seeded.ok, true);
      seededRemoteId = seeded.data.browserId;
      await submit('打开一个新的网页应用。');
      await waitFor(`window.workAreaReviewEvents.filter(event=>event.type==="turn_done").length >= ${closureFresh ? 2 : closeOnly ? 1 : webOnly ? 2 : 3}`, 'remote application turn');
      const remote = webContents.getAllWebContents().find(contents => !contents.isDestroyed() && contents.getURL() === `http://127.0.0.1:${server.address().port}/application`);
      assert.ok(remote);
      await waitFor(`document.querySelector(${JSON.stringify(`.work-area-live[data-live-browser="${seededRemoteId}"]`)})?.querySelector('img')?.naturalWidth > 0`, 'remote app pixels');
      await evaluate('document.querySelector(".sidebar-apps-header button").click()');
      await submit('关闭刚才的网页应用。');
      await waitFor(`window.workAreaReviewEvents.filter(event=>event.type==="turn_done").length >= ${closureFresh ? 3 : closeOnly ? 2 : webOnly ? 3 : 4}`, 'closed application turn');
      assert.equal(remote.isDestroyed(), true);
      await click('button[aria-label="展开结果栏"]');
      await waitFor('document.querySelector(".work-area-live-status")?.textContent.includes("操作已结束")', 'durable closed state');
      assert.equal(await evaluate('!!document.querySelector(".work-area-live [role=alert]")'), false);
      await capture('work-area-closed-result');
    });
  } finally {
    for (const release of gates.values()) release();
    if (sessionId) await evaluate(`window.zcodeDesktop.agent.cancel(${JSON.stringify(sessionId)})`).catch(() => undefined);
    await evaluate(`window.zcodeDesktop.settings.set(${JSON.stringify(original)})`).catch(() => undefined);
    await reload().catch(() => undefined);
    server.closeAllConnections();
    if (server.listening) await new Promise(resolve => server.close(resolve));
    const reportName = closureFresh ? 'production-closure-fresh.json' : wordOnly ? 'production-word.json' : closeOnly ? recoveryAudit ? 'production-closure-recovered.json' : 'production-closure.json' : webOnly ? 'production-web.json' : recoveryAudit ? 'production-recovery.json' : 'production.json';
    fs.writeFileSync(path.join(output, reportName), JSON.stringify({ passed: reports.length === (closureFresh ? 1 : wordOnly ? 3 : closeOnly ? 1 : webOnly ? 7 : 11) && reports.every(report => report.ok), reports, modelRequests, fixtureStep: requests, sessionId, frameHashes: [...new Set(frameHashes)], actualCLI: true, actualPreloadAndIPC: true, localModelFixture: true, seededLoopbackViaUserInterface: !wordOnly, skippedPreviouslyVerifiedWordScenario: webOnly || closeOnly || closureFresh }, null, 2));
  }
};
