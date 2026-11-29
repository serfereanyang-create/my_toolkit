'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const crypto = require('node:crypto');
const sharp = require('sharp');

module.exports = async function backgroundAppResultChecks({ appWindow, evaluate, click, waitFor, settle, check, capture, fixture, reload }) {
  const output = path.join(__dirname, '..', 'out', 'agent-work-area-review');
  const original = await evaluate('window.zcodeDesktop.settings.get()');
  const reports = [];
  const automatic = process.argv.includes('--work-area-auto-frame-only');
  const frames = [];
  const providerFrameHashes = new Set();
  const gates = new Map();
  let modelRequests = 0;
  let sessionId;
  let appId;
  let stopping = false;
  const cleanupErrors = [];
  const project = path.join(fixture, 'background-preview');
  fs.mkdirSync(project, { recursive: true });
  for (const name of ['package.json', 'main.cjs', 'preload.cjs', 'index.html']) fs.copyFileSync(path.join(__dirname, '..', 'tests', 'fixtures', 'background-app', name), path.join(project, name));
  const server = http.createServer((request, response) => {
    let body = '';
    request.on('data', chunk => { body += chunk.toString(); });
    request.on('end', () => {
      void (async () => {
        const payload = JSON.parse(body);
        for (const message of payload.messages) {
          for (const part of Array.isArray(message.content) ? message.content : []) {
            const url = part.type === 'image_url' && part.image_url?.url;
            if (typeof url === 'string' && url.startsWith('data:image/png;base64,')) providerFrameHashes.add(crypto.createHash('sha256').update(Buffer.from(url.split(',')[1], 'base64')).digest('hex'));
          }
        }
        const step = ++modelRequests;
        if (step > 1) {
          const opened = await evaluate('window.backgroundResultEvents.find(event => event.type === "tool_result" && event.tool === "background_app_open" && event.ok === true)');
          assert.ok(opened?.data?.appId, 'Use the successful host result identity, never a UUID guessed from request prose');
          appId = opened.data.appId;
          sessionId = opened.sessionId;
        }
        let action = step === 1 ? { name: 'background_app_open', input: { path: 'background-preview', width: 960, height: 640 } }
          : step === 2 ? { name: 'background_app_screenshot', input: { appId } }
            : step === 3 ? { name: 'background_app_fill', input: { appId, selector: '#name', value: '结果栏应用' } }
              : step === 4 ? { name: 'background_app_click', input: { appId, selector: '#submit' } }
                : step === 5 ? { name: 'background_app_inspect', input: { appId } }
                  : step === 6 ? { name: 'background_app_screenshot', input: { appId } }
                    : step === 7 ? { name: 'background_app_close', input: { appId } } : null;
        if (automatic) action = step === 1 ? { name: 'background_app_open', input: { path: 'background-preview', width: 960, height: 640 } }
          : step === 2 ? { name: 'background_app_fill', input: { appId, selector: '#name', value: '结果栏应用' } }
            : step === 3 ? { name: 'background_app_click', input: { appId, selector: '#submit' } }
              : step === 4 ? { name: 'background_app_inspect', input: { appId } }
                : step === 5 ? { name: 'background_app_close', input: { appId } } : null;
        assert.ok(step <= (automatic ? 6 : 8), 'The fixture must not silently retry a failed tool');
        const answer = () => {
          if (response.destroyed || stopping) { response.end(); return; }
          const delta = action
            ? { tool_calls: [{ index: 0, id: `background-app-call-${step}`, type: 'function', function: { name: action.name, arguments: JSON.stringify(action.input) } }] }
            : { content: 'BACKGROUND_APP_SCREENSHOT_DONE' };
          response.writeHead(200, { 'content-type': 'text/event-stream' });
          response.end(`data: ${JSON.stringify({ choices: [{ delta }] })}\n\ndata: [DONE]\n\n`);
        };
        if (step === 3 || step === (automatic ? 5 : 7)) gates.set(step, answer);
        else answer();
      })().catch(error => { response.writeHead(500, { 'content-type': 'application/json' }); response.end(JSON.stringify({ error: { message: error.message } })); });
    });
  });
  async function gate(step) {
    for (let attempt = 0; attempt < 300 && !gates.has(step); attempt += 1) await new Promise(resolve => setTimeout(resolve, 50));
    assert.ok(gates.has(step), `Expected model step ${step}; observed ${modelRequests}`);
    const failures = await evaluate('window.backgroundResultEvents.filter(event => event.type === "tool_result" && event.ok === false).map(event => ({tool:event.tool,output:event.output}))');
    assert.deepEqual(failures, [], 'Every underlying application operation must actually succeed');
  }
  function release(step) { const answer = gates.get(step); assert.equal(typeof answer, 'function'); gates.delete(step); answer(); }
  async function record(name, action) { const ok = await check(`BACKGROUND RESULT ${name}`, action); reports.push({ name, ok }); assert.equal(ok, true, name); }
  const hash = bytes => crypto.createHash('sha256').update(bytes).digest('hex');
  async function displayedFrame() {
    const result = await evaluate('window.backgroundResultEvents.filter(event => event.type === "tool_result" && event.tool.startsWith("background_app_") && event.data?.computerImage && event.ok === true).at(-1)');
    assert.ok(result?.data?.computerImage?.path);
    const image = result.data.computerImage;
    const filePath = path.resolve(fixture, image.path);
    assert.ok(!path.relative(fixture, filePath).startsWith('..'));
    const png = Buffer.from(image.data, 'base64');
    assert.equal(hash(fs.readFileSync(filePath)), hash(png));
    await waitFor(`(() => { const image = document.querySelector('.preview-sidebar .image-preview-img'); return image?.complete && image.naturalWidth > 500 && image.currentSrc.includes(${JSON.stringify(encodeURIComponent(path.basename(image.path)))}); })()`, 'actual application PNG visible in the result area');
    const shown = await evaluate('(() => { const image = document.querySelector(".preview-sidebar .image-preview-img"); return {src:image.currentSrc,width:image.naturalWidth,height:image.naturalHeight,tabId:document.querySelector(".preview-tab.active")?.dataset.previewTabId}; })()');
    const displayed = await appWindow.webContents.session.fetch(shown.src);
    assert.equal(displayed.ok, true);
    assert.equal(hash(Buffer.from(await displayed.arrayBuffer())), hash(png), 'Displayed bytes must match the actual host screenshot and the file on disk');
    assert.equal(shown.width, result.data.width);
    assert.equal(shown.height, result.data.height);
    assert.ok(result.data.windows.every(window => !window.visible && !window.focused));
    frames.push({ sha256: hash(png), path: image.path, width: shown.width, height: shown.height, tabId: shown.tabId });
    return { png, tabId: shown.tabId };
  }
  try {
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const provider = { id: 'background-result-fixture', type: 'custom', label: 'Background result fixture', apiFormat: 'openai-chat', baseUrl: `http://127.0.0.1:${server.address().port}`, model: 'fixture', models: [{ id: 'fixture' }] };
    await evaluate("window.zcodeDesktop.secrets.setApiKey('background-result-fixture','test-only')");
    await evaluate(`window.zcodeDesktop.settings.set(${JSON.stringify({ ...original, approval: 'auto', activeProviderId: provider.id, providers: [...original.providers.filter(item => item.id !== provider.id), provider], recentWorkspaces: [fixture], preferences: { ...original.preferences, toolScope: 'full', requestTimeoutMs: 30000, 'gen.turnNotify': 'never', 'gen.permissionNotify': false } })})`);
    await reload();
    await waitFor('!!document.querySelector(".rail-primary-new")', 'background result App');
    await waitFor('document.querySelector("button[aria-label=发送消息]")?.getAttribute("title") !== "正在恢复会话"', 'background result startup restore');
    await evaluate('window.backgroundResultEvents=[];window.backgroundResultUnsubscribe=window.zcodeDesktop.agent.onEvent(event=>window.backgroundResultEvents.push(event));undefined');
    await click('.rail-primary-new');
    await waitFor('!!document.querySelector("textarea[aria-label=输入任务或问题]")', 'background result composer');
    await evaluate('(() => { const field = document.querySelector("textarea[aria-label=输入任务或问题]"); Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype,"value").set.call(field,"启动后台应用，先截图，再填写并点击，然后截图并结束应用。"); field.dispatchEvent(new Event("input",{bubbles:true})); })()');
    await settle();
    await waitFor('document.querySelector("button[aria-label=发送消息]")?.disabled === false', 'background result send');
    await click('button[aria-label="发送消息"]');
    let initial;
    await record('a real hidden application screenshot automatically appears in the result area', async () => {
      await gate(3);
      initial = await displayedFrame();
      assert.equal(await evaluate('document.querySelectorAll(".sidebar-app-card,.sidebar-launcher").length'), 0);
      await capture('background-app-result-initial');
    });
    release(3);
    await record('fill and click change the real IPC result and refresh the same screenshot tab', async () => {
      await gate(automatic ? 5 : 7);
      await waitFor('document.querySelector(".preview-sidebar .image-preview-img")?.complete === true', 'updated application image');
      const current = await displayedFrame();
      assert.equal(current.tabId, initial.tabId);
      assert.equal(await evaluate('document.querySelectorAll(".preview-tab").length'), 1);
      assert.notEqual(hash(current.png), hash(initial.png));
      const inspected = await evaluate('window.backgroundResultEvents.find(event => event.type === "tool_result" && event.tool === "background_app_inspect")');
      assert.match(inspected.data.snapshot.text, /真实 IPC：结果栏应用/);
      const pixels = await sharp(current.png).removeAlpha().raw().toBuffer();
      let green = 0;
      for (let position = 0; position < pixels.length; position += 3) if (pixels[position] === 32 && pixels[position + 1] === 71 && pixels[position + 2] === 59) green += 1;
      assert.ok(green > 1000, `The displayed image must contain the actual changed application surface: ${green} matching pixels`);
      await capture('background-app-result-updated');
    });
    release(automatic ? 5 : 7);
    await record('closing the owned application retains its last screenshot', async () => {
      await waitFor('window.backgroundResultEvents.some(event => event.type === "turn_done" && event.status === "ok") && document.body.textContent.includes("BACKGROUND_APP_SCREENSHOT_DONE")', 'completed background application turn');
      const closed = await evaluate('window.backgroundResultEvents.find(event => event.type === "tool_result" && event.tool === "background_app_close")');
      assert.equal(closed.ok, true);
      assert.equal((await evaluate(`window.zcodeDesktop.backgroundApp.execute("background_app_inspect",${JSON.stringify({ appId })},${JSON.stringify(sessionId)})`)).ok, false);
      await displayedFrame();
      assert.equal(modelRequests, automatic ? 6 : 8);
      if (automatic) {
        assert.equal(await evaluate('window.backgroundResultEvents.filter(event => event.type === "tool_result" && event.tool === "background_app_screenshot").length'), 0);
        assert.equal(new Set(frames.map(frame => frame.path)).size, 1, 'Input-driven previews replace only one current-frame file');
        assert.ok(frames.every(frame => providerFrameHashes.has(frame.sha256)), 'The actual model HTTP requests must contain the same automatic frames displayed to the user');
        const saved = await evaluate(`window.zcodeDesktop.sessions.load(${JSON.stringify(sessionId)})`);
        assert.ok(saved.toolCalls.every(call => !call.data?.computerImage?.data), 'Persisted call records retain paths, not image base64');
      }
    });
    await record('returning to the conversation restores the final screenshot without restarting the application', async () => {
      await click('.rail-primary-new');
      await waitFor('!document.querySelector(".preview-sidebar")', 'new chat isolates the application result');
      const selector = `[data-session-id="${sessionId}"] .rail-convo`;
      await waitFor(`!!document.querySelector(${JSON.stringify(selector)})`, 'original application conversation');
      await click(selector);
      const restored = await displayedFrame();
      assert.equal(restored.tabId, initial.tabId);
      assert.equal(modelRequests, automatic ? 6 : 8);
      await capture('background-app-result-restored');
    });
  } finally {
    stopping = true;
    for (const answer of gates.values()) answer();
    gates.clear();
    const ids = await evaluate('window.backgroundResultEvents?.filter(event => event.type === "bridge_ready").map(event => event.sessionId).filter(Boolean) || []').catch(() => []);
    for (const owner of new Set([...ids, sessionId].filter(Boolean))) {
      try { await evaluate(`window.zcodeDesktop.agent.stopSession(${JSON.stringify(owner)})`); }
      catch (error) { cleanupErrors.push(error.message); }
    }
    try { await evaluate('window.backgroundResultUnsubscribe?.();undefined'); }
    catch (error) { cleanupErrors.push(error.message); }
    try { await evaluate(`window.zcodeDesktop.settings.set(${JSON.stringify(original)})`); }
    catch (error) { cleanupErrors.push(error.message); }
    server.closeAllConnections();
    if (server.listening) await new Promise(resolve => server.close(resolve));
    fs.writeFileSync(path.join(output, automatic ? 'production-background-auto-result.json' : 'production-background-result-verified.json'), JSON.stringify({ passed: reports.length === 4 && reports.every(item => item.ok) && cleanupErrors.length === 0, reports, modelRequests, sessionId, appId, frames, providerFrameHashes: [...providerFrameHashes], cleanupErrors, presentationMode: automatic ? 'after-each-input' : 'explicit-tool-screenshots', continuousApplicationStream: false }, null, 2));
    assert.deepEqual(cleanupErrors, []);
  }
};
