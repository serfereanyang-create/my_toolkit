'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { webContents } = require('electron');

module.exports = async function recoveryChecks({ appWindow, evaluate, click, waitFor, settle, check, ownedDirectory, reload }) {
  const retryOnly = process.argv.includes('--sidebar-runtime-retry-only');
  const output = path.join(__dirname, '..', 'out', 'sidebar-apps-review');
  const workspace = ownedDirectory('sidebar-recovery-workspace');
  const firstPath = path.join(workspace, 'first.html');
  const secondPath = path.join(workspace, 'second.html');
  const indexPath = path.join(workspace, 'index.html');
  const page = marker => `<!doctype html><html><body><h1>${marker}</h1></body></html>`;
  fs.writeFileSync(firstPath, page('FIRST_BEFORE'));
  fs.writeFileSync(secondPath, page('SECOND'));
  fs.writeFileSync(indexPath, page('RUNTIME_BEFORE'));
  fs.writeFileSync(path.join(workspace, 'package.json'), JSON.stringify({ name: 'sidebar-recovery' }));
  fs.mkdirSync(path.join(workspace, 'node_modules'), { recursive: true });
  const reports = [];
  async function record(name, action) {
    const ok = await check(`SIDEBAR RECOVERY ${name}`, action);
    reports.push({ name, ok });
    assert.equal(ok, true, name);
  }
  const guests = () => webContents.getAllWebContents().filter(contents => !contents.isDestroyed());
  async function findGuest(suffix) {
    for (let attempt = 0; attempt < 100; attempt += 1) {
      const guest = guests().find(contents => contents.getURL().endsWith(suffix));
      if (guest && await guest.executeJavaScript('document.readyState').catch(() => '') === 'complete') return guest;
      await new Promise(resolve => setTimeout(resolve, 40));
    }
    assert.fail(`Missing native file ${suffix}`);
  }
  async function waitBody(guest, marker) {
    for (let attempt = 0; attempt < 100; attempt += 1) {
      if (await guest.executeJavaScript('document.body.textContent').then(text => text.includes(marker)).catch(() => false)) return;
      await new Promise(resolve => setTimeout(resolve, 40));
    }
    assert.fail(`The native page did not refresh to ${marker}`);
  }
  const openFile = name => evaluate(`(() => { const node = [...document.querySelectorAll('.file-tree button')].find(item => item.textContent.trim() === ${JSON.stringify(name)}); if (!node) throw new Error('Missing file ' + ${JSON.stringify(name)}); node.click(); })()`);
  try {
    await evaluate(`window.zcodeDesktop.workspace.setRoot(${JSON.stringify(workspace)})`);
    await reload();
    await waitFor('!!document.querySelector(".rail")', 'recovery workspace');
    await click('.rail button[aria-label="新标签页"]');
    await waitFor('!!document.querySelector(".newtab-page")', 'new tab for files');
    await click('[data-newtab-action="files"]');
    await waitFor('document.querySelector(".file-tree")?.textContent.includes("first.html")', 'recovery files');
    if (!retryOnly) {
    await record('a hidden HTML file changed on disk refreshes when its tab is restored', async () => {
      await openFile('first.html');
      const first = await findGuest('/first.html');
      await waitBody(first, 'FIRST_BEFORE');
      await openFile('second.html');
      await findGuest('/second.html');
      fs.writeFileSync(firstPath, page('FIRST_AFTER_HIDDEN_EDIT'));
      await new Promise(resolve => setTimeout(resolve, 350));
      await evaluate('Array.from(document.querySelectorAll(".preview-tab")).find(tab => tab.title === "first.html").click()');
      await waitBody(first, 'FIRST_AFTER_HIDDEN_EDIT');
    });
    await record('reopening the same workspace file closes and revokes its previous capability', async () => {
      const before = await findGuest('/first.html');
      const oldUrl = before.getURL();
      const oldId = before.id;
      await openFile('first.html');
      await waitFor('document.querySelector(".preview-tab.active")?.textContent.includes("first.html")', 'reopened file tab');
      for (let attempt = 0; attempt < 100 && !before.isDestroyed(); attempt += 1) await new Promise(resolve => setTimeout(resolve, 20));
      assert.equal(before.isDestroyed(), true);
      const after = await findGuest('/first.html');
      assert.notEqual(after.id, oldId);
      assert.equal((await appWindow.webContents.session.fetch(oldUrl)).status, 403);
    });
    }
    await record('retrying a retained runtime at the same port really reloads its page', async () => {
      await evaluate('Array.from(document.querySelectorAll(".file-tree button")).find(button => button.title === "预览当前工作区的 Web 项目").click()');
      await waitFor('!!document.querySelector(".runtime-status button")', 'runtime controls');
      await evaluate('Array.from(document.querySelectorAll(".runtime-status button")).find(button => button.textContent.trim() === "运行").click()');
      await waitFor('!!document.querySelector(".preview-web-active")', 'running web app');
      let runtime;
      for (let attempt = 0; attempt < 100; attempt += 1) {
        runtime = guests().find(contents => /^http:\/\/127\.0\.0\.1:\d+\/$/.test(contents.getURL()));
        if (runtime && await runtime.executeJavaScript('document.body.textContent').then(text => text.includes('RUNTIME_BEFORE')).catch(() => false)) break;
        await new Promise(resolve => setTimeout(resolve, 40));
      }
      assert.ok(runtime);
      const originalUrl = runtime.getURL();
      fs.writeFileSync(indexPath, page('RUNTIME_AFTER_EXPLICIT_RETRY'));
      runtime.emit('did-fail-load', {}, -105, 'CONTROLLED_NATIVE_FAILURE', originalUrl, true);
      await waitFor('document.querySelector(".runtime-status [role=alert]")?.textContent.includes("CONTROLLED_NATIVE_FAILURE")', 'native failure UI');
      await evaluate('document.querySelector(".runtime-status [role=alert] button").click()');
      await waitBody(runtime, 'RUNTIME_AFTER_EXPLICIT_RETRY');
      assert.equal(runtime.getURL(), originalUrl);
      await settle();
    });
  } finally {
    fs.writeFileSync(path.join(output, retryOnly ? 'production-retry.json' : 'production-recovery.json'), JSON.stringify({ reports, passed: reports.length === (retryOnly ? 1 : 3) && reports.every(report => report.ok), nativeFailureInjectedOnlyForRetryCase: true }, null, 2));
  }
};
