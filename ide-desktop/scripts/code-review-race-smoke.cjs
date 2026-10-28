'use strict';
require('./lib/probe-guard.cjs');
const { app, BrowserWindow } = require('electron');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const root = path.resolve(__dirname, '..');
const output = path.join(root, 'out', 'code-review-race-review');
fs.mkdirSync(path.join(output, 'profile'), { recursive: true });
app.setPath('userData', path.join(output, 'profile'));
app.disableHardwareAcceleration();
const categories = ['security', 'performance', 'maintainability', 'correctness', 'style', 'best-practice'];
const reports = [];
const errors = [];
let server;
let reviewWindow;
let fatalError;

const evaluate = expression => reviewWindow.webContents.executeJavaScript(expression, true);
const settle = () => evaluate('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))');
const callCount = () => evaluate('window.codeReviewRace.calls.length');
const currentCall = () => evaluate('window.codeReviewRace.calls.at(-1)');
const resultText = () => evaluate('document.querySelector(".review-result")?.textContent || ""');
const errorText = () => evaluate('document.querySelector(".error-message")?.textContent || ""');

async function waitFor(expression) {
  for (let attempt = 0; attempt < 150; attempt += 1) {
    if (await evaluate(expression)) return;
    await new Promise(resolve => setTimeout(resolve, 30));
  }
  assert.fail(`Timed out: ${expression}`);
}

async function reset(patch = {}) {
  await evaluate(`window.codeReviewRace.reset(${JSON.stringify(patch)})`);
  await settle();
  await waitFor('window.codeReviewRace.calls.length === 1');
}

async function change(patch) {
  await evaluate(`window.codeReviewRace.change(${JSON.stringify(patch)})`);
  await settle();
}

async function finish(index, outcome = 'success') {
  await evaluate(`window.codeReviewRace.finish(${index}, ${JSON.stringify(outcome)})`);
  await settle();
}

async function click(selector, twice = false) {
  await evaluate(`(() => {
    const button = document.querySelector(${JSON.stringify(selector)});
    if (!button) throw new Error('Missing control: ' + ${JSON.stringify(selector)});
    button.click();
    ${twice ? 'button.click();' : ''}
  })()`);
  await settle();
}

async function assertLoading(expected) {
  assert.equal(await evaluate('document.querySelector(".review-btn")?.disabled'), expected, 'review button loading');
  assert.equal(await evaluate('Boolean(document.querySelector(".review-loading"))'), expected, 'loading status');
}

async function assertClean() {
  assert.equal(await resultText(), '', 'stale result stays hidden');
  assert.equal(await errorText(), '', 'stale error stays hidden');
}

async function assertCurrent(index) {
  assert.match(await resultText(), new RegExp(`CODE_REVIEW_RESULT_${index}(?!\\d)`));
  assert.equal(await errorText(), '');
  await assertLoading(false);
}

async function check(name, action) {
  try {
    await action();
    reports.push({ name, ok: true });
    console.log(`PASS ${name}`);
  } catch (error) {
    reports.push({ name, ok: false, error: error.stack || String(error) });
    console.error(`FAIL ${name}: ${error.message}`);
  }
}

app.whenReady().then(async () => {
  console.log('Real CodeReviewPanel with a controlled quality.invoke bridge; this does not execute the CLI.');
  const { createServer } = require('vite');
  server = await createServer({
    root,
    configFile: false,
    publicDir: false,
    cacheDir: path.join(output, 'vite-cache'),
    optimizeDeps: { entries: ['scripts/code-review-race-fixture.tsx'] },
    clearScreen: false,
    server: { host: '127.0.0.1', port: 0, strictPort: false },
    plugins: [{
      name: 'code-review-race-fixture',
      configureServer(vite) {
        vite.middlewares.use('/__code-review-race', async (_request, response, next) => {
          try {
            const html = await vite.transformIndexHtml('/__code-review-race', '<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"></head><body><div id="root"></div><script type="module" src="/scripts/code-review-race-fixture.tsx"></script></body></html>');
            response.setHeader('content-type', 'text/html; charset=utf-8');
            response.end(html);
          } catch (error) { next(error); }
        });
      },
    }],
  });
  await server.listen();
  reviewWindow = new BrowserWindow({
    show: false,
    width: 1180,
    height: 900,
    webPreferences: { offscreen: true, backgroundThrottling: false, sandbox: true, contextIsolation: true, nodeIntegration: false },
  });
  reviewWindow.webContents.on('console-message', (_event, level, message) => { if (level >= 3) errors.push(message); });
  reviewWindow.webContents.on('render-process-gone', (_event, details) => errors.push(`Renderer exited: ${details.reason}`));
  await reviewWindow.loadURL(`http://127.0.0.1:${server.httpServer.address().port}/__code-review-race`);
  await waitFor('document.documentElement.dataset.codeReviewRaceReady === "true"');

  await check('Initial review captures file, code, categories, static flag and workspace', async () => {
    await reset();
    assert.deepEqual(await currentCall(), {
      name: 'review_code',
      input: { file: 'src/first.ts', code: 'const first = 1;\nreturn first;', categories, includeStaticAnalysis: true },
      workspaceRoot: 'C:/code-review-first',
    });
    await assertLoading(true);
  });

  await check('Two immediate review clicks invoke once', async () => {
    await reset();
    await finish(0);
    await click('.review-btn', true);
    assert.equal(await callCount(), 2);
    await assertClean();
    await assertLoading(true);
    await finish(1);
    await assertCurrent(1);
  });

  await check('Two immediate retry clicks invoke once and clear the error', async () => {
    await reset();
    await finish(0, 'reject');
    assert.match(await errorText(), /CODE_REVIEW_FAILURE_0/);
    await click('.error-message button', true);
    assert.equal(await callCount(), 2);
    await assertClean();
    await finish(1);
    await assertCurrent(1);
  });

  const options = [
    { name: 'Categories', selector: '.category-checkboxes input', verify: input => assert.deepEqual(input.categories, categories.slice(1)) },
    { name: 'Static analysis', selector: '.review-options > .option-group:nth-child(2) input', verify: input => assert.equal(input.includeStaticAnalysis, false) },
  ];
  for (const option of options) {
    for (const outcome of ['success', 'reject', 'not-ok']) {
      await check(`${option.name}: a changed option clears settled ${outcome} without autorun`, async () => {
        await reset();
        await finish(0, outcome);
        if (outcome === 'success') await assertCurrent(0);
        else assert.match(await errorText(), /CODE_REVIEW_(FAILURE|NOT_OK)_0/);
        await click(option.selector);
        await assertClean();
        await assertLoading(false);
        assert.equal(await callCount(), 1);
        await settle();
        assert.equal(await callCount(), 1, 'option changes remain manual');
      });

      await check(`${option.name}: late ${outcome} cannot finish or overwrite a new request`, async () => {
        await reset();
        await click(option.selector);
        await assertLoading(false);
        assert.equal(await callCount(), 1);
        await click('.review-btn');
        assert.equal(await callCount(), 2);
        option.verify((await currentCall()).input);
        await finish(0, outcome);
        await assertClean();
        await assertLoading(true);
        await finish(1);
        await assertCurrent(1);
      });

      await check(`${option.name}: late ${outcome} stays hidden before manual review`, async () => {
        await reset();
        await click(option.selector);
        await assertLoading(false);
        await finish(0, outcome);
        await assertClean();
        await assertLoading(false);
        assert.equal(await callCount(), 1);
        await click('.review-btn');
        option.verify((await currentCall()).input);
        await finish(1);
        await assertCurrent(1);
      });
    }
  }

  for (const [name, patch] of [
    ['Workspace', { workspaceRoot: 'C:/code-review-second' }],
    ['File', { file: 'src/second.ts' }],
    ['Code at the same path', { code: 'const edited = 2;\nreturn edited;' }],
  ]) {
    for (const outcome of ['success', 'reject', 'not-ok']) {
      await check(`${name}: automatically refreshes and ignores late ${outcome}`, async () => {
        await reset();
        await change(patch);
        assert.equal(await callCount(), 2);
        const call = await currentCall();
        for (const [key, value] of Object.entries(patch)) {
          assert.equal(key === 'workspaceRoot' ? call.workspaceRoot : call.input[key], value);
        }
        await assertClean();
        await assertLoading(true);
        await finish(1);
        await assertCurrent(1);
        await finish(0, outcome);
        await assertCurrent(1);
        assert.equal(await callCount(), 2);
      });
    }
  }

  for (const outcome of ['success', 'reject', 'not-ok']) {
    await check(`Empty input releases loading and ignores late ${outcome}`, async () => {
      await reset();
      await change({ file: '', code: '' });
      await assertLoading(false);
      await click('.review-btn', true);
      assert.equal(await callCount(), 1);
      await finish(0, outcome);
      await assertClean();
      await assertLoading(false);
      assert.equal(await evaluate('Boolean(document.querySelector(".review-empty"))'), true);
    });

    await check(`Close and reopen discard a prior ${outcome}`, async () => {
      await reset();
      await click('.close-btn');
      assert.equal(await evaluate('document.querySelector(".code-review-panel") === null'), true);
      await change({ visible: true });
      assert.equal(await callCount(), 2);
      await finish(0, outcome);
      await assertClean();
      await assertLoading(true);
      await finish(1);
      await assertCurrent(1);
    });
  }

  await check('Changing options away and back cannot revive the original request', async () => {
    await reset();
    await click(options[1].selector);
    await click(options[1].selector);
    assert.equal(await callCount(), 1);
    await finish(0);
    await assertClean();
    await assertLoading(false);
    await click('.review-btn');
    assert.equal((await currentCall()).input.includeStaticAnalysis, true);
    await finish(1);
    await assertCurrent(1);
  });

  await check('Hidden prop changes coalesce into one review on reopening', async () => {
    await reset();
    await change({ visible: false });
    await change({ workspaceRoot: 'C:/hidden-workspace', file: 'src/hidden.ts', code: 'hidden content' });
    assert.equal(await callCount(), 1);
    await finish(0, 'reject');
    await change({ visible: true });
    assert.equal(await callCount(), 2);
    const call = await currentCall();
    assert.equal(call.workspaceRoot, 'C:/hidden-workspace');
    assert.equal(call.input.file, 'src/hidden.ts');
    assert.equal(call.input.code, 'hidden content');
    await assertClean();
    await finish(1);
    await assertCurrent(1);
  });

  await check('Current comment line still navigates to the current file', async () => {
    await reset();
    await change({ file: 'src/navigation.ts' });
    await finish(1);
    await click('.comment-line-button');
    assert.deepEqual(await evaluate('window.codeReviewRace.opened'), [{ path: 'src/navigation.ts', line: 7 }]);
  });

  await check('Code-only reviews keep navigation disabled', async () => {
    await reset({ file: '' });
    assert.equal((await currentCall()).input.file, '');
    await finish(0);
    await assertCurrent(0);
    assert.equal(await evaluate('document.querySelector(".comment-line-button").disabled'), true);
  });

  await check('File-only reviews still start automatically', async () => {
    await reset({ code: '' });
    assert.equal((await currentCall()).input.code, '');
    await finish(0);
    await assertCurrent(0);
  });

  await check('Unmount safely discards a pending rejection', async () => {
    await reset();
    await evaluate('window.codeReviewRace.unmount()');
    await finish(0, 'reject');
    assert.equal(await evaluate('document.querySelector(".code-review-panel") === null'), true);
  });

  assert.equal(errors.length, 0, JSON.stringify(errors));
  assert.equal(reports.filter(report => !report.ok).length, 0, 'all controlled-bridge checks pass');
}).catch(error => {
  fatalError = error.stack || String(error);
  console.error(fatalError);
}).finally(async () => {
  const failed = Boolean(fatalError) || errors.length > 0 || reports.some(report => !report.ok);
  fs.writeFileSync(path.join(output, 'results.json'), JSON.stringify({
    kind: 'real-component-controlled-quality-bridge',
    executesCli: false,
    reports,
    errors,
    fatalError,
  }, null, 2));
  console.log(`CodeReview controlled bridge: ${reports.filter(report => report.ok).length}/${reports.length}; report: ${path.join(output, 'results.json')}`);
  if (reviewWindow && !reviewWindow.isDestroyed()) reviewWindow.destroy();
  await server?.close();
  app.exit(failed ? 1 : 0);
});
