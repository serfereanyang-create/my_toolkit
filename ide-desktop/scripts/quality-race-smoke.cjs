'use strict';
require('./lib/probe-guard.cjs');
const { app, BrowserWindow } = require('electron');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const root = path.resolve(__dirname, '..');
const output = path.join(root, 'out', 'quality-race-review');
fs.mkdirSync(output, { recursive: true });
app.setPath('userData', path.join(output, 'profile'));
app.disableHardwareAcceleration();
let server;
let reviewWindow;
const errors = [];
const reports = [];
let failed = false;
const evaluate = expression => reviewWindow.webContents.executeJavaScript(expression, true);
const settle = () => evaluate('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))');
async function waitFor(expression) {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    if (await evaluate(expression)) return;
    await new Promise(resolve => setTimeout(resolve, 30));
  }
  assert.fail(`Timed out: ${expression}`);
}
async function reset(panel, latest = {}) {
  await evaluate(`window.qualityRace.reset(${JSON.stringify(panel)}, ${JSON.stringify(latest)})`);
  await settle();
}
async function change(patch) {
  await evaluate(`window.qualityRace.change(${JSON.stringify(patch)})`);
  await settle();
}
async function finish(index, result = false) {
  await evaluate(`window.qualityRace.finish(${index}, ${JSON.stringify(result)})`);
  await settle();
}
async function type(selector, text) {
  await evaluate(`(() => {
    const input = document.querySelector(${JSON.stringify(selector)});
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, ${JSON.stringify(text)});
    input.dispatchEvent(new Event('input', { bubbles: true }));
  })()`);
  await settle();
}
async function check(name, action) {
  try { await action(); reports.push({ name, ok: true }); console.log(`PASS ${name}`); }
  catch (error) { reports.push({ name, ok: false, error: error.message }); console.error(`FAIL ${name}: ${error.message}`); }
}
const dashboardTools = [
  { name: 'analyze_complexity', tab: 'complexity', card: '复杂度', failure: '复杂度' },
  { name: 'detect_code_smells', tab: 'smells', card: '代码异味', failure: '代码异味' },
  { name: 'analyze_dependencies', tab: 'dependencies', card: '依赖健康', failure: '依赖关系' },
];
const defaultPattern = 'src/**/*.{ts,tsx}';
const dashboardRefresh = '.quality-dashboard .dashboard-header .refresh-btn';
async function clickDashboardRefresh() {
  await evaluate(`document.querySelector(${JSON.stringify(dashboardRefresh)}).click()`);
  await settle();
}
async function closeDashboard() {
  await evaluate('document.querySelector("[aria-label=关闭代码质量仪表盘]").click()');
  await settle();
  assert.equal(await evaluate('document.querySelector(".quality-dashboard") === null'), true);
}
async function dashboardRound(start, pattern = defaultPattern, revision = 'revision-0') {
  await waitFor(`window.qualityRace.calls.length >= ${start + 3}`);
  const calls = await evaluate('window.qualityRace.calls');
  assert.equal(calls.length, start + 3, 'A Dashboard round must invoke exactly three tools');
  const round = calls.slice(start).map((call, offset) => ({ ...call, index: start + offset }));
  assert.deepEqual(round.map(call => call.name).sort(), dashboardTools.map(tool => tool.name).sort());
  for (const call of round) {
    assert.deepEqual(call.input, { pattern }, `${call.name} must receive the current pattern`);
    assert.equal(call.revision, revision, `${call.name} must use the starting revision`);
  }
  return round;
}
async function finishDashboardRound(start) {
  for (const offset of [2, 0, 1]) await finish(start + offset);
}
async function rejectTool(index, message = `LATE_FAILURE_${index}`) {
  await evaluate(`window.qualityRace.reject(${index}, ${JSON.stringify(message)})`);
  await settle();
}
async function dashboardView() {
  async function select(tab) {
    await evaluate(`document.querySelector("#quality-tab-${tab}").click()`);
    await settle();
    assert.equal(await evaluate(`document.querySelector("#quality-tab-${tab}").getAttribute("aria-selected")`), 'true');
  }
  await select('overview');
  const view = await evaluate(`(() => {
    const dialog = document.querySelector('.quality-dashboard[role=dialog]');
    return {
      overview: dialog.textContent,
      cards: Array.from(dialog.querySelectorAll('.metric-card .metric-title'), element => element.textContent),
      score: dialog.querySelector('.score-hero .grade-score')?.textContent ?? null,
      trend: dialog.querySelector('.score-compare')?.textContent ?? null,
      alerts: Array.from(dialog.querySelectorAll('[role=alert]'), element => element.textContent).join(' '),
      busy: dialog.querySelector('.refresh-btn').disabled,
    };
  })()`);
  view.tabs = {};
  for (const tool of dashboardTools) {
    await select(tool.tab);
    view.tabs[tool.name] = await evaluate('document.querySelector(".dashboard-content").textContent');
  }
  await select('overview');
  view.text = [view.overview, ...Object.values(view.tabs)].join('\n');
  return view;
}
async function assertDashboardResults(start, successful = dashboardTools.map(tool => tool.name)) {
  const view = await dashboardView();
  const calls = await evaluate(`window.qualityRace.calls.slice(${start}, ${start + 3})`);
  assert.deepEqual(view.cards.sort(), dashboardTools.filter(tool => successful.includes(tool.name)).map(tool => tool.card).sort());
  for (const tool of dashboardTools) {
    const index = start + calls.findIndex(call => call.name === tool.name);
    const marker = new RegExp(`QUALITY_RESULT_${index}(?!\\d)`);
    if (successful.includes(tool.name)) assert.match(view.tabs[tool.name], marker, `${tool.name} must retain this round's result`);
    else assert.doesNotMatch(view.text, marker, `${tool.name} must not expose a failed result`);
  }
  assert.equal(view.score, successful.length === 3 ? '97 分' : null);
  assert.equal(view.busy, false);
  return view;
}
function historyReplies(pattern = defaultPattern, revision = 'historical-previous') {
  const data = [
    { totalFiles: 1, totalFunctions: 100, averageCyclomatic: 1, averageCognitive: 1, hotspots: [], distribution: { low: 100, moderate: 0, high: 0, critical: 0 }, files: [] },
    { totalSmells: 0, byType: {}, bySeverity: { info: 0, minor: 0, major: 0, critical: 0 }, topSmells: [] },
    { totalModules: 100, externalDependencies: 2, circularDependencies: [], godModules: [], isolatedModules: [] },
  ];
  return Object.fromEntries(dashboardTools.map((tool, index) => [tool.name, { record: {
    schemaVersion: 1, tool: tool.name, capturedAt: '2026-10-27T10:00:00.000Z', revision,
    input: { pattern }, result: { ok: true, output: '', data: data[index] },
  } }]));
}
async function dashboardChecks() {
  await check('Dashboard: three real tools receive the current pattern and revision and publish one complete snapshot', async () => {
    await reset('dashboard');
    await dashboardRound(0);
    assert.deepEqual((await evaluate('window.qualityRace.latestCalls')).map(call => call.name).sort(), dashboardTools.map(tool => tool.name).sort());
    await finish(2);
    let view = await dashboardView();
    assert.equal(view.score, null);
    assert.equal(view.cards.length, 0);
    assert.equal(view.busy, true);
    await finish(0);
    view = await dashboardView();
    assert.equal(view.cards.length, 0);
    assert.equal(view.busy, true);
    await finish(1);
    view = await assertDashboardResults(0);
    assert.equal(view.alerts, '');
    assert.equal(view.trend, null);
  });
  for (const oldFinishesFirst of [true, false]) {
    await check(`Dashboard: workspace changes discard all three old responses ${oldFinishesFirst ? 'before' : 'after'} new completion`, async () => {
      await reset('dashboard');
      await dashboardRound(0);
      await evaluate('window.qualityRace.changeRevision("workspace-second-revision")');
      await change({ workspaceRoot: 'C:/quality-second' });
      await dashboardRound(3, defaultPattern, 'workspace-second-revision');
      if (oldFinishesFirst) {
        await finishDashboardRound(0);
        const pendingView = await dashboardView();
        assert.doesNotMatch(pendingView.text, /\bQUALITY_RESULT_[012]\b/);
        assert.equal(pendingView.cards.length, 0);
        assert.equal(pendingView.busy, true);
      }
      await finishDashboardRound(3);
      if (!oldFinishesFirst) await finishDashboardRound(0);
      const view = await assertDashboardResults(3);
      assert.doesNotMatch(view.text, /\bQUALITY_RESULT_[012]\b/);
      assert.equal(await evaluate('window.qualityRace.calls.length'), 6);
    });
  }
  for (const outcome of ['success', 'reject']) {
    for (const whileClosed of [true, false]) {
      await check(`Dashboard: old ${outcome} settled ${whileClosed ? 'while closed' : 'after reopening'} cannot affect the reopened round`, async () => {
        await reset('dashboard');
        await dashboardRound(0);
        await closeDashboard();
        async function settleOld() {
          for (const index of [1, 2, 0]) {
            if (outcome === 'reject') await rejectTool(index);
            else await finish(index);
          }
        }
        if (whileClosed) await settleOld();
        await change({ visible: true });
        await dashboardRound(3);
        if (!whileClosed) await settleOld();
        let view = await dashboardView();
        assert.equal(view.busy, true);
        assert.equal(view.cards.length, 0);
        assert.equal(view.score, null);
        assert.equal(view.alerts, '');
        assert.doesNotMatch(view.text, /\b(?:QUALITY_RESULT|LATE_FAILURE)_[012]\b/);
        await finishDashboardRound(3);
        view = await assertDashboardResults(3);
        assert.equal(view.alerts, '');
        assert.doesNotMatch(view.text, /\b(?:QUALITY_RESULT|LATE_FAILURE)_[012]\b/);
      });
    }
  }
  await check('Dashboard: repeated same-tick analyze clicks create exactly one round of three tools', async () => {
    await reset('dashboard');
    await dashboardRound(0);
    await finishDashboardRound(0);
    await evaluate(`(() => { const button = document.querySelector(${JSON.stringify(dashboardRefresh)}); button.click(); button.click(); button.click(); })()`);
    await settle();
    await dashboardRound(3);
    await finishDashboardRound(3);
    await assertDashboardResults(3);
    assert.equal(await evaluate('window.qualityRace.calls.length'), 6);
  });
  await check('Dashboard: changing the pattern clears the old score and all tools receive the new pattern', async () => {
    await reset('dashboard', historyReplies());
    await dashboardRound(0);
    await finishDashboardRound(0);
    assert.match((await dashboardView()).trend, /上次评分\s*100\s*分/);
    await type('.quality-dashboard .pattern-input', 'tests/**/*.ts');
    let view = await dashboardView();
    assert.equal(view.score, null);
    assert.equal(view.trend, null);
    assert.doesNotMatch(view.text, /\bQUALITY_RESULT_[012]\b/);
    await clickDashboardRefresh();
    await dashboardRound(3, 'tests/**/*.ts');
    await finishDashboardRound(3);
    view = await assertDashboardResults(3);
    assert.equal(view.trend, null);
    assert.doesNotMatch(view.text, /\bQUALITY_RESULT_[012]\b/);
  });
  for (const failedTool of dashboardTools) {
    await check(`Dashboard: a new unsuccessful ${failedTool.name} cannot borrow the previous successful metric for a score`, async () => {
      await reset('dashboard', historyReplies());
      await dashboardRound(0);
      await finishDashboardRound(0);
      assert.equal((await assertDashboardResults(0)).score, '97 分');
      await clickDashboardRefresh();
      const round = await dashboardRound(3);
      const failedCall = round.find(call => call.name === failedTool.name);
      await finish(failedCall.index, { ok: false, output: `CURRENT_FAILURE_${failedCall.index}` });
      for (const call of round.filter(call => call !== failedCall)) await finish(call.index);
      const view = await assertDashboardResults(3, dashboardTools.filter(tool => tool !== failedTool).map(tool => tool.name));
      assert.match(view.alerts, /部分分析失败/);
      assert.ok(view.alerts.includes(`${failedTool.failure}：`));
      assert.ok(view.alerts.includes(`CURRENT_FAILURE_${failedCall.index}`));
      assert.equal(view.trend, null);
      assert.match(view.overview, /分析尚未完整/);
      assert.doesNotMatch(view.overview, /没有严重问题/);
      assert.doesNotMatch(view.text, /\bQUALITY_RESULT_[012]\b/);
    });
    await check(`Dashboard: rejected ${failedTool.name} preserves the other two successful analyses and names the failed metric`, async () => {
      await reset('dashboard');
      const round = await dashboardRound(0);
      const failedCall = round.find(call => call.name === failedTool.name);
      await rejectTool(failedCall.index, `CURRENT_REJECTION_${failedCall.index}`);
      for (const call of round.filter(call => call !== failedCall)) await finish(call.index);
      const view = await assertDashboardResults(0, dashboardTools.filter(tool => tool !== failedTool).map(tool => tool.name));
      assert.match(view.alerts, /部分分析失败/);
      assert.ok(view.alerts.includes(`${failedTool.failure}：`));
      assert.ok(view.alerts.includes(`CURRENT_REJECTION_${failedCall.index}`));
      assert.match(view.overview, /分析尚未完整/);
      assert.doesNotMatch(view.overview, /没有严重问题/);
    });
  }
  await check('Dashboard: three failures remove the score and a real Retry click starts a clean successful round', async () => {
    await reset('dashboard');
    const round = await dashboardRound(0);
    for (const call of round) await rejectTool(call.index, `CURRENT_REJECTION_${call.index}`);
    const failedView = await assertDashboardResults(0, []);
    assert.match(failedView.alerts, /所有分析均失败/);
    for (const tool of dashboardTools) assert.ok(failedView.alerts.includes(`${tool.failure}：`));
    await evaluate('document.querySelector(".quality-dashboard [role=alert] button").click()');
    await settle();
    await dashboardRound(3);
    await finishDashboardRound(3);
    const view = await assertDashboardResults(3);
    assert.equal(view.alerts, '');
    assert.doesNotMatch(view.text, /CURRENT_REJECTION_/);
  });
  for (const failedNames of [...dashboardTools.map(tool => [tool.name]), dashboardTools.map(tool => tool.name)]) {
    await check(`Dashboard: latest failures for ${failedNames.join(', ')} do not block current analysis`, async () => {
      const latest = historyReplies();
      for (const name of failedNames) latest[name] = { error: `HISTORY_FAILURE_${name}` };
      await reset('dashboard', latest);
      await dashboardRound(0);
      assert.equal(await evaluate('window.qualityRace.latestCalls.length'), 3);
      await finishDashboardRound(0);
      const view = await assertDashboardResults(0);
      assert.equal(view.trend, null);
      assert.equal(view.alerts, '');
      assert.doesNotMatch(view.text, /HISTORY_FAILURE_/);
    });
  }
  for (const invalidation of ['workspace', 'close/reopen']) {
    await check(`Dashboard: delayed history from an old ${invalidation} cannot launch tools or inject a trend`, async () => {
      await reset('dashboard', Object.fromEntries(dashboardTools.map(tool => [tool.name, { deferred: true }])));
      await waitFor('window.qualityRace.latestCalls.length === 3');
      assert.equal(await evaluate('window.qualityRace.calls.length'), 0);
      for (const tool of dashboardTools) await evaluate(`window.qualityRace.setLatest(${JSON.stringify(tool.name)}, null)`);
      if (invalidation === 'workspace') await change({ workspaceRoot: 'C:/quality-second' });
      else { await closeDashboard(); await change({ visible: true }); }
      await dashboardRound(0);
      assert.equal(await evaluate('window.qualityRace.latestCalls.length'), 6);
      const oldHistory = historyReplies();
      const latestCalls = await evaluate('window.qualityRace.latestCalls.slice(0, 3)');
      for (let index = 0; index < latestCalls.length; index += 1) {
        await evaluate(`window.qualityRace.finishLatest(${index}, ${JSON.stringify(oldHistory[latestCalls[index].name].record)})`);
      }
      await settle();
      assert.equal(await evaluate('window.qualityRace.calls.length'), 3);
      await finishDashboardRound(0);
      const view = await assertDashboardResults(0);
      assert.equal(view.trend, null);
      assert.equal(view.alerts, '');
    });
  }
  const missingRevisions = historyReplies();
  for (const tool of dashboardTools) delete missingRevisions[tool.name].record.revision;
  const historyCases = [
    { name: 'a coherent earlier historical revision is comparable with the current revision', latest: historyReplies(), valid: true },
    { name: 'a coherent history at the current revision remains comparable', latest: historyReplies(defaultPattern, 'revision-0'), valid: true },
    ...dashboardTools.flatMap(tool => {
      const wrongPattern = historyReplies();
      wrongPattern[tool.name].record.input.pattern = 'other/**/*.ts';
      const mixedRevision = historyReplies();
      mixedRevision[tool.name].record.revision = 'another-historical-revision';
      const emptyRevision = historyReplies();
      emptyRevision[tool.name].record.revision = '';
      const unsuccessful = historyReplies();
      unsuccessful[tool.name].record.result.ok = false;
      return [
        { name: `${tool.name} with a different pattern prevents comparison`, latest: wrongPattern },
        { name: `${tool.name} from a different historical revision prevents a mixed score`, latest: mixedRevision },
        { name: `${tool.name} without a nonempty historical revision prevents comparison`, latest: emptyRevision },
        { name: `${tool.name} with result.ok=false prevents comparison even when data exists`, latest: unsuccessful },
      ];
    }),
    { name: 'a missing historical metric prevents comparison', latest: { ...historyReplies(), analyze_dependencies: { record: null } } },
    { name: 'three records with missing revisions cannot form a historical score', latest: missingRevisions },
  ];
  for (const scenario of historyCases) {
    await check(`Dashboard history: ${scenario.name}`, async () => {
      await reset('dashboard', scenario.latest);
      await dashboardRound(0);
      await finishDashboardRound(0);
      const view = await assertDashboardResults(0);
      if (scenario.valid) {
        assert.match(view.trend, /上次评分\s*100\s*分/);
        assert.match(view.trend, /下降\s*3\s*分/);
      } else assert.equal(view.trend, null, 'Unrelated or incomplete histories must not produce a score trend');
      assert.equal(view.alerts, '');
    });
  }
  await check('Dashboard: edits during analysis compare all three tools with the starting revision', async () => {
    await reset('dashboard');
    await dashboardRound(0);
    await evaluate('window.qualityRace.changeRevision("edited-during-dashboard-analysis")');
    await finishDashboardRound(0);
    await assertDashboardResults(0);
    assert.match(await evaluate('document.querySelector(".quality-stale-banner")?.textContent || ""'), /可能过期/);
  });
  await check('Dashboard: controlled same-count revision changes set stale and restoring the revision clears it', async () => {
    await reset('dashboard');
    await dashboardRound(0);
    await finishDashboardRound(0);
    assert.equal(await evaluate('document.querySelector(".quality-stale-banner") === null'), true);
    await evaluate('window.qualityRace.changeRevision("same-count-dashboard-edit"); window.qualityRace.pollRevision()');
    await settle();
    assert.match(await evaluate('document.querySelector(".quality-stale-banner")?.textContent || ""'), /可能过期/);
    await assertDashboardResults(0);
    await evaluate('window.qualityRace.changeRevision("revision-0"); window.qualityRace.pollRevision()');
    await settle();
    assert.equal(await evaluate('document.querySelector(".quality-stale-banner") === null'), true);
  });
  await check('Dashboard: unavailable revision stays explicit until reanalysis captures a verified revision', async () => {
    await reset('dashboard');
    await dashboardRound(0);
    await finishDashboardRound(0);
    await evaluate('window.qualityRace.changeRevision("", false); window.qualityRace.pollRevision()');
    await settle();
    assert.match(await evaluate('document.querySelector(".quality-stale-banner")?.textContent || ""'), /无法确认.*读取上限/);
    await evaluate('window.qualityRace.changeRevision("verified-dashboard-next")');
    await clickDashboardRefresh();
    await dashboardRound(3, defaultPattern, 'verified-dashboard-next');
    await finishDashboardRound(3);
    await assertDashboardResults(3);
    assert.equal(await evaluate('document.querySelector(".quality-stale-banner") === null'), true);
  });
}
app.whenReady().then(async () => {
  const { createServer } = require('vite');
  server = await createServer({ root, clearScreen: false, server: { host: '127.0.0.1', port: 0 }, plugins: [{
    name: 'quality-race-review', configureServer(vite) {
      vite.middlewares.use('/__quality-race', async (_request, response, next) => {
        try {
          const html = await vite.transformIndexHtml('/__quality-race', '<!doctype html><html lang="zh-CN"><body><div id="root"></div><script type="module" src="/scripts/quality-race-fixture.tsx"></script></body></html>');
          response.setHeader('content-type', 'text/html; charset=utf-8');
          response.end(html);
        } catch (error) { next(error); }
      });
    },
  }] });
  await server.listen();
  reviewWindow = new BrowserWindow({ show: false, width: 1180, height: 900, webPreferences: { offscreen: true, backgroundThrottling: false, sandbox: true, contextIsolation: true } });
  reviewWindow.webContents.on('console-message', (_event, level, message) => { if (level >= 3) errors.push(message); });
  await reviewWindow.loadURL(`http://127.0.0.1:${server.httpServer.address().port}/__quality-race`);
  await waitFor('document.documentElement.dataset.qualityRaceReady === "true"');
  await check('Performance discards a late result when its file is cleared', async () => {
    await reset('performance');
    await waitFor('window.qualityRace.calls.length === 1');
    await change({ file: null });
    await finish(0);
    assert.equal(await evaluate('document.querySelector(".performance-result") === null'), true);
  });
  await check('Performance reopening a panel does not reveal a hidden failure', async () => {
    await reset('performance');
    await change({ visible: false });
    await finish(0, true);
    await change({ visible: true, file: 'src/second.ts' });
    assert.equal(await evaluate('document.body.textContent.includes("LATE_FAILURE_0")'), false);
    await finish(1);
    assert.equal(await evaluate('document.body.textContent.includes("QUALITY_RESULT_1")'), true);
  });
  await check('Coverage reopening starts a fresh request after a hidden response', async () => {
    await reset('coverage');
    await change({ visible: false });
    await finish(0);
    await change({ visible: true });
    assert.equal(await evaluate('window.qualityRace.calls.length'), 2);
    assert.equal(await evaluate('document.querySelector(".coverage-result") === null'), true);
  });
  await check('Coverage editing the analysis scope discards an old result', async () => {
    await reset('coverage');
    await type('.coverage-options input[type=text]', 'tests/**/*.ts');
    await finish(0);
    assert.equal(await evaluate('document.querySelector(".coverage-result") === null'), true);
    assert.equal(await evaluate('document.querySelector(".analyze-btn").disabled'), false);
  });
  await check('Refactor changing selection releases loading without waiting for the old request', async () => {
    await reset('refactor');
    await evaluate('document.querySelector(".preview-btn").click()');
    await change({ file: 'src/second.ts' });
    assert.equal(await evaluate('document.querySelector(".preview-btn").disabled'), false);
    await finish(0);
    assert.equal(await evaluate('document.querySelector(".refactor-preview") === null'), true);
  });
  await check('Refactor changed content at the same coordinates invalidates pending results', async () => {
    await reset('refactor');
    await evaluate('document.querySelector(".preview-btn").click()');
    await change({ content: 'const edited = 2;\nreturn edited;' });
    await finish(0);
    assert.equal(await evaluate('document.querySelector(".refactor-preview") === null'), true);
  });
  await check('Refactor editing the proposed name invalidates the approved preview', async () => {
    await reset('refactor');
    await evaluate('document.querySelector(".preview-btn").click()');
    await finish(0);
    assert.equal(await evaluate('!!document.querySelector(".refactor-preview")'), true);
    await type('.refactor-form input[type=text]', 'differentMethod');
    assert.equal(await evaluate('document.querySelector(".refactor-preview") === null'), true);
  });
  await check('Refactor hiding and reopening a pending request remains actionable', async () => {
    await reset('refactor');
    await evaluate('document.querySelector(".preview-btn").click()');
    await change({ visible: false });
    await change({ visible: true });
    assert.equal(await evaluate('document.querySelector(".preview-btn").disabled'), false);
    await finish(0, true);
    assert.equal(await evaluate('document.body.textContent.includes("LATE_FAILURE_0")'), false);
  });
  await check('Repeated refactor clicks create only one pending tool request', async () => {
    await reset('refactor');
    await evaluate('(() => { const button = document.querySelector(".preview-btn"); button.click(); button.click(); })()');
    assert.equal(await evaluate('window.qualityRace.calls.length'), 1);
  });
  await check('A late performance response cannot end or overwrite its newer file request', async () => {
    await reset('performance');
    await change({ file: 'src/second.ts' });
    await finish(0);
    assert.equal(await evaluate('document.querySelector(".analyze-btn").disabled'), true);
    await finish(1);
    assert.equal(await evaluate('document.body.textContent.includes("QUALITY_RESULT_1")'), true);
    assert.equal(await evaluate('document.body.textContent.includes("QUALITY_RESULT_0")'), false);
  });
  for (const panel of ['coverage', 'performance', 'refactor']) {
    await check(`${panel}: switching workspace invalidates same-path results`, async () => {
      await reset(panel);
      if (panel === 'refactor') await evaluate('document.querySelector(".preview-btn").click()');
      await change({ workspaceRoot: 'C:/quality-second' });
      await finish(0);
      assert.equal(await evaluate('document.body.textContent.includes("QUALITY_RESULT_0")'), false);
      if (panel === 'refactor') assert.equal(await evaluate('document.querySelector(".preview-btn").disabled'), false);
      else {
        assert.equal(await evaluate('window.qualityRace.calls.length'), 2);
        await finish(1);
        assert.equal(await evaluate('document.body.textContent.includes("QUALITY_RESULT_1")'), true);
      }
    });
  }
  for (const panel of ['coverage', 'performance']) {
    await check(`${panel}: repeated analyze clicks create one new request`, async () => {
      await reset(panel);
      await finish(0);
      await evaluate('(() => { const button = document.querySelector(".analyze-btn"); button.click(); button.click(); })()');
      assert.equal(await evaluate('window.qualityRace.calls.length'), 2);
      await finish(1);
      assert.equal(await evaluate('document.body.textContent.includes("QUALITY_RESULT_1")'), true);
    });
  }
  await check('The agent application request matches the current approved refactor preview', async () => {
    await reset('refactor');
    await evaluate('document.querySelector(".preview-btn").click()');
    await finish(0);
    await type('.refactor-form input[type=text]', 'currentApprovedMethod');
    assert.equal(await evaluate('document.querySelector(".apply-btn") === null'), true);
    await evaluate('document.querySelector(".preview-btn").click()');
    await finish(1);
    await evaluate('document.querySelector(".apply-btn").click()');
    const prompts = await evaluate('window.qualityRace.prompts');
    assert.equal(prompts.length, 1);
    assert.match(prompts[0], /currentApprovedMethod/);
    assert.equal(await evaluate('window.qualityRace.calls[1].input.operations[0].methodName'), 'currentApprovedMethod');
  });
  for (const panel of ['coverage', 'performance']) {
    await check(`${panel}: edits during analysis are compared with the starting revision`, async () => {
      await reset(panel);
      await evaluate('window.qualityRace.changeRevision("same-count-edited-content")');
      await finish(0);
      assert.equal(await evaluate('window.qualityRace.calls[0].revision'), 'revision-0');
      assert.match(await evaluate('document.querySelector(".quality-stale-banner")?.textContent || ""'), /可能过期/);
    });
    await check(`${panel}: same-count content changes after analysis trigger the stale banner`, async () => {
      await reset(panel);
      await finish(0);
      assert.equal(await evaluate('document.querySelector(".quality-stale-banner") === null'), true);
      await evaluate('window.qualityRace.changeRevision("same-count-next-edit"); window.qualityRace.pollRevision()');
      await settle();
      assert.match(await evaluate('document.querySelector(".quality-stale-banner")?.textContent || ""'), /可能过期/);
      await evaluate('window.qualityRace.changeRevision("revision-0"); window.qualityRace.pollRevision()');
      await settle();
      assert.equal(await evaluate('document.querySelector(".quality-stale-banner") === null'), true);
    });
    await check(`${panel}: failed revision checks remain explicit until a verified reanalysis`, async () => {
      await reset(panel);
      await finish(0);
      await evaluate('window.qualityRace.changeRevision("", false); window.qualityRace.pollRevision()');
      await settle();
      assert.match(await evaluate('document.querySelector(".quality-stale-banner")?.textContent || ""'), /无法确认.*读取上限/);
      await evaluate('window.qualityRace.changeRevision("verified-next")');
      await evaluate('document.querySelector(".analyze-btn").click()');
      await settle();
      await finish(1);
      assert.equal(await evaluate('document.querySelector(".quality-stale-banner") === null'), true);
    });
  }
  await dashboardChecks();
  assert.equal(errors.length, 0, JSON.stringify(errors));
  assert.equal(reports.filter(report => !report.ok).length, 0);
}).catch(error => { failed = true; console.error(error.stack || error); }).finally(async () => {
  fs.writeFileSync(path.join(output, 'results.json'), JSON.stringify({ reports, errors }, null, 2));
  if (reviewWindow && !reviewWindow.isDestroyed()) reviewWindow.destroy();
  await server?.close();
  app.exit(failed ? 1 : 0);
});
