'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const { webContents, BrowserWindow } = require('electron');
const { captureOffscreenPage } = require('../electron/offscreen-capture.cjs');
const { previewPage } = require('../electron/preview-pages.cjs');

module.exports = async function previewPaneChecks({ appWindow, evaluate, click, waitFor, settle, check, expectRendererCrash, ownedDirectory, reload }) {
  const output = path.resolve(__dirname, '../out/preview-pane-review');
  fs.mkdirSync(output, { recursive: true });
  const records = [];
  const requests = [];
  const screenshotLimitations = [];
  const servers = [];
  const sockets = new Set();
  let observedNetworkFailure = false;
  let observedRendererCrash = false;
  const icon = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aD1sAAAAASUVORK5CYII=', 'base64');
  let heldResponse;
  let holdNext = true;
  let broken = true;
  const page = (name, color = '#f0f2f4') => `<!doctype html><html><head><title>${name}</title><link rel="icon" href="/favicon.png"><style>html,body{margin:0;min-height:100%;background:${color};font:16px system-ui;color:#252525}main{padding:28px}a{color:#333}</style></head><body><main><h1>${name}</h1><p>侧栏浏览器 · 本地验证</p><a href="/second">下一页</a><input id="draft" value="保留输入"></main><script>setTimeout(()=>{document.body.style.backgroundColor='rgb(238, 242, 246)';document.documentElement.style.backgroundColor='rgb(238, 242, 246)'},300)</script></body></html>`;
  const handler = (req, res) => {
    requests.push({ url: req.url, method: req.method });
    if (req.url === '/favicon.png' || req.url === '/favicon.ico') { res.writeHead(200, { 'Content-Type': 'image/png' }); res.end(icon); return; }
    if (req.url === '/held' && holdNext) { holdNext = false; heldResponse = res; return; }
    if (req.url === '/broken' && broken) { req.socket.destroy(); return; }
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(page(req.url === '/second' ? 'SECOND_PREVIEW' : 'FIRST_PREVIEW'));
  };
  async function listen(port = 0) {
    const server = http.createServer(handler);
    server.on('connection', socket => { sockets.add(socket); socket.on('close', () => sockets.delete(socket)); });
    await new Promise((resolve, reject) => { server.once('error', reject); server.listen(port, '127.0.0.1', resolve); });
    servers.push(server);
    return server;
  }
  const domClick = selector => evaluate(`document.querySelector(${JSON.stringify('.preview-sidebar ' + selector)}).click()`);
  const input = async (selector, value) => { await evaluate(`(() => {const el=document.querySelector(${JSON.stringify(selector)});Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(el,${JSON.stringify(value)});el.dispatchEvent(new Event('input',{bubbles:true}));})()`); await settle(); };
  async function openWeb(url) {
    assert.equal(await evaluate('!!document.querySelector(".preview-sidebar")'), true, 'file result opens the unified output sidebar');
    if (!await evaluate('!!document.querySelector(".sidebar-launcher")')) await domClick('button[aria-label="添加小窗应用"]');
    await input('#sidebar-app-url', url);
    await evaluate('document.querySelector(".sidebar-url-form").requestSubmit()');
    await waitFor('!!document.querySelector(".sidebar-browser-address")', 'browser toolbar');
  }
  async function navigate(url) { await input('.sidebar-browser-address input', url); await evaluate('document.querySelector(".sidebar-browser-address").requestSubmit()'); }
  async function poll(probe, label) {
    for (let i = 0; i < 150; i++) { const result = await probe(); if (result) return result; await new Promise(resolve => setTimeout(resolve, 40)); }
    throw new Error(`Timed out: ${label}`);
  }
  const guests = () => appWindow.contentView.children.map(view => view.webContents).filter(wc => wc && !wc.isDestroyed());
  const body = wc => wc.executeJavaScript('document.body?.textContent || ""').catch(() => '');
  const pageKind = wc => wc.executeJavaScript('document.body?.dataset.previewPage || ""').catch(() => '');
  async function record(name, action) { const ok = await check(`PREVIEW ${name}`, action); records.push({ name, ok }); assert.equal(ok, true, name); }
  async function captureGuest(wc, name) {
    const ownedDebugger = !wc.debugger.isAttached();
    if (ownedDebugger) wc.debugger.attach('1.3');
    const rect = appWindow.contentView.children.find(view => view.webContents === wc).getBounds();
    try {
      await wc.debugger.sendCommand('Emulation.setDeviceMetricsOverride', { width: rect.width, height: rect.height, deviceScaleFactor: 1, mobile: false });
      const { png } = await captureOffscreenPage(wc, { checkpoint: 'layout', timeoutMs: 5000 });
      fs.writeFileSync(path.join(output, name + '.png'), png);
    } catch (error) {
      screenshotLimitations.push({ name, error: error.message });
    } finally {
      await wc.debugger.sendCommand('Emulation.clearDeviceMetricsOverride').catch(() => {});
      if (ownedDebugger && wc.debugger.isAttached()) wc.debugger.detach();
    }
  }
  let guest;
  try {
    const server = await listen();
    const base = `http://127.0.0.1:${server.address().port}`;
    const workspace = ownedDirectory('preview-pane-workspace');
    fs.writeFileSync(path.join(workspace, 'index.html'), page('LOCAL_HTML_PREVIEW'));
    fs.writeFileSync(path.join(workspace, 'package.json'), JSON.stringify({ name: 'preview-pane-review', private: true }));
    await evaluate(`window.zcodeDesktop.workspace.setRoot(${JSON.stringify(workspace)})`);
    await reload();
    await waitFor('document.querySelector(".rail-workspace")?.textContent.trim() === "preview-pane-workspace"', 'preview workspace');
    await click('.rail button[aria-label="新标签页"]');
    await waitFor('!!document.querySelector(".newtab-page")', 'new tab for files');
    await click('[data-newtab-action="files"]');
    await waitFor('document.querySelector(".file-tree")?.textContent.includes("index.html")', 'real HTML file');
    await evaluate('[...document.querySelectorAll(".file-tree button")].find(button=>button.textContent.trim()==="index.html").click()');
    await waitFor('!!document.querySelector(".preview-sidebar")', 'automatic file result sidebar');
    await evaluate('window.previewEvents=[]; window.previewUnsubscribe=window.zcodeDesktop.preview.onState(state=>window.previewEvents.push(state)); true');
    await record('local waiting page becomes the real page without a network placeholder', async () => {
      await openWeb(base + '/held');
      await poll(() => heldResponse, 'held HTTP request');
      // executeJavaScript waits for the pending navigation to finish. Querying
      // the placeholder that way deadlocks this held response until the real
      // 30s load timeout fires. Observe the production waiting event instead.
      await waitFor('window.previewEvents.some(state=>state.nativePage==="waiting" && state.paneId?.startsWith("sidebar-browser-"))', 'local waiting page state');
      guest = guests().at(-1);
      assert.ok(guest, 'new browser native contents');
      assert.equal(await evaluate('!!document.querySelector("button[aria-label=停止加载]")'), true);
      heldResponse.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }); heldResponse.end(page('FIRST_PREVIEW'));
      await poll(async () => (await body(guest)).includes('FIRST_PREVIEW'), 'first real page');
      await waitFor('!!document.querySelector("button[aria-label=刷新预览]")', 'ready browser controls');
      assert.equal(await evaluate('document.querySelector(".sidebar-browser-address input").value'), base + '/held');
      assert.equal(await evaluate('document.querySelector(".preview-sidebar button[aria-label=后退]").disabled'), true);
    });
    await record('page color sampling, favicon and actual browser isolation', async () => {
      await waitFor('document.querySelector(".browser-pane")?.style.getPropertyValue("--preview-page-top") === "rgb(238, 242, 246)"', 'delayed page color');
      await waitFor('document.querySelector(".preview-tab.active .preview-tab-favicon")?.naturalWidth > 0', 'bounded favicon');
      const prefs = guest.getLastWebPreferences();
      assert.equal(prefs.sandbox, true); assert.equal(prefs.nodeIntegration, false); assert.equal(prefs.contextIsolation, true);
      assert.equal(await guest.executeJavaScript('typeof window.zcodeDesktop'), 'undefined');
      await captureGuest(guest, 'ready-page');
      const bounds = appWindow.contentView.children.find(view => view.webContents === guest).getBounds();
      assert.ok(bounds.width > 100 && bounds.height > 100);
      records.push({ name: 'native-view-bounds', ok: true, bounds });
      fs.writeFileSync(path.join(output, 'toolbar.png'), (await captureOffscreenPage(appWindow.webContents)).png);
    });
    await record('back and forward skip local placeholder pages', async () => {
      await guest.executeJavaScript('document.querySelector("a").click()');
      await poll(async () => (await body(guest)).includes('SECOND_PREVIEW'), 'second page');
      await waitFor('document.querySelector(".preview-sidebar button[aria-label=后退]")?.disabled === false', 'back enabled');
      await domClick('button[aria-label="后退"]');
      await poll(async () => guest.getURL() === base + '/held' && (await pageKind(guest)) === '', 'real back page');
      // The held endpoint must respond on this second visit as well.
      if (heldResponse && !heldResponse.writableEnded) { heldResponse.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }); heldResponse.end(page('FIRST_PREVIEW')); }
      await domClick('button[aria-label="前进"]');
      await poll(async () => (await body(guest)).includes('SECOND_PREVIEW'), 'real forward page');
    });
    await record('connection refusal recovers after a real local server starts', async () => {
      const reservation = http.createServer();
      await new Promise(resolve => reservation.listen(0, '127.0.0.1', resolve));
      const port = reservation.address().port;
      await new Promise(resolve => reservation.close(resolve));
      await navigate(`http://127.0.0.1:${port}/first`);
      await poll(async () => await pageKind(guest) === 'retry', 'real connection refused retry page');
      observedNetworkFailure = true;
      await listen(port);
      await poll(async () => (await body(guest)).includes('FIRST_PREVIEW'), 'recovered page');
      await waitFor('!document.querySelector(".preview-load-progress")', 'recovery complete');
      assert.equal(await evaluate('window.previewEvents.some(e=>e.nativePage==="retry" && e.retryAttempt===1)'), true);
      assert.equal(await evaluate('document.querySelector(".sidebar-browser-address input").value'), `http://127.0.0.1:${port}/first`);
    });
    await record('a terminal network error shows a local page and refresh really retries', async () => {
      await navigate(base + '/broken');
      await poll(async () => await pageKind(guest) === 'error', 'terminal error page');
      await waitFor('!!document.querySelector("button[aria-label=刷新预览]")', 'error reload control');
      await captureGuest(guest, 'error');
      assert.equal(await evaluate('document.querySelector(".sidebar-browser-address input").value'), base + '/broken');
      broken = false;
      await domClick('button[aria-label="刷新预览"]');
      await poll(async () => (await body(guest)).includes('FIRST_PREVIEW'), 'explicit refresh after error');
      assert.equal(guest.getURL(), base + '/broken');
      assert.ok(requests.filter(request => request.url === '/broken').length >= 2);
      await navigate(base + '/first');
      await poll(async () => (await body(guest)).includes('FIRST_PREVIEW'), 'replacement after error');
    });
    await record('stop cancels pending requests and does not strand the toolbar', async () => {
      heldResponse = null;
      holdNext = true;
      await navigate(base + '/held');
      await poll(() => heldResponse, 'held request to cancel');
      await domClick('button[aria-label="停止加载"]');
      await poll(async () => await pageKind(guest) === 'stopped', 'stopped page');
      await waitFor('!!document.querySelector("button[aria-label=刷新预览]")', 'stopped toolbar');
      await navigate(base + '/first');
      await poll(async () => (await body(guest)).includes('FIRST_PREVIEW'), 'navigation after stop');
    });
    await record('renderer crash is recoverable without losing the target URL', async () => {
      const crashed = expectRendererCrash(guest); guest.forcefullyCrashRenderer(); await crashed;
      observedRendererCrash = true;
      await poll(async () => await pageKind(guest) === 'crashed', 'local crash page');
      await waitFor('!!document.querySelector("button[aria-label=刷新预览]")', 'crash reload control');
      await captureGuest(guest, 'crashed');
      await domClick('button[aria-label="刷新预览"]');
      await poll(async () => (await body(guest)).includes('FIRST_PREVIEW'), 'recovered renderer');
    });
    await record('closing a recovering tab destroys its native contents', async () => {
      const paneId = await evaluate('window.previewEvents.filter(e=>e.paneId).at(-1).paneId');
      await domClick('.preview-tab.active .preview-tab-close');
      await poll(() => guest.isDestroyed(), 'closed native pane');
      assert.equal(webContents.getAllWebContents().some(wc => !wc.isDestroyed() && wc.id === guest.id), false);
      records.push({ name: 'closed-pane', ok: true, paneId });
    });
    await record('runtime capabilities allow the owned preview and deny an independent browser', async () => {
      await evaluate('[...document.querySelectorAll(".file-tree button")].find(button=>button.title==="预览当前工作区的 Web 项目").click()');
      await waitFor('!!document.querySelector(".runtime-status .btn-primary")', 'runtime launch control');
      await evaluate('[...document.querySelectorAll(".runtime-status button")].find(button=>["仅预览构建产物","运行"].includes(button.textContent.trim())).click()');
      const runtime = await poll(async () => { for (const wc of guests()) if (/^http:\/\/127\.0\.0\.1:\d+\/$/.test(wc.getURL()) && (await body(wc)).includes('LOCAL_HTML_PREVIEW')) return wc; }, 'capability-owned runtime page');
      const response = await runtime.executeJavaScript('fetch("/index.html").then(async r=>({status:r.status,body:await r.text()}))');
      assert.equal(response.status, 200); assert.match(response.body, /LOCAL_HTML_PREVIEW/);
      const target = runtime.getURL();
      await evaluate(`window.zcodeDesktop.preview.showPane("untrusted-runtime-audit",${JSON.stringify(target)},"browser")`);
      const denied = await poll(() => guests().find(wc => wc !== runtime && wc.getURL() === target), 'independent runtime browser');
      assert.match(await body(denied), /Forbidden/);
      await evaluate('window.zcodeDesktop.preview.closePane("untrusted-runtime-audit")');
    });
    await record('the exact internal page documents render in one isolated offscreen window', async () => {
      const visual = new BrowserWindow({ show: false, width: 420, height: 520, webPreferences: { offscreen: true, sandbox: true, contextIsolation: true, nodeIntegration: false, backgroundThrottling: false } });
      try {
        for (const kind of ['waiting', 'retry', 'error', 'crashed']) {
          await visual.loadURL(previewPage(kind, { url: base, detail: kind === 'error' ? 'ERR_EMPTY_RESPONSE' : '', attempt: 1, delay: 1000 }));
          const { png } = await captureOffscreenPage(visual.webContents);
          fs.writeFileSync(path.join(output, kind + '-document.png'), png);
        }
      } finally { visual.destroy(); }
    });
  } finally {
    fs.writeFileSync(path.join(output, 'last-ui-state.json'), JSON.stringify(await evaluate('({workspace:document.querySelector(".rail-workspace")?.textContent,files:document.querySelector(".file-tree")?.textContent,buttons:[...document.querySelectorAll(".rail button")].map(b=>({label:b.getAttribute("aria-label"),text:b.textContent})),sidebar:document.querySelector(".preview-sidebar")?.textContent,events:window.previewEvents?.slice(-20)})').catch(error => ({ error: error.message })), null, 2));
    await evaluate('window.previewUnsubscribe?.()').catch(() => {});
    for (const socket of sockets) socket.destroy();
    await Promise.all(servers.map(server => new Promise(resolve => server.close(resolve))));
    fs.writeFileSync(path.join(output, 'production.json'), JSON.stringify({ records, requests, screenshotLimitations, passed: records.length >= 8 && records.every(r => r.ok), realNetworkFailures: observedNetworkFailure, actualRendererCrash: observedRendererCrash }, null, 2));
  }
};
