'use strict';
require('./lib/probe-guard.cjs');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { createServer } = require('node:http');

module.exports = async function runBrowserNavigationChecks(context) {
  const { evaluate, click, waitFor, settle, capture, check, fixture } = context;
  const output = path.join(__dirname, '..', 'out', 'background-navigation-review');
  fs.mkdirSync(output, { recursive: true });
  const requests = [];
  const server = createServer((request, response) => {
    const pathname = new URL(request.url, 'http://fixture.invalid').pathname;
    requests.push(pathname);
    response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    if (pathname === '/second') {
      response.end('<!doctype html><html><body><h1>SECOND_VISIBLE_PAGE</h1><a href="/second-only">Second page link</a></body></html>');
    } else {
      response.end('<!doctype html><html><body><h1>FIRST_VISIBLE_PAGE</h1><a href="/second">Next real page</a><a href="/first-only">First page only link</a></body></html>');
    }
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  const panel = '[aria-label="后台网页工作台"]';
  const records = [];
  const sessions = async () => {
    const state = await evaluate('window.zcodeDesktop.backgroundBrowser.status()');
    return Array.isArray(state?.sessions) ? state.sessions.filter(session => session.sessionId === 'manual-background') : [];
  };
  const setAddress = async target => {
    await evaluate(`(() => {
      const field = document.querySelector(${JSON.stringify(`${panel} .background-browser-input-row input`)});
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(field, ${JSON.stringify(target)});
      field.dispatchEvent(new Event('input', { bubbles: true }));
    })()`);
    await settle();
  };
  const act = async label => {
    await evaluate(`(() => {
      const button = [...document.querySelectorAll(${JSON.stringify(`${panel} button`)})].find(button => button.textContent.trim() === ${JSON.stringify(label)});
      if (!button || button.disabled) throw new Error('Unavailable hidden browser action: ' + ${JSON.stringify(label)});
      button.click();
    })()`);
    await settle();
    await waitFor(`!document.querySelector(${JSON.stringify(`${panel} [aria-label="后台操作进行中"]`)})`, `browser ${label}`);
  };
  const content = () => evaluate(`document.querySelector(${JSON.stringify(`${panel} .background-browser-output`)})?.textContent || ''`);
  try {
    await click('.rail-settings');
    await waitFor('!!document.querySelector(".settings-view")', 'browser workbench settings');
    await evaluate('[...document.querySelectorAll(".settings-nav-item")].find(button => button.textContent.includes("电脑操控")).click()');
    await waitFor(`!!document.querySelector(${JSON.stringify(panel)})`, 'production browser workbench');

    const opened = await check('BROWSER Real hidden page inspection and screenshot render through production IPC', async () => {
      await setAddress(baseUrl + '/first');
      await act('后台打开');
      assert.equal((await sessions()).length, 1);
      await act('检查页面');
      assert.match(await content(), /FIRST_VISIBLE_PAGE/);
      assert.equal(await evaluate(`document.querySelectorAll(${JSON.stringify(`${panel} .background-browser-link`)}).length`), 2);
      await act('后台截图');
      await waitFor(`document.querySelector(${JSON.stringify(`${panel} .background-browser-shot`)})?.naturalWidth > 100`, 'real hidden screenshot image');
      records.push({ stage: 'first', sessions: await sessions() });
    });
    assert.equal(opened, true, 'hidden browser inspection gate');

    const navigated = await check('BROWSER Real link navigation discards old observations and updates the address', async () => {
      await evaluate(`[...document.querySelectorAll(${JSON.stringify(`${panel} .background-browser-link`)})].find(link => link.title === ${JSON.stringify(baseUrl + '/second')}).click()`);
      await settle();
      await waitFor(`!document.querySelector(${JSON.stringify(`${panel} [aria-label="后台操作进行中"]`)})`, 'link navigation settles');
      assert.match(await content(), /已导航到/);
      assert.equal(await evaluate(`document.querySelectorAll(${JSON.stringify(`${panel} .background-browser-link, ${panel} .background-browser-shot`)}).length`), 0);
      assert.equal(await evaluate(`document.querySelector(${JSON.stringify(`${panel} .background-browser-input-row input`)}).value`), baseUrl + '/second');
      await act('检查页面');
      assert.match(await content(), /SECOND_VISIBLE_PAGE/);
      assert.doesNotMatch(await content(), /FIRST_VISIBLE_PAGE/);
      assert.equal(await evaluate(`document.querySelectorAll(${JSON.stringify(`${panel} .background-browser-link`)}).length`), 1);
      await act('后台截图');
      await waitFor(`document.querySelector(${JSON.stringify(`${panel} .background-browser-shot`)})?.naturalWidth > 100`, 'second page screenshot');
      await evaluate(`document.querySelector(${JSON.stringify(panel)}).scrollIntoView({ block: 'start' })`);
      await capture('browser-navigation-current-page');
      records.push({ stage: 'second', sessions: await sessions() });
    });
    assert.equal(navigated, true, 'hidden browser navigation gate');

    await check('BROWSER Ending the page removes links and screenshots and releases its real handle', async () => {
      await act('结束页面');
      assert.equal((await sessions()).length, 0);
      assert.equal(await evaluate(`document.querySelectorAll(${JSON.stringify(`${panel} .background-browser-link, ${panel} .background-browser-shot`)}).length`), 0);
      assert.equal(await evaluate(`[...document.querySelectorAll(${JSON.stringify(`${panel} .background-browser-actions button`)})].every(button => button.disabled)`), true);
    });

    const firstLocal = path.join(fixture, 'src', 'browser-local-first.html');
    const secondLocal = path.join(fixture, 'src', 'browser-local-second.html');
    fs.mkdirSync(path.dirname(firstLocal), { recursive: true });
    fs.writeFileSync(firstLocal, '<!doctype html><html><body><h1>LOCAL_FIRST_PAGE</h1></body></html>');
    fs.writeFileSync(secondLocal, '<!doctype html><html><body><h1>LOCAL_SECOND_PAGE</h1></body></html>');
    await check('BROWSER Opening another local HTML leaves exactly one real manual page', async () => {
      await setAddress('src/browser-local-first.html');
      await act('后台打开');
      const before = await sessions();
      assert.equal(before.length, 1);
      await setAddress('src/browser-local-second.html');
      await act('转到');
      const after = await sessions();
      assert.equal(after.length, 1);
      assert.notEqual(after[0].browserId, before[0].browserId);
      assert.match(after[0].url, /browser-local-second/);
      await act('检查页面');
      assert.match(await content(), /LOCAL_SECOND_PAGE/);
      records.push({ stage: 'local-replacement', sessions: after, retiredId: before[0].browserId });
    });

    await check('BROWSER A failed replacement keeps the existing real page usable', async () => {
      const before = await sessions();
      await setAddress('src/missing-browser-page.html');
      await act('转到');
      assert.match(await content(), /失败|不存在|找不到/);
      const after = await sessions();
      assert.equal(after.length, 1);
      assert.equal(after[0].browserId, before[0].browserId);
      await act('检查页面');
      assert.match(await content(), /LOCAL_SECOND_PAGE/);
      await act('结束页面');
    });

    await check('BROWSER Two immediate opens create one real page and one document request', async () => {
      await setAddress(baseUrl + '/duplicate');
      await evaluate(`(() => {
        const trigger = document.querySelector(${JSON.stringify(`${panel} .background-browser-input-row button`)});
        trigger.click();
        trigger.click();
      })()`);
      await settle();
      await waitFor(`!document.querySelector(${JSON.stringify(`${panel} [aria-label="后台操作进行中"]`)})`, 'duplicate open settles');
      assert.equal((await sessions()).length, 1);
      assert.equal(requests.filter(request => request === '/duplicate').length, 1);
      records.push({ stage: 'duplicate-open', sessions: await sessions(), documentRequests: requests.filter(request => request === '/duplicate').length });
      await act('结束页面');
      assert.equal((await sessions()).length, 0);
    });
  } finally {
    const remaining = await sessions().catch(() => []);
    if (remaining.length) {
      await evaluate("window.zcodeDesktop.backgroundBrowser.close('manual-background')").catch(() => undefined);
    }
    fs.writeFileSync(path.join(output, 'live-page-observations.json'), JSON.stringify({ records, requests, remainingPages: await sessions().catch(() => []) }, null, 2));
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  }
};
