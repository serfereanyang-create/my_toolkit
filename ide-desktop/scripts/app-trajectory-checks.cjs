'use strict';
require('./lib/probe-guard.cjs');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { createWorkspaceService } = require('../electron/workspace.cjs');

module.exports = async function runTrajectoryChecks(context) {
  const { evaluate, click, waitFor, capture, check, fixture, sendKey } = context;
  const reviewRoot = path.resolve(__dirname, '..', 'out', 'app-review');
  const fixtureRoot = path.resolve(fixture);
  const inside = (root, target) => {
    const relative = path.relative(root, target);
    return !path.isAbsolute(relative) && relative !== '..' && !relative.startsWith(`..${path.sep}`);
  };
  assert.ok(inside(reviewRoot, fixtureRoot) && path.relative(reviewRoot, fixtureRoot), 'Fixture must be below out/app-review');
  const guarded = (target) => {
    const resolved = path.resolve(target);
    assert.ok(inside(fixtureRoot, resolved), `Path escapes review fixture: ${resolved}`);
    const exists = fs.existsSync(resolved);
    const canonical = fs.realpathSync(exists ? resolved : path.dirname(resolved));
    assert.ok(inside(reviewRoot, canonical) && inside(fixtureRoot, canonical), `Path escapes out/app-review: ${canonical}`);
    if (exists) assert.equal(fs.lstatSync(resolved).isSymbolicLink(), false, `Refusing symlink: ${resolved}`);
    return resolved;
  };
  guarded(fixtureRoot);
  assert.equal(JSON.parse(fs.readFileSync(guarded(path.join(fixtureRoot, '.app-review-owned.json')), 'utf8')).owner, 'yoycode-app-review-v1');
  const readState = () => evaluate(`(() => {
    const element = document.getElementById('root')?.firstElementChild;
    const key = element && Object.keys(element).find(name => name.startsWith('__reactFiber$'));
    for (let fiber = element?.[key]; fiber; fiber = fiber.return) {
      for (let hook = fiber.memoizedState; hook; hook = hook.next) {
        const state = hook.memoizedState;
        if (state && typeof state.workspaceRoot === 'string' && Array.isArray(state.chat)) {
          return { workspaceRoot: state.workspaceRoot, activeSessionId: state.activeSessionId, runningSessions: state.runningSessions ?? [] };
        }
      }
    }
    throw new Error('Cannot read the built App state hook');
  })()`);
  const state = await readState();
  const sameRoot = (root) => assert.equal(fs.realpathSync(root).toLowerCase(), fs.realpathSync(fixtureRoot).toLowerCase(), 'App/session must use the isolated fixture');
  sameRoot(state.workspaceRoot);
  const railIds = await evaluate('[...document.querySelectorAll(".rail-session[data-session-id]")].map(element => element.dataset.sessionId)');
  const validId = (id) => typeof id === 'string' && /^[A-Za-z0-9_.-]+$/.test(id);
  const sessionId = context.activeSessionId || state.activeSessionId || railIds.find(id => validId(id) && fs.existsSync(guarded(path.join(fixtureRoot, '.aicode', 'sessions', `${id}.json`))));
  assert.ok(validId(sessionId), 'An existing fixture session is required; pass activeSessionId or expose it in the rail');
  assert.ok(!state.runningSessions.includes(sessionId), 'Trajectory review requires an idle fixture session');
  const workspace = createWorkspaceService();
  workspace.setRoot(fixtureRoot);
  const sessionPath = guarded(workspace.sessionAbsolutePath(sessionId));
  const savedSession = JSON.parse(fs.readFileSync(sessionPath, 'utf8'));
  assert.equal(savedSession.id, sessionId);
  sameRoot(savedSession.workspaceRoot);
  const trajectoryPath = guarded(sessionPath.replace(/\.json$/, '.trajectory.jsonl'));
  const original = fs.existsSync(trajectoryPath) ? fs.readFileSync(trajectoryPath) : null;
  const runId = randomUUID();
  const record = (step, firstOutputMs) => ({
    requestId: `app-review-${runId}-${step}`, turnId: `app-review-${runId}`, step,
    startedAt: '2026-10-29T00:00:00.000Z', completedAt: '2026-10-29T00:00:01.200Z',
    durationMs: 1200, model: `trajectory-review-${runId.slice(0, 8)}-${step}`, provider: 'app-review', ok: true,
    requestMessageCount: 1, requestTail: [{ role: 'user', content: 'Isolated trajectory refresh review' }],
    responseText: `Fixture response ${step}`, toolNames: [], promptChars: 40,
    usage: { inputTokens: 12, outputTokens: 4 },
    streamMetrics: { transport: 'sse', durationMs: 1200, timeToFirstEventMs: 100, timeToFirstOutputMs: firstOutputMs,
      eventCount: 3, outputDeltaCount: 1, outputChars: `Fixture response ${step}`.length,
      interEventP50Ms: 300, interEventP95Ms: 500, maxInterEventMs: 500 },
  });
  const first = record(1, 345);
  const second = record(2, 678);
  const secondLine = JSON.stringify(second);
  const split = Math.floor(secondLine.length / 2);
  const panel = '.inspector .trajectory-panel';
  const refresh = `${panel} button[aria-label="刷新模型轨迹"]`;
  const entry = '.inspector button.insp-row[title="每次模型调用的请求上下文与返回内容"]';
  const openPanel = async () => {
    await click('.git-capsule .git-capsule-seg:first-child');
    await waitFor('!!document.querySelector(".inspector .inspector-back")', 'InspectorSidebar changes level');
    await click('.inspector .inspector-back');
    await waitFor(`!!document.querySelector(${JSON.stringify(entry)})`, 'InspectorSidebar trajectory entry');
    await click(entry);
    await waitFor(`!!document.querySelector(${JSON.stringify(panel)})`, 'model trajectory panel');
  };
  const visible = (expected, timeoutMs = 6500) => evaluate(`new Promise((resolve, reject) => {
    const panel = document.querySelector(${JSON.stringify(panel)});
    const startedAt = performance.now();
    const timer = setInterval(() => {
      const elapsedMs = performance.now() - startedAt;
      if (!panel?.isConnected || elapsedMs > ${timeoutMs}) {
        clearInterval(timer);
        reject(new Error('Trajectory row did not appear in the same open panel: ' + ${JSON.stringify(expected.model)}));
        return;
      }
      const row = [...panel.querySelectorAll('.traj-row')].find(row => row.querySelector('.traj-model')?.textContent === ${JSON.stringify(expected.model)});
      if (row?.querySelector('.traj-ttft')?.textContent === ${JSON.stringify(`首输出 ${expected.streamMetrics.timeToFirstOutputMs}ms`)}) {
        clearInterval(timer);
        resolve({ elapsedMs: Math.round(elapsedMs), count: panel.querySelectorAll('.traj-row').length });
      }
    }, 50);
  })`);
  const gate = async (name, action) => assert.equal(await check(`TRAJECTORY ${name}`, action), true, `${name} gate`);
  let expectedBytes;
  const append = (text) => {
    assert.deepEqual(fs.readFileSync(guarded(trajectoryPath)), expectedBytes, 'Fixture trajectory changed concurrently');
    fs.appendFileSync(guarded(trajectoryPath), text, 'utf8');
    expectedBytes = Buffer.concat([expectedBytes, Buffer.from(text)]);
  };
  let automaticRefreshMs;
  const manualRefreshMs = {};
  try {
    await gate('InspectorSidebar opens the real model trajectory panel', async () => {
      const selector = `.rail-session[data-session-id=${JSON.stringify(sessionId)}] .rail-convo`;
      await waitFor(`!!document.querySelector(${JSON.stringify(selector)})`, 'existing fixture conversation');
      await click(selector);
      await waitFor(`document.querySelector(${JSON.stringify(selector)})?.getAttribute('aria-current') === 'page'`, 'active fixture conversation');
      const active = await readState();
      assert.equal(active.activeSessionId, sessionId);
      sameRoot(active.workspaceRoot);
      const before = fs.existsSync(guarded(trajectoryPath)) ? fs.readFileSync(trajectoryPath) : null;
      assert.deepEqual(before, original, 'Fixture trajectory changed before seeding');
      const seed = `${JSON.stringify(first)}\n${secondLine.slice(0, split)}`;
      fs.writeFileSync(guarded(trajectoryPath), seed, 'utf8');
      expectedBytes = Buffer.from(seed);
      await openPanel();
      assert.equal(await evaluate('typeof window.zcodeDesktop.sessions.trajectory'), 'function');
    });
    await gate('Production preload/IPC retains the complete row beside an unfinished JSONL row', async () => {
      const result = await evaluate(`window.zcodeDesktop.sessions.trajectory(${JSON.stringify(sessionId)})`);
      assert.equal(result.ok, true, result.error);
      assert.deepEqual(result.records, [first], 'The CLI dist reader must skip the incomplete second line');
      assert.equal((await visible(first)).count, 1, 'Model and first-output time render from real IPC');
      await capture('trajectory-first-complete-partial-second');
    });
    await gate('Filesystem read errors preserve the previous records and recover after refresh', async () => {
      const heldPath = guarded(`${trajectoryPath}.held-${runId}`);
      assert.equal(fs.existsSync(heldPath), false);
      assert.deepEqual(fs.readFileSync(guarded(trajectoryPath)), expectedBytes);
      fs.renameSync(guarded(trajectoryPath), heldPath);
      try {
        fs.mkdirSync(guarded(trajectoryPath));
        const result = await evaluate(`window.zcodeDesktop.sessions.trajectory(${JSON.stringify(sessionId)})`);
        assert.equal(result.ok, false, 'Filesystem read failure must reach the IPC error response');
        assert.ok(result.error);
        await waitFor(`!document.querySelector(${JSON.stringify(refresh)})?.disabled`, 'refresh before filesystem failure');
        await click(refresh);
        await waitFor(`!!document.querySelector(${JSON.stringify(panel + ' .trajectory-status')})`, 'previous snapshot status');
        assert.match(await evaluate(`document.querySelector(${JSON.stringify(panel + ' .trajectory-status')})?.textContent || ''`), /上次成功读取的\s*\d+\s*条记录/);
        assert.equal(await evaluate(`document.querySelectorAll(${JSON.stringify(panel + ' .traj-row')}).length`), 1);
      } finally {
        if (fs.existsSync(trajectoryPath)) {
          assert.equal(fs.lstatSync(guarded(trajectoryPath)).isDirectory(), true);
          assert.deepEqual(fs.readdirSync(trajectoryPath), []);
          fs.rmdirSync(guarded(trajectoryPath));
        }
        assert.deepEqual(fs.readFileSync(guarded(heldPath)), expectedBytes);
        fs.renameSync(guarded(heldPath), trajectoryPath);
      }
      await waitFor(`!document.querySelector(${JSON.stringify(refresh)})?.disabled`, 'refresh after restoring file');
      await click(refresh);
      await waitFor(`!document.querySelector(${JSON.stringify(panel + ' .trajectory-status')})`, 'filesystem failure recovered');
      assert.equal((await visible(first)).count, 1);
    });
    await gate('Completing the second JSONL row automatically updates the open panel', async () => {
      append(`${secondLine.slice(split)}\n`);
      const observed = await visible(second);
      automaticRefreshMs = observed.elapsedMs;
      assert.equal(observed.count, 2, 'Both complete records survive the 3-second poll');
      await capture('trajectory-auto-refresh');
    });
    await gate('Refresh reads newly appended records through click and keyboard Enter', async () => {
      let previous = second;
      for (const [index, mode] of ['click', 'keyboard'].entries()) {
        await openPanel();
        await visible(previous);
        await waitFor(`document.querySelector(${JSON.stringify(refresh)})?.disabled === false`, 'enabled trajectory refresh button');
        const next = record(index + 3, index === 0 ? 210 : 432);
        append(`${JSON.stringify(next)}\n`);
        const startedAt = Date.now();
        if (mode === 'click') {
          await click(refresh);
        } else {
          await evaluate(`document.querySelector(${JSON.stringify(refresh)}).focus()`);
          assert.equal(await evaluate(`document.activeElement === document.querySelector(${JSON.stringify(refresh)})`), true);
          await sendKey({ type: 'keyDown', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, text: '\r' });
          await sendKey({ type: 'keyUp', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 });
        }
        assert.equal((await visible(next, 1200)).count, next.step);
        manualRefreshMs[mode] = Date.now() - startedAt;
        assert.ok(manualRefreshMs[mode] < 2000, `${mode} must finish before the fresh panel's 3-second poll`);
        previous = next;
      }
      await capture('trajectory-manual-click-keyboard');
    });
    return { sessionId, sessionPath, trajectoryPath, automaticRefreshMs, manualRefreshMs };
  } finally {
    await evaluate('document.querySelector(".inspector-close")?.click()').catch(() => undefined);
    if (expectedBytes) {
      assert.deepEqual(fs.readFileSync(guarded(trajectoryPath)), expectedBytes, 'Concurrent fixture changes detected; refusing to overwrite them');
      if (original) fs.writeFileSync(guarded(trajectoryPath), original);
      else fs.unlinkSync(guarded(trajectoryPath));
    }
  }
};
