'use strict';
require('./lib/probe-guard.cjs');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const { dialog, webContents } = require('electron');
const { StaticServer, DevServerProcess } = require('../electron/preview-runtime.cjs');

function request(port, token) {
  return new Promise((resolve, reject) => {
    const outgoing = http.get({ hostname: '127.0.0.1', port, path: '/', headers: token ? { 'X-Preview-Token': token } : {}, agent: false }, response => {
      let body = '';
      response.on('data', data => { body += data; });
      response.on('end', () => resolve({ status: response.statusCode, body }));
    });
    outgoing.on('error', reject);
    outgoing.setTimeout(2000, () => outgoing.destroy(new Error('Preview HTTP timeout')));
  });
}

module.exports = async function runRuntimePreviewChecks(context) {
  const { evaluate, click, waitFor, settle, check, ownedDirectory, reload, capture } = context;
  const output = path.join(__dirname, '..', 'out', 'runtime-preview-review', 'production');
  fs.mkdirSync(output, { recursive: true });
  const originalStatic = StaticServer.prototype.start;
  const originalDev = DevServerProcess.prototype.start;
  const originalDialog = dialog.showMessageBox;
  const starts = [];
  let failStatic = true;
  let failInstall = true;
  let installCalls = 0;
  let devCalls = 0;
  let active;
  const staticRoot = ownedDirectory('runtime-static-fixture');
  const installRoot = ownedDirectory('runtime-install-fixture');
  const devRoot = ownedDirectory('runtime-dev-fixture');
  StaticServer.prototype.start = async function() {
    starts.push({ token: this.token, rootDir: this.rootDir });
    if (failStatic) { failStatic = false; throw new Error('RUNTIME_STATIC_START_FAILURE'); }
    const port = await originalStatic.call(this);
    starts.at(-1).port = port;
    active = { port, token: this.token };
    return port;
  };
  DevServerProcess.prototype.start = async function() {
    devCalls += 1;
    return { ok: false, error: 'RUNTIME_DEV_START_REFUSED' };
  };
  dialog.showMessageBox = async () => {
    installCalls += 1;
    if (failInstall) { failInstall = false; throw new Error('RUNTIME_INSTALL_CONFIRMATION_FAILURE'); }
    return { response: 1 };
  };
  const action = async label => {
    await evaluate(`(() => {
      const button = [...document.querySelectorAll('.runtime-status button')].find(item => item.textContent.trim() === ${JSON.stringify(label)});
      if (!button) throw new Error('Missing runtime action: ' + ${JSON.stringify(label)});
      button.click();
    })()`);
    await settle();
  };
  const alert = () => evaluate('document.querySelector(".runtime-status [role=alert]")?.textContent || ""');
  async function openProject() {
    await click('.file-tree button[title="预览当前工作区的 Web 项目"]');
    await waitFor('!!document.querySelector(".runtime-status button")', 'project runtime controls');
  }
  async function enterWorkspace(directory) {
    const result = await evaluate(`window.zcodeDesktop.workspace.setRoot(${JSON.stringify(directory)})`);
    assert.equal(path.resolve(result.root).toLowerCase(), directory.toLowerCase());
    await reload();
    await waitFor('!!document.querySelector(".rail")', 'runtime workspace restored');
    await click('.rail button[aria-label="新标签页"]');
    await waitFor('!!document.querySelector(".newtab-page")', 'new tab for files');
    await click('[data-newtab-action="files"]');
    await waitFor('!!document.querySelector(".file-tree")', 'runtime workspace files');
  }
  async function nativePage() {
    for (let attempt = 0; attempt < 100; attempt += 1) {
      const guest = webContents.getAllWebContents().find(contents => !contents.isDestroyed() && contents.getURL() === `http://127.0.0.1:${active.port}/`);
      if (guest && await guest.executeJavaScript('document.body?.textContent || ""').then(text => text.includes('RUNTIME_STATIC_REAL_CONTENT')).catch(() => false)) return guest;
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    assert.fail('Real native preview never rendered the static HTML');
  }
  async function closeProject() {
    await click('.preview-tab.active .preview-tab-close');
    await waitFor('!document.querySelector(".preview-sidebar")', 'project preview closed');
    if (active) {
      await assert.rejects(request(active.port, active.token), error => error.code === 'ECONNREFUSED');
      active = undefined;
    }
  }
  try {
    fs.writeFileSync(path.join(staticRoot, 'index.html'), '<!doctype html><html lang="zh-CN"><body><h1>RUNTIME_STATIC_REAL_CONTENT</h1><p>真实工作区静态预览</p></body></html>');
    fs.writeFileSync(path.join(staticRoot, 'package.json'), JSON.stringify({ name: 'runtime-static-fixture' }));
    fs.mkdirSync(path.join(staticRoot, 'node_modules'), { recursive: true });
    await enterWorkspace(staticRoot);
    await check('RUNTIME File view opens a real inspected project without starting it automatically', async () => {
      await openProject();
      assert.equal(starts.length, 0);
      assert.equal(devCalls, 0);
    });
    await check('RUNTIME Main-process static failure reaches a visible retry and synchronous clicks start once', async () => {
      await evaluate('(() => { const button = document.querySelector(".runtime-status button"); button.click(); button.click(); })()');
      await waitFor('!!document.querySelector(".runtime-status [role=alert]")', 'static startup failure');
      assert.match(await alert(), /RUNTIME_STATIC_START_FAILURE.*重试静态预览/);
      assert.equal(starts.length, 1);
    });
    await check('RUNTIME Static retry serves real bytes, renders a native page and closes its HTTP port', async () => {
      await action('重试静态预览');
      await waitFor('!!document.querySelector(".preview-web-active")', 'running static project');
      const guest = await nativePage();
      const response = await request(active.port, active.token);
      assert.equal(response.status, 200);
      assert.match(response.body, /RUNTIME_STATIC_REAL_CONTENT/);
      assert.equal((await request(active.port)).status, 403);
      await closeProject();
    });
    await check('RUNTIME Grid project errors remain reachable and recover through the same real static service', async () => {
      failStatic = true;
      await enterWorkspace(staticRoot);
      await openProject();
      await click('button[title="切换为平铺多窗口"]');
      await action('运行');
      assert.match(await alert(), /RUNTIME_STATIC_START_FAILURE.*重试静态预览/);
      await capture('runtime-grid-start-failed');
      await action('重试静态预览');
      await nativePage();
      assert.equal(await evaluate('document.querySelectorAll(".preview-grid-native").length'), 1);
      await closeProject();
    });
    await check('RUNTIME Installation IPC rejection stays actionable and cancellation starts no dev process', async () => {
      fs.writeFileSync(path.join(installRoot, 'package.json'), JSON.stringify({ name: 'runtime-install-fixture', scripts: { dev: 'node never-invoked.cjs' } }));
      await enterWorkspace(installRoot);
      await openProject();
      await action('安装依赖并运行');
      assert.match(await alert(), /RUNTIME_INSTALL_CONFIRMATION_FAILURE.*重试安装依赖/);
      await action('重试安装依赖');
      assert.equal(await alert(), '');
      assert.equal(installCalls, 2);
      assert.equal(devCalls, 0);
      await closeProject();
    });
    await check('RUNTIME A returned dev startup failure is visible and retries the selected server', async () => {
      fs.writeFileSync(path.join(devRoot, 'package.json'), JSON.stringify({ name: 'runtime-dev-fixture', scripts: { dev: 'node never-invoked.cjs' } }));
      fs.mkdirSync(path.join(devRoot, 'node_modules'), { recursive: true });
      await enterWorkspace(devRoot);
      await openProject();
      await action('运行');
      assert.match(await alert(), /RUNTIME_DEV_START_REFUSED.*重试开发服务器/);
      await action('重试开发服务器');
      assert.equal(devCalls, 2);
      assert.match(await alert(), /RUNTIME_DEV_START_REFUSED/);
      await closeProject();
    });
  } finally {
    StaticServer.prototype.start = originalStatic;
    DevServerProcess.prototype.start = originalDev;
    dialog.showMessageBox = originalDialog;
    fs.writeFileSync(path.join(output, 'observations.json'), JSON.stringify({ starts, installCalls, devCalls }, null, 2));
  }
};
