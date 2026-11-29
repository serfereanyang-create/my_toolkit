'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

/*
 * The background application service is agent-facing infrastructure. The
 * production settings page intentionally has no manual workbench for it, so
 * this review drives the real preload API directly and separately asserts that
 * the user-facing page does not mount the old controls.
 */
module.exports = async function runBackgroundAppChecks(context) {
  const { evaluate, click, waitFor, capture, check, fixture, reload } = context;
  const sample = path.join(fixture, 'background-preview');
  fs.mkdirSync(sample, { recursive: true });
  for (const name of ['package.json', 'main.cjs', 'preload.cjs', 'index.html']) {
    fs.copyFileSync(path.join(__dirname, '..', 'tests', 'fixtures', 'background-app', name), path.join(sample, name));
  }
  const exclude = path.join(fixture, '.git', 'info', 'exclude');
  if (!fs.readFileSync(exclude, 'utf8').includes('background-preview/')) fs.appendFileSync(exclude, '\nbackground-preview/\n');

  await evaluate(`window.zcodeDesktop.settings.set(${JSON.stringify({ recentWorkspaces: [fixture] })})`);
  await reload();
  await waitFor('!!document.querySelector(".rail-settings")', 'background service review workspace');
  await click('.rail-settings');
  await evaluate('[...document.querySelectorAll(".settings-nav-item")].find(button => button.textContent.includes("电脑操控")).click()');
  await waitFor('document.querySelector(".settings-page-title")?.textContent.includes("电脑操控")', 'computer settings');

  const appCall = (tool, input) => evaluate(`window.zcodeDesktop.backgroundApp.execute(${JSON.stringify(tool)}, ${JSON.stringify(input)})`);

  await check('BACKGROUND internal services stay available while manual workbenches stay hidden', async () => {
    assert.equal(await evaluate('!!document.querySelector("[aria-label=\\"后台应用工作台\\"]")'), false);
    assert.equal(await evaluate('!!document.querySelector("[aria-label=\\"后台网页工作台\\"]")'), false);
    assert.equal(await evaluate('!!document.querySelector(".background-browser-panel")'), false);
    assert.equal(await evaluate('typeof window.zcodeDesktop.backgroundApp.execute'), 'function');
    assert.equal(await evaluate('typeof window.zcodeDesktop.backgroundBrowser.execute'), 'function');
    await capture('computer-settings-without-manual-workbenches');
  });

  let appId;
  await check('BACKGROUND agent API launches and inspects a hidden Electron application', async () => {
    const opened = await appCall('background_app_open', { path: 'background-preview' });
    assert.equal(opened.ok, true, opened.output);
    appId = opened.data?.appId;
    assert.match(String(appId), /^[a-f0-9-]{36}$/);
    const inspected = await appCall('background_app_inspect', { appId });
    assert.equal(inspected.ok, true, inspected.output);
    assert.match(JSON.stringify(inspected), /等待调用真实 IPC/);
    assert.equal(inspected.data?.hidden, true);
  });

  await check('BACKGROUND agent API returns a real hidden screenshot', async () => {
    const shot = await appCall('background_app_screenshot', { appId });
    assert.equal(shot.ok, true, shot.output);
    assert.equal(shot.data?.hidden, true);
    assert.equal(shot.data?.computerImage?.mediaType, 'image/png');
    assert.ok(typeof shot.data?.computerImage?.data === 'string' && shot.data.computerImage.data.length > 100);
    assert.match(String(shot.data?.computerImage?.path), /^\.aicode[\\/]screenshots[\\/]/);
  });

  await check('BACKGROUND agent API performs a real interaction and exposes its updated state', async () => {
    const filled = await appCall('background_app_fill', { appId, selector: '#name', value: '设置入口验收' });
    assert.equal(filled.ok, true, filled.output);
    const clicked = await appCall('background_app_click', { appId, selector: '#submit' });
    assert.equal(clicked.ok, true, clicked.output);
    const inspected = await appCall('background_app_inspect', { appId });
    assert.equal(inspected.ok, true, inspected.output);
    assert.match(JSON.stringify(inspected), /真实 IPC：设置入口验收/);
  });

  await check('BACKGROUND agent API closes the hidden application explicitly', async () => {
    const closed = await evaluate('window.zcodeDesktop.backgroundApp.close()');
    assert.equal(closed.ok, true);
    const afterClose = await appCall('background_app_inspect', { appId });
    assert.equal(afterClose.ok, false);
  });
};
