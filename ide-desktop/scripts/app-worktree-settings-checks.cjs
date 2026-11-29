'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

module.exports = async function appWorktreeSettingsChecks(context) {
  const {
    appWindow,
    evaluate,
    click,
    waitFor,
    capture,
    check,
    fixture,
    ownedDirectory,
    reload,
    sendKey,
    insertText,
  } = context;
  const output = path.join(__dirname, '..', 'out', 'app-review');
  fs.mkdirSync(output, { recursive: true });

  for (const [name, value] of Object.entries({ evaluate, click, waitFor, capture, check, fixture, ownedDirectory, reload, sendKey, insertText })) {
    assert.ok(value, `worktree settings reviewContext is missing ${name}`);
  }

  const runId = `${Date.now()}-${process.pid}`;
  const fixturePath = path.resolve(fixture);
  const rootParent = ownedDirectory('worktree-settings-root');
  const worktreeRoot = path.join(rootParent, runId);
  const externalParent = ownedDirectory('worktree-settings-external');
  const externalPath = path.join(externalParent, `detached-${runId}`);
  const dirtyPath = path.join(fixturePath, `worktree-settings-dirty-${runId}.txt`);
  const ignoredPath = path.join(fixturePath, '.aicode', `worktree-settings-ignored-${runId}.txt`);
  fs.mkdirSync(worktreeRoot, { recursive: true });
  fs.mkdirSync(path.dirname(ignoredPath), { recursive: true });

  const gitEnvironment = { ...process.env };
  for (const name of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_COMMON_DIR', 'GIT_INDEX_FILE', 'GIT_OBJECT_DIRECTORY', 'GIT_ALTERNATE_OBJECT_DIRECTORIES']) {
    delete gitEnvironment[name];
  }
  const runGitAt = (cwd, ...args) => execFileSync('git', args[0] === 'check-ignore' ? args : ['--literal-pathspecs', ...args], {
    cwd,
    env: gitEnvironment,
    windowsHide: true,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trimEnd();
  const runGit = (...args) => runGitAt(fixturePath, ...args);
  const normalizePath = value => path.resolve(String(value)).replace(/[\\/]+$/, '').toLowerCase();
  const domPathVariants = value => [...new Set([String(value), path.resolve(String(value)).replace(/\\/g, '/')])];
  const worktreePaths = () => runGit('worktree', 'list', '--porcelain')
    .split(/\r?\n/)
    .filter(line => line.startsWith('worktree '))
    .map(line => line.slice('worktree '.length).trim());
  const isRegistered = target => worktreePaths().some(item => normalizePath(item) === normalizePath(target));
  const readWorktrees = () => evaluate('window.zcodeDesktop.worktrees.list()');
  const settle = context.settle || (() => evaluate('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))'));
  const reports = [];
  const skipped = [
    { name: '资源管理器定位', reason: '按专项边界跳过，避免真实打开外部资源管理器。' },
    { name: 'IPC 错误恢复', reason: '等待主代理提供可注入 worktrees handler 的 reviewContext 钩子。' },
  ];

  const record = async (name, action) => {
    const ok = await check(`WORKTREE SETTINGS ${name}`, action);
    reports.push({ name, ok });
    assert.equal(ok, true, name);
  };

  const markerFor = label => `app-review-worktree-${label}-${runId}`;

  async function markInput(candidates, label) {
    const marker = markerFor(label);
    const result = await evaluate(`(() => {
      const candidates = ${JSON.stringify(candidates)};
      const inputs = [...document.querySelectorAll('input, textarea')];
      const node = inputs.find(input => {
        const attrs = [input.getAttribute('aria-label'), input.getAttribute('name'), input.getAttribute('placeholder'), input.dataset.testid, input.dataset.worktree].filter(Boolean).join(' ');
        return candidates.some(candidate => attrs.toLowerCase().includes(candidate.toLowerCase()));
      });
      if (!node) return null;
      node.setAttribute('data-app-review-target', ${JSON.stringify(marker)});
      return { value: node.value, type: node.type, aria: node.getAttribute('aria-label') };
    })()`);
    assert.ok(result, `Missing ${label} input`);
    return `[data-app-review-target="${marker}"]`;
  }

  async function markButton(candidates, label) {
    const marker = markerFor(label);
    const result = await evaluate(`(() => {
      const candidates = ${JSON.stringify(candidates)};
      const normalize = value => String(value || '').replace(/\\s+/g, ' ').trim().toLowerCase();
      const buttons = [...document.querySelectorAll('button')].filter(button => {
        const bounds = button.getBoundingClientRect();
        return bounds.width > 0 && bounds.height > 0 && !button.disabled;
      });
      const labelOf = button => normalize([button.textContent, button.getAttribute('aria-label'), button.getAttribute('title'), button.dataset.action, button.dataset.worktreeAction].filter(Boolean).join(' '));
      const exact = buttons.find(button => candidates.some(candidate => labelOf(button) === candidate.toLowerCase()));
      const node = exact || buttons.find(button => candidates.some(candidate => labelOf(button).includes(candidate.toLowerCase())));
      if (!node) return null;
      node.setAttribute('data-app-review-target', ${JSON.stringify(marker)});
      return { text: String(node.textContent || '').replace(/\s+/g, ' ').trim(), aria: node.getAttribute('aria-label'), title: node.getAttribute('title') };
    })()`);
    assert.ok(result, `Missing ${label} button`);
    return `[data-app-review-target="${marker}"]`;
  }

  async function clearMarker(selector) {
    await evaluate(`document.querySelector(${JSON.stringify(selector)})?.removeAttribute('data-app-review-target')`);
  }

  async function clickButton(candidates, label) {
    const selector = await markButton(candidates, label);
    try {
      await click(selector);
    } finally {
      await clearMarker(selector);
    }
  }

  async function clickNav(text) {
    const marker = markerFor(`nav-${text}`);
    const selector = `[data-app-review-target="${marker}"]`;
    const found = await evaluate(`(() => {
      const node = [...document.querySelectorAll('.settings-nav-item')].find(item => item.textContent.trim() === ${JSON.stringify(text)});
      if (!node) return false;
      node.setAttribute('data-app-review-target', ${JSON.stringify(marker)});
      return true;
    })()`);
    assert.equal(found, true, `Missing settings navigation item ${text}`);
    try {
      await click(selector);
    } finally {
      await clearMarker(selector);
    }
  }

  async function keyDownUp(key, code, windowsVirtualKeyCode, modifiers = 0) {
    const event = { key, code, windowsVirtualKeyCode, modifiers };
    await sendKey({ type: 'keyDown', ...event });
    await sendKey({ type: 'keyUp', ...event });
    await settle();
  }

  async function replaceInput(selector, value, commitWithEnter = false) {
    await click(selector);
    await keyDownUp('A', 'KeyA', 65, 2);
    await insertText(String(value));
    if (commitWithEnter) await keyDownUp('Enter', 'Enter', 13);
    else await keyDownUp('Tab', 'Tab', 9);
    await settle();
  }

  async function openWorktreeSettings() {
    if (!await evaluate('Boolean(document.querySelector(".settings-view"))')) {
      await waitFor('Boolean(document.querySelector(".rail"))', 'App rail before settings');
      await click('.rail-item.rail-settings');
      await waitFor('Boolean(document.querySelector(".settings-view"))', 'settings view');
    }
    await clickNav('工作树');
    await waitFor('document.querySelector(".settings-page-title")?.textContent.trim() === "工作树"', 'worktree settings page');
    await waitFor('Boolean(window.zcodeDesktop?.worktrees?.list)', 'worktree IPC contract');
  }

  async function refreshWorktrees() {
    await click('button[aria-label="刷新工作树"]');
    const refreshSelector = JSON.stringify('button[aria-label="刷新工作树"]');
    await waitFor(`document.querySelector(${refreshSelector})?.disabled === false`, 'worktree refresh');
    await settle();
  }

  function assertWorktreeContract(result, label) {
    assert.equal(result && result.ok, true, `${label}: ${result?.error || 'worktree IPC returned ok:false'}`);
    assert.ok(Array.isArray(result.worktrees), `${label}: worktrees is not an array`);
    for (const entry of result.worktrees) {
      for (const field of ['id', 'name', 'path', 'head', 'detached', 'locked', 'prunable', 'current', 'managed', 'status']) {
        assert.ok(Object.prototype.hasOwnProperty.call(entry, field), `${label}: missing ${field}`);
      }
      assert.ok(entry.status === 'active' || entry.status === 'archived', `${label}: invalid status`);
      assert.equal(entry.branch === null || typeof entry.branch === 'string', true, `${label}: invalid branch`);
    }
  }

  async function createNamedWorktree(name) {
    let nameInput;
    try {
      nameInput = await markInput(['工作树名称', '创建工作树', 'worktree-name', 'worktree name', 'worktreeName', 'name', '名称'], 'create-name');
    } catch (error) {
      if (!/Missing create-name input/.test(error.message)) throw error;
      await clickButton(['新建工作树', '新建', '添加工作树', '创建工作树'], 'open-create-worktree');
      nameInput = await markInput(['工作树名称', '创建工作树', 'worktree-name', 'worktree name', 'worktreeName', 'name', '名称'], 'create-name');
    }
    await replaceInput(nameInput, name);
    await clickButton(['创建工作树', '创建工作树…', '创建'], 'create-worktree');
    await waitFor(`window.zcodeDesktop.worktrees.list().then(result => result.ok && result.worktrees.some(entry => entry.name === ${JSON.stringify(name)} && entry.status === 'active'))`, `created worktree ${name}`);
    await refreshWorktrees();
    const result = await readWorktrees();
    assertWorktreeContract(result, `create ${name}`);
    const entry = result.worktrees.find(item => item.name === name && item.status === 'active');
    assert.ok(entry, `Created worktree ${name} is missing from production list`);
    return entry;
  }

  async function mutateWorktree(method, id) {
    const result = await evaluate(`window.zcodeDesktop.worktrees[${JSON.stringify(method)}](${JSON.stringify(id)})`);
    assert.equal(result?.ok, true, `${method} failed: ${result?.error || 'unknown error'}`);
    if (result.cleanup) {
      assert.ok(Array.isArray(result.cleanup.archived), `${method} cleanup.archived is not an array`);
      assert.ok(Array.isArray(result.cleanup.skipped), `${method} cleanup.skipped is not an array`);
    }
    await refreshWorktrees();
    return result;
  }

  let originalSettings;
  let originalSize;
  let originalMinimumSize;
  const createdPaths = new Set();
  let fatalError;
  const baselineStatus = runGit('status', '--porcelain=v1');
  const baselineBranches = runGit('branch', '--format=%(refname:short)').split(/\r?\n/).filter(Boolean).sort();
  const baselineHead = runGit('rev-parse', 'HEAD');

  try {
    fs.writeFileSync(dirtyPath, `dirty fixture sentinel ${runId}\n`);
    fs.writeFileSync(ignoredPath, `ignored fixture sentinel ${runId}\n`);
    assert.equal(runGit('check-ignore', '--quiet', '--', path.relative(fixturePath, ignoredPath)), '');

    await record('opens Worktrees from the production rail and exposes the new IPC surface', async () => {
      originalSettings = await evaluate('window.zcodeDesktop.settings.get()');
      assert.ok(originalSettings && originalSettings.preferences, 'settings.get did not return preferences');
      await openWorktreeSettings();
      const result = await readWorktrees();
      assertWorktreeContract(result, 'initial list');
      assert.equal(result.repositoryRoot && normalizePath(result.repositoryRoot), normalizePath(fixturePath));
      assert.equal(result.currentPath && normalizePath(result.currentPath), normalizePath(fixturePath));
      assert.ok(result.rootDirectory, 'worktree root directory is missing');
    });

    const rootInput = await markInput(['工作树根目录', '工作树目录', 'worktree-root', 'worktree root'], 'root');
    await replaceInput(rootInput, worktreeRoot);
    const autoDeleteToggle = await markButton(['自动归档旧工作树', '自动归档', '自动删除旧工作树', '自动清理旧工作树', '自动清理', 'auto delete'], 'auto-delete');
    const autoDeleteState = await evaluate(`document.querySelector(${JSON.stringify(autoDeleteToggle)})?.getAttribute('aria-checked') === 'true'`);
    if (!autoDeleteState) await click(autoDeleteToggle);
    await clearMarker(autoDeleteToggle);
    const keepLimitInput = await markInput(['保留的工作树数量', '最多保留', 'worktreeKeepLimit', 'keep limit'], 'keep-limit');
    await replaceInput(keepLimitInput, 1, true);
    await waitFor(`window.zcodeDesktop.settings.get().then(settings => settings.preferences?.worktreeRoot === ${JSON.stringify(worktreeRoot)} && settings.preferences?.worktreeAutoDelete !== false && Number(settings.preferences?.worktreeKeepLimit) === 1)`, 'worktree preferences persisted');

    await record('creates a named detached managed tree through the production DOM', async () => {
      const first = await createNamedWorktree(`review-first-${runId}`);
      createdPaths.add(first.path);
      assert.equal(first.managed, true);
      assert.equal(first.status, 'active');
      assert.equal(first.detached, true);
      assert.equal(first.branch, null);
      assert.equal(first.current, false);
      assert.equal(normalizePath(first.path).startsWith(normalizePath(worktreeRoot)), true);
      assert.equal(fs.existsSync(first.path), true, 'managed worktree path does not exist');
      assert.equal(isRegistered(first.path), true, 'managed worktree is not registered by Git');
      assert.equal(runGit('rev-parse', '--verify', 'HEAD'), baselineHead);
      assert.deepEqual(runGit('branch', '--format=%(refname:short)').split(/\r?\n/).filter(Boolean).sort(), baselineBranches, 'create added a branch');
      assert.equal(await evaluate(`(() => { const text = document.body.innerText; return ${JSON.stringify(domPathVariants(first.path))}.some(value => text.includes(value)); })()`), true, 'created path is absent from the settings DOM');
    });

    await record('refreshes an externally created detached linked tree without creating a branch', async () => {
      runGit('worktree', 'add', '--detach', externalPath, 'HEAD');
      assert.equal(fs.existsSync(externalPath), true);
      assert.equal(isRegistered(externalPath), true);
      await refreshWorktrees();
      const result = await readWorktrees();
      assertWorktreeContract(result, 'external refresh');
      const external = result.worktrees.find(entry => normalizePath(entry.path) === normalizePath(externalPath));
      assert.ok(external, 'external detached linked tree is missing after refresh');
      assert.equal(external.managed, false);
      assert.equal(external.detached, true);
      assert.equal(external.branch, null);
      assert.equal(external.status, 'active');
      assert.equal(external.current, false);
      assert.equal(await evaluate(`(() => { const text = document.body.innerText; return ${JSON.stringify(domPathVariants(externalPath))}.some(value => text.includes(value)); })()`), true, 'external tree path is absent from the settings DOM');
      assert.deepEqual(runGit('branch', '--format=%(refname:short)').split(/\r?\n/).filter(Boolean).sort(), baselineBranches, 'external detached tree created a branch');
    });

    let firstEntry;
    let secondEntry;
    await record('creates a second tree and archives the older clean managed tree at keepLimit=1', async () => {
      const resultBefore = await readWorktrees();
      firstEntry = resultBefore.worktrees.find(entry => entry.name === `review-first-${runId}`);
      assert.ok(firstEntry, 'first managed tree disappeared before the second create');
      secondEntry = await createNamedWorktree(`review-second-${runId}`);
      createdPaths.add(secondEntry.path);
      const result = await readWorktrees();
      assertWorktreeContract(result, 'automatic archive');
      const archived = result.worktrees.find(entry => entry.id === firstEntry.id);
      assert.ok(archived, 'older managed tree is missing after automatic cleanup');
      assert.equal(archived.status, 'archived');
      assert.equal(archived.managed, true);
      assert.equal(archived.head, firstEntry.head, 'archived snapshot did not retain the original HEAD');
      assert.equal(isRegistered(archived.path), false, 'archived tree remains registered by Git');
      assert.equal(fs.existsSync(archived.path), false, 'archived tree path was not removed');
      const activeSecond = result.worktrees.find(entry => entry.id === secondEntry.id);
      assert.equal(activeSecond.status, 'active');
      assert.equal(isRegistered(activeSecond.path), true);
    });

    await record('archives and restores a managed tree through the production worktree contract', async () => {
      await mutateWorktree('archive', secondEntry.id);
      let result = await readWorktrees();
      const archived = result.worktrees.find(entry => entry.id === secondEntry.id);
      assert.ok(archived);
      assert.equal(archived.status, 'archived');
      assert.equal(isRegistered(archived.path), false);
      assert.equal(fs.existsSync(archived.path), false);
      await mutateWorktree('restore', secondEntry.id);
      result = await readWorktrees();
      const restored = result.worktrees.find(entry => entry.id === secondEntry.id);
      assert.ok(restored);
      assert.equal(restored.status, 'active');
      assert.equal(restored.managed, true);
      assert.equal(restored.detached, true);
      assert.equal(restored.branch, null);
      assert.equal(fs.existsSync(restored.path), true);
      assert.equal(isRegistered(restored.path), true);
    });

    await record('preserves dirty and ignored fixture files while worktree cleanup runs', async () => {
      assert.equal(fs.readFileSync(dirtyPath, 'utf8'), `dirty fixture sentinel ${runId}\n`);
      assert.equal(fs.readFileSync(ignoredPath, 'utf8'), `ignored fixture sentinel ${runId}\n`);
      assert.equal(runGit('check-ignore', '--quiet', '--', path.relative(fixturePath, ignoredPath)), '');
      const status = runGit('status', '--porcelain=v1');
      assert.equal(status.includes(path.basename(dirtyPath)), true);
      assert.equal(status.includes(path.basename(ignoredPath)), false, 'ignored fixture file became visible to Git status');
      for (const line of baselineStatus.split(/\r?\n/).filter(Boolean)) {
        assert.equal(status.includes(line), true, `fixture Git status lost baseline entry ${line}`);
      }

      const dirtyManaged = await createNamedWorktree(`review-dirty-${runId}`);
      createdPaths.add(dirtyManaged.path);
      const dirtyManagedFile = path.join(dirtyManaged.path, `dirty-${runId}.txt`);
      const ignoredManagedFile = path.join(dirtyManaged.path, '.aicode', `ignored-${runId}.txt`);
      fs.mkdirSync(path.dirname(ignoredManagedFile), { recursive: true });
      fs.writeFileSync(dirtyManagedFile, `managed dirty sentinel ${runId}\n`);
      fs.writeFileSync(ignoredManagedFile, `managed ignored sentinel ${runId}\n`);
      assert.equal(runGitAt(dirtyManaged.path, 'check-ignore', '--quiet', '--', path.relative(dirtyManaged.path, ignoredManagedFile)), '');
      assert.equal(runGitAt(dirtyManaged.path, 'status', '--porcelain=v1').includes(path.basename(dirtyManagedFile)), true);

      const cleanAfterDirty = await createNamedWorktree(`review-clean-after-dirty-${runId}`);
      createdPaths.add(cleanAfterDirty.path);
      const afterDirty = await readWorktrees();
      const retainedDirty = afterDirty.worktrees.find(entry => entry.id === dirtyManaged.id);
      assert.ok(retainedDirty, 'dirty managed tree disappeared during cleanup');
      assert.equal(retainedDirty.status, 'active');
      assert.equal(isRegistered(retainedDirty.path), true);
      assert.equal(fs.readFileSync(dirtyManagedFile, 'utf8'), `managed dirty sentinel ${runId}\n`);
      assert.equal(fs.readFileSync(ignoredManagedFile, 'utf8'), `managed ignored sentinel ${runId}\n`);
      assert.equal(afterDirty.worktrees.some(entry => entry.id === cleanAfterDirty.id && entry.status === 'active'), true);
    });

    await record('restores worktree preferences and registrations after a renderer reload', async () => {
      await reload();
      await waitFor('Boolean(document.querySelector(".rail"))', 'reloaded App rail');
      await openWorktreeSettings();
      const rootAfterReload = await markInput(['工作树根目录', '工作树目录', 'worktree-root', 'worktree root'], 'root-after-reload');
      const keepAfterReload = await markInput(['保留的工作树数量', '最多保留', 'worktreeKeepLimit', 'keep limit'], 'keep-after-reload');
      assert.equal(await evaluate(`document.querySelector(${JSON.stringify(rootAfterReload)})?.value`), worktreeRoot);
      assert.equal(Number(await evaluate(`document.querySelector(${JSON.stringify(keepAfterReload)})?.value`)), 1);
      await clearMarker(rootAfterReload);
      await clearMarker(keepAfterReload);
      const autoAfterReload = await markButton(['自动归档旧工作树', '自动归档', '自动删除旧工作树', '自动清理旧工作树', '自动清理', 'auto delete'], 'auto-after-reload');
      assert.equal(await evaluate(`document.querySelector(${JSON.stringify(autoAfterReload)})?.getAttribute('aria-checked')`), 'true');
      await clearMarker(autoAfterReload);
      const result = await readWorktrees();
      assertWorktreeContract(result, 'post-reload list');
      const secondAfterReload = result.worktrees.find(entry => entry.id === secondEntry.id);
      assert.ok(secondAfterReload, 'restored managed tree record disappeared after renderer reload');
      assert.ok(secondAfterReload.status === 'active' || secondAfterReload.status === 'archived');
      assert.ok(result.worktrees.some(entry => normalizePath(entry.path) === normalizePath(externalPath) && entry.managed === false));
    });

    const themeBefore = originalSettings.preferences?.theme ?? 'system';
    await record('renders the worktree settings page in light and dark themes', async () => {
      for (const theme of ['light', 'dark']) {
        const settings = await evaluate('window.zcodeDesktop.settings.get()');
        await evaluate(`window.zcodeDesktop.settings.set({ preferences: { ...${JSON.stringify(settings.preferences || {})}, theme: ${JSON.stringify(theme)} } })`);
        await reload();
        await waitFor(`document.documentElement.dataset.theme === ${JSON.stringify(theme)}`, `${theme} theme`);
        await openWorktreeSettings();
        await waitFor('document.querySelector(".settings-page-title")?.textContent.trim() === "工作树"', `${theme} worktree settings`);
        await capture(`worktree-settings-${theme}`);
      }
    });

    await record('renders the worktree settings page at a narrow real window width without horizontal overflow', async () => {
      originalSize = appWindow.getContentSize();
      originalMinimumSize = appWindow.getMinimumSize();
      appWindow.setMinimumSize(0, 0);
      appWindow.setContentSize(720, Math.max(760, originalSize[1]));
      await waitFor('innerWidth <= 722 && innerWidth >= 718', 'narrow Electron window');
      await openWorktreeSettings();
      assert.equal(await evaluate('document.documentElement.scrollWidth <= document.documentElement.clientWidth + 1'), true, 'narrow settings page horizontally overflows');
      await capture('worktree-settings-narrow');
    });
  } catch (error) {
    fatalError = error.stack || error.message || String(error);
    throw error;
  } finally {
    try {
      if (originalSettings) {
        await evaluate(`window.zcodeDesktop.settings.set(${JSON.stringify({ preferences: originalSettings.preferences })})`).catch(() => {});
      }
      if (originalSize) {
        appWindow.setContentSize(...originalSize);
      }
      if (originalMinimumSize) {
        appWindow.setMinimumSize(...originalMinimumSize);
      }
    } catch {}

    for (const target of [...createdPaths, externalPath]) {
      if (!target || !isRegistered(target)) continue;
      try { runGit('worktree', 'remove', '--force', target); } catch {}
    }
    try { runGit('worktree', 'prune'); } catch {}
    try { fs.rmSync(worktreeRoot, { recursive: true, force: true }); } catch {}
    try { fs.rmSync(externalPath, { recursive: true, force: true }); } catch {}
    try { fs.rmSync(dirtyPath, { force: true }); } catch {}
    try { fs.rmSync(ignoredPath, { force: true }); } catch {}
    try {
      const afterStatus = runGit('status', '--porcelain=v1');
      assert.equal(afterStatus, baselineStatus, 'fixture Git status was not restored after worktree review');
      assert.deepEqual(runGit('branch', '--format=%(refname:short)').split(/\r?\n/).filter(Boolean).sort(), baselineBranches, 'fixture branches changed during worktree review');
    } catch (error) {
      reports.push({ name: 'fixture cleanup', ok: false, error: error.message });
    }
    const report = {
      mode: 'worktree-settings-only',
      fixture: fixturePath,
      worktreeRoot,
      externalDetachedPath: externalPath,
      checks: reports,
      skipped,
      boundaries: {
        createdThroughProductionDom: true,
        gitMutationsLimitedToFixture: true,
        detachedExternalTreeCreatedWithoutBranch: true,
        revealSkippedToAvoidExplorer: true,
        ipcErrorRecoverySkippedUntilHandlerHookExists: true,
        fullAppAndBuildNotRun: true,
        programmaticFocusTraversalClaimed: false,
      },
      passed: reports.filter(item => item.ok).length,
      failed: reports.filter(item => !item.ok).length,
      fatalError,
      ok: !fatalError && reports.every(item => item.ok),
    };
    fs.writeFileSync(path.join(output, 'worktree-settings-results.json'), JSON.stringify(report, null, 2));
  }

  return { ok: reports.every(item => item.ok), reports, skipped };
};
