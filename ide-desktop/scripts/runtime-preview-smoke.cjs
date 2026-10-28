'use strict';
require('./lib/probe-guard.cjs');
const { app, BrowserWindow } = require('electron');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const root = path.resolve(__dirname, '..');
const output = path.join(root, 'out', 'runtime-preview-review', 'integration');
fs.mkdirSync(output, { recursive: true });
app.setPath('userData', path.join(output, 'profile'));
app.disableHardwareAcceleration();
let server;
let reviewWindow;
const errors = [];
const reports = [];
const evaluate = (expression) => reviewWindow.webContents.executeJavaScript(expression, true);
const settle = () => evaluate('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))');
async function waitFor(expression) {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    if (await evaluate(expression)) return;
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  assert.fail(`Timed out: ${expression}`);
}
const state = () => evaluate('window.runtimeReview.state.tabs[0]');
const count = (method) => evaluate(`window.runtimeReview.calls.filter(call => call.method === ${JSON.stringify(method)}).length`);
async function reset(setup) {
  await evaluate(`window.runtimeReview.reset(${JSON.stringify(setup)})`);
  await settle();
  await waitFor('!!document.querySelector(".runtime-status button")');
}
async function click(label) {
  await evaluate(`(() => {
    const button = [...document.querySelectorAll('.runtime-status button')].find(item => item.textContent.trim() === ${JSON.stringify(label)});
    if (!button) throw new Error('Missing runtime action: ' + ${JSON.stringify(label)});
    button.click();
  })()`);
  await settle();
}
async function check(name, action) {
  await action();
  reports.push({ name, ok: true });
  console.log(`PASS ${name}`);
}
app.whenReady().then(async () => {
  const { createServer } = require('vite');
  server = await createServer({ root, clearScreen: false, server: { host: '127.0.0.1', port: 0 }, plugins: [{
    name: 'runtime-preview-review', configureServer(vite) {
      vite.middlewares.use('/__runtime-preview', async (_request, response, next) => {
        try {
          const html = await vite.transformIndexHtml('/__runtime-preview', '<!doctype html><html lang="zh-CN"><body><div id="root"></div><script type="module" src="/scripts/runtime-preview-fixture.tsx"></script></body></html>');
          response.setHeader('content-type', 'text/html; charset=utf-8');
          response.end(html);
        } catch (error) { next(error); }
      });
    },
  }] });
  await server.listen();
  reviewWindow = new BrowserWindow({ show: false, width: 1000, height: 760, webPreferences: { offscreen: true, backgroundThrottling: false, sandbox: true, contextIsolation: true } });
  reviewWindow.webContents.on('console-message', (_event, level, message) => { if (level >= 3) errors.push(message); });
  await reviewWindow.loadURL(`http://127.0.0.1:${server.httpServer.address().port}/__runtime-preview`);
  await waitFor('document.documentElement.dataset.runtimeReady === "true"');
  for (const layout of ['single', 'grid']) {
    await check(`${layout}: static startup failure exposes a working static retry`, async () => {
      await reset({ layout, outcomes: { static: [{ reject: '静态服务器连接失败' }] } });
      await click('运行');
      assert.match(await evaluate('document.querySelector("[role=alert]")?.textContent || ""'), /静态服务器连接失败.*重试静态预览/);
      await click('重试静态预览');
      await waitFor('window.runtimeReview.state.tabs[0].status === "ready"');
      assert.equal(await count('static'), 2);
      assert.equal(await count('dev'), 0);
      assert.equal(await count('show'), 1);
    });
    await check(`${layout}: choosing static output in a dev project preserves that retry after layout changes`, async () => {
      await reset({ layout, script: true, needsInstall: true, outcomes: { static: [{ ok: false, error: '构建产物暂不可用' }] } });
      await click('仅预览构建产物');
      await evaluate('document.querySelector(".preview-tabbar [aria-pressed]").click()');
      await settle();
      await click('重试静态预览');
      await waitFor('window.runtimeReview.state.tabs[0].status === "ready"');
      assert.equal(await count('static'), 2);
      assert.equal(await count('dev'), 0);
      assert.equal(await count('install'), 0);
    });
    await check(`${layout}: installation failure remains explicit and cancellation never starts a server`, async () => {
      await reset({ layout, script: true, needsInstall: true, outcomes: { install: [{ ok: false, exitCode: 7 }, { canceled: true }] } });
      await click('安装依赖并运行');
      assert.match(await evaluate('document.querySelector("[role=alert]")?.textContent || ""'), /退出码 7.*重试安装依赖/);
      await click('重试安装依赖');
      assert.equal((await state()).status, 'ready');
      assert.equal(await count('dev'), 0);
      assert.equal(await count('show'), 0);
    });
    await check(`${layout}: installing then starting a dev server catches a rejected start and retries only start`, async () => {
      await reset({ layout, script: true, needsInstall: true, outcomes: { dev: [{ reject: '开发进程未能启动' }] } });
      await click('安装依赖并运行');
      assert.match(await evaluate('document.querySelector("[role=alert]")?.textContent || ""'), /开发进程未能启动.*重试开发服务器/);
      await click('重试开发服务器');
      await waitFor('window.runtimeReview.state.tabs[0].status === "ready"');
      assert.equal(await count('install'), 1);
      assert.equal(await count('dev'), 2);
    });
    await check(`${layout}: duplicate clicks create one pending start and unrelated page events cannot end it`, async () => {
      await reset({ layout, outcomes: { static: [{ pending: true }] } });
      await evaluate('(() => { const button = document.querySelector(".runtime-status button"); button.click(); button.click(); })()');
      await settle();
      assert.equal(await count('static'), 1);
      await evaluate('window.runtimeReview.emit({ loading: false, url: "https://old-page.invalid/" })');
      assert.equal((await state()).status, 'starting');
      await evaluate('window.runtimeReview.resolve()');
      await waitFor('window.runtimeReview.state.tabs[0].status === "ready"');
    });
    await check(`${layout}: rejected native display stays visible as an error and retries once`, async () => {
      await reset({ layout, outcomes: { show: [{ reject: '原生视图加载被拒绝' }] } });
      await click('运行');
      await waitFor('window.runtimeReview.state.tabs[0].status === "error"');
      assert.match(await evaluate('document.querySelector("[role=alert]")?.textContent || ""'), /原生视图加载被拒绝/);
      await evaluate('window.runtimeReview.emit({ loading: false })');
      assert.equal((await state()).status, 'error');
      await click('重试静态预览');
      await waitFor('window.runtimeReview.state.tabs[0].status === "ready"');
      assert.equal(await count('show'), 2);
    });
  }
  assert.deepEqual(errors, []);
}).catch(async error => {
  process.exitCode = 1;
  reports.push({ ok: false, error: error.stack || String(error) });
  console.error(error.stack || error);
  if (reviewWindow && !reviewWindow.isDestroyed()) fs.writeFileSync(path.join(output, 'failure-dom.html'), await evaluate('document.documentElement.outerHTML'));
}).finally(async () => {
  fs.writeFileSync(path.join(output, 'results.json'), JSON.stringify({ reports, errors }, null, 2));
  if (reviewWindow && !reviewWindow.isDestroyed()) reviewWindow.destroy();
  await server?.close();
  app.exit(process.exitCode || 0);
});
