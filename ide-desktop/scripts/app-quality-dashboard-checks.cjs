'use strict';
require('./lib/probe-guard.cjs');
const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert/strict');

module.exports = async function runDashboardChecks(context) {
  const { evaluate, click, waitFor, settle, check, fixture, sendKey, overrideQualityHandler, capture } = context;
  const output = path.join(__dirname, '..', 'out', 'quality-dashboard-review');
  fs.mkdirSync(output, { recursive: true });
  fs.writeFileSync(path.join(fixture, 'src', 'dashboard-fixture.ts'), 'export function sumPositive(values: number[]) { return values.filter(value => value > 0).reduce((sum, value) => sum + value, 0); }\nexport function double(value: number) { return value * 2; }\n');
  const calls = [];
  let failDependencies = false;
  let failHistory = false;
  const restoreInvocation = overrideQualityHandler('quality.invoke', async (original, event, tool, input, revision) => {
    if (failDependencies && tool === 'analyze_dependencies') {
      calls.push({ tool, input, revision, ok: false, injected: true });
      return { ok: false, output: 'DASHBOARD_DEPENDENCY_FIXTURE_FAILURE' };
    }
    const result = await original(event, tool, input, revision);
    calls.push({ tool, input, revision, ...result });
    return result;
  });
  const restoreHistory = overrideQualityHandler('quality.latest', (original, event, tool) => {
    if (failHistory) throw new Error('DASHBOARD_HISTORY_FIXTURE_FAILURE');
    return original(event, tool);
  });
  const ready = async expected => {
    for (let attempt = 0; attempt < 300; attempt += 1) {
      if (calls.length >= expected && await evaluate('document.querySelector(".quality-dashboard .refresh-btn")?.disabled === false')) return;
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    assert.fail(`Dashboard did not finish ${expected} tool calls: ${JSON.stringify(calls)}`);
  };
  async function setPattern(pattern) {
    await evaluate(`(() => {
      const input = document.querySelector('.quality-dashboard .pattern-input');
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, ${JSON.stringify(pattern)});
      input.dispatchEvent(new Event('input', { bubbles: true }));
    })()`);
    await settle();
  }
  try {
    await sendKey({ type: 'keyDown', key: 'P', code: 'KeyP', windowsVirtualKeyCode: 80, modifiers: 10 });
    await sendKey({ type: 'keyUp', key: 'P', code: 'KeyP', windowsVirtualKeyCode: 80, modifiers: 10 });
    await waitFor('!!document.querySelector(".cmd-input")', 'command palette');
    await evaluate('(() => { const input = document.querySelector(".cmd-input"); Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set.call(input, "显示质量"); input.dispatchEvent(new Event("input", { bubbles: true })); })()');
    await settle();
    await evaluate('[...document.querySelectorAll(".cmd-title")].find(item => item.textContent.trim() === "显示质量").closest("button").click()');
    await waitFor('!!document.querySelector(".quality-dashboard")', 'production quality dashboard');
    const completed = await check('DASHBOARD Three real CLI tools populate one complete production score', async () => {
      await ready(3);
      assert.deepEqual(calls.map(call => call.tool).sort(), ['analyze_complexity', 'analyze_dependencies', 'detect_code_smells']);
      assert.ok(calls.every(call => call.ok), JSON.stringify(calls));
      assert.equal(await evaluate('document.querySelectorAll(".quality-dashboard button.metric-card").length'), 3);
      assert.equal(await evaluate('!!document.querySelector(".quality-dashboard .grade-score")'), true);
    });
    assert.equal(completed, true, 'real CLI dashboard gate');
    await check('DASHBOARD Partial failure never combines old dependencies with the new successful metrics', async () => {
      failDependencies = true;
      await evaluate('(() => { const button = document.querySelector(".quality-dashboard .refresh-btn"); button.click(); button.click(); })()');
      await settle();
      await ready(6);
      assert.equal(calls.length, 6);
      assert.equal(await evaluate('document.querySelectorAll(".quality-dashboard button.metric-card").length'), 2);
      assert.equal(await evaluate('!!document.querySelector(".quality-dashboard .grade-score")'), false);
      assert.match(await evaluate('document.querySelector(".quality-dashboard [role=alert]")?.textContent || ""'), /依赖关系.*DASHBOARD_DEPENDENCY_FIXTURE_FAILURE/);
      await capture('quality-dashboard-partial-failure');
    });
    await check('DASHBOARD History read failures do not block fresh real tool results', async () => {
      failDependencies = false;
      failHistory = true;
      await click('.quality-dashboard .refresh-btn');
      await ready(9);
      assert.equal(calls.length, 9);
      assert.ok(calls.slice(-3).every(call => call.ok));
      assert.equal(await evaluate('document.querySelectorAll(".quality-dashboard button.metric-card").length'), 3);
      assert.equal(await evaluate('!!document.querySelector(".quality-dashboard .grade-score")'), true);
      assert.equal(await evaluate('!!document.querySelector(".quality-dashboard [role=alert]")'), false);
    });
    await check('DASHBOARD Changing scope clears the old score and sends the new pattern to all real tools', async () => {
      failHistory = false;
      await setPattern('src/dashboard-fixture.ts');
      assert.equal(await evaluate('!!document.querySelector(".quality-dashboard .grade-score")'), false);
      await click('.quality-dashboard .refresh-btn');
      await ready(12);
      assert.equal(calls.length, 12);
      assert.ok(calls.slice(-3).every(call => call.ok && call.input.pattern === 'src/dashboard-fixture.ts'));
      assert.equal(await evaluate('document.querySelectorAll(".quality-dashboard button.metric-card").length'), 3);
    });
  } finally {
    restoreInvocation();
    restoreHistory();
    fs.writeFileSync(path.join(output, 'production-tool-results.json'), JSON.stringify(calls, null, 2));
  }
};
