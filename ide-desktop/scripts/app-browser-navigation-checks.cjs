'use strict';

require('./lib/probe-guard.cjs');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { createServer } = require('node:http');

/*
 * Hidden browser navigation is exercised through the agent bridge. The
 * production settings page must remain free of a second manual browser UI.
 */
module.exports = async function runBrowserNavigationChecks(context) {
  const { evaluate, click, waitFor, capture, check } = context;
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
  const sessionId = 'agent-background-browser-review';
  const browserCall = (tool, input) => evaluate(`window.zcodeDesktop.backgroundBrowser.execute(${JSON.stringify(tool)}, ${JSON.stringify(input)}, ${JSON.stringify(sessionId)})`);

  try {
    await click('.rail-settings');
    await waitFor('!!document.querySelector(".settings-view")', 'browser service settings');
    await evaluate('[...document.querySelectorAll(".settings-nav-item")].find(button => button.textContent.includes("电脑操控")).click()');
    await waitFor('document.querySelector(".settings-page-title")?.textContent.includes("电脑操控")', 'computer settings');

    await check('BROWSER internal service is available while its manual workbench is hidden', async () => {
      assert.equal(await evaluate('!!document.querySelector("[aria-label=\\"后台网页工作台\\"]")'), false);
      assert.equal(await evaluate('!!document.querySelector(".background-browser-panel")'), false);
      assert.equal(await evaluate('typeof window.zcodeDesktop.backgroundBrowser.execute'), 'function');
      await capture('computer-settings-without-browser-workbench');
    });

    let browserId;
    await check('BROWSER agent API opens and inspects a hidden page', async () => {
      const opened = await browserCall('background_browser_open', { url: `${baseUrl}/first` });
      assert.equal(opened.ok, true, opened.output);
      browserId = opened.data?.browserId;
      assert.equal(typeof browserId, 'string');
      const inspected = await browserCall('background_browser_inspect', { browserId });
      assert.equal(inspected.ok, true, inspected.output);
      assert.match(JSON.stringify(inspected), /FIRST_VISIBLE_PAGE/);
      assert.ok(Array.isArray(inspected.data?.links));
    });

    await check('BROWSER agent API navigates the same hidden page and returns a real screenshot', async () => {
      const navigated = await browserCall('background_browser_navigate', { browserId, url: `${baseUrl}/second` });
      assert.equal(navigated.ok, true, navigated.output);
      const inspected = await browserCall('background_browser_inspect', { browserId });
      assert.equal(inspected.ok, true, inspected.output);
      assert.match(JSON.stringify(inspected), /SECOND_VISIBLE_PAGE/);
      assert.doesNotMatch(JSON.stringify(inspected), /FIRST_VISIBLE_PAGE/);
      const shot = await browserCall('background_browser_screenshot', { browserId });
      assert.equal(shot.ok, true, shot.output);
      assert.equal(shot.data?.computerImage?.mediaType, 'image/png');
      assert.ok(typeof shot.data?.computerImage?.data === 'string' && shot.data.computerImage.data.length > 100);
    });

    await check('BROWSER agent API closes its session and leaves no hidden page', async () => {
      const closed = await evaluate(`window.zcodeDesktop.backgroundBrowser.close(${JSON.stringify(sessionId)})`);
      assert.equal(closed.ok, true);
      const status = await evaluate('window.zcodeDesktop.backgroundBrowser.status()');
      assert.equal(status.sessions.some(item => item.sessionId === sessionId), false);
      assert.equal(requests.filter(request => request === '/first').length, 1);
      assert.equal(requests.filter(request => request === '/second').length, 1);
    });
  } finally {
    await evaluate(`window.zcodeDesktop.backgroundBrowser.close(${JSON.stringify(sessionId)})`).catch(() => undefined);
    fs.writeFileSync(path.join(output, 'live-page-observations.json'), JSON.stringify({ requests, remainingPages: await evaluate('window.zcodeDesktop.backgroundBrowser.status()').catch(() => null) }, null, 2));
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  }
};
