'use strict';
require('./lib/probe-guard.cjs');
require('./lib/require-fresh-dist.cjs');

const electron = require('electron');
const { app } = electron;
const Module = require('node:module');
const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const { captureOffscreenPage } = require('../electron/offscreen-capture.cjs');
const root = path.resolve(__dirname, '..');
const output = path.join(root, 'out', 'app-review');
fs.mkdirSync(output, { recursive: true });
function ownedDirectory(name) {
  const directory = path.resolve(output, name);
  const relative = path.relative(output, directory);
  assert.ok(relative && !relative.startsWith('..') && !path.isAbsolute(relative));
  const marker = path.join(directory, '.app-review-owned.json');
  if (fs.existsSync(directory)) {
    assert.ok(fs.existsSync(marker), `Refusing to reuse an unmarked directory: ${directory}`);
    assert.equal(JSON.parse(fs.readFileSync(marker, 'utf8')).owner, 'yoycode-app-review-v1');
  }
  fs.mkdirSync(directory, { recursive: true });
  fs.writeFileSync(marker, JSON.stringify({ owner: 'yoycode-app-review-v1' }));
  return directory;
}
const fixture = ownedDirectory('fixture');
const profile = ownedDirectory('profile');
const reviewGitConfig = path.join(profile, 'review.gitconfig');
fs.writeFileSync(reviewGitConfig, '');
process.env.GIT_CONFIG_GLOBAL = reviewGitConfig;
process.env.GIT_CONFIG_NOSYSTEM = '1';
const fixtureGitEnv = { ...process.env };
for (const name of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_COMMON_DIR', 'GIT_INDEX_FILE', 'GIT_OBJECT_DIRECTORY', 'GIT_ALTERNATE_OBJECT_DIRECTORIES']) delete fixtureGitEnv[name];
const runGit = (...args) => execFileSync('git', ['--literal-pathspecs', ...args], { cwd: fixture, env: fixtureGitEnv, windowsHide: true, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trimEnd();
if (!fs.existsSync(path.join(fixture, '.git'))) runGit('init', '-b', 'main');
assert.equal(path.resolve(runGit('rev-parse', '--show-toplevel')).toLowerCase(), fixture.toLowerCase());
runGit('config', 'user.name', 'UI Review');
runGit('config', 'user.email', 'review@example.invalid');
runGit('config', 'core.autocrlf', 'false');
runGit('config', 'commit.gpgSign', 'false');
const hooks = path.join(fixture, 'hooks');
fs.mkdirSync(hooks, { recursive: true });
runGit('config', 'core.hooksPath', hooks);
// An earlier autonomous fixture task may have created its own board branch.
// Return this marked, disposable repository to the main test branch without
// resetting or cleaning any files. Personal workspaces never enter this path.
if (runGit('branch', '--show-current') !== 'main') runGit('switch', 'main');
fs.mkdirSync(path.join(fixture, 'src'), { recursive: true });
const seeds = {
  '.gitignore': '.aicode/\n.app-review-owned.json\nhooks/\n',
  'src/session.ts': 'export const tokenVersion = 1;\nexport const scope = "workspace";\n',
  'src/partial.ts': 'export const version = "base";\n',
  'src/page.html': '<main>\n<h1>Before</h1>\n</main>\n',
  'src/removed.ts': 'export const removed = true;\n',
  'src/literal[1].txt': 'selected literal baseline\n',
  'src/literal1.txt': 'matching peer baseline\n',
  'src/说明 文档.txt': 'Unicode baseline\n',
  'src/rename-source.txt': 'rename baseline\n',
};
for (const [name, contents] of Object.entries(seeds)) fs.writeFileSync(path.join(fixture, name), contents);
fs.writeFileSync(path.join(fixture, 'src/image.bin'), Buffer.from([0, 1, 2, 3]));
runGit('rm', '--cached', '--force', '--ignore-unmatch', '--', 'src/renamed 中文.txt');
runGit('add', '--', ...Object.keys(seeds), 'src/image.bin');
try { runGit('diff', '--cached', '--quiet'); }
catch { runGit('commit', '-m', 'UI review baseline'); }
fs.writeFileSync(path.join(fixture, 'src/session.ts'), 'export const tokenVersion = 2;\nexport const scope = "workspace";\nexport const refreshed = true;\n');
fs.writeFileSync(path.join(fixture, 'src/page.html'), '<main>\n<h1>Updated</h1>\n</main>\n');
fs.writeFileSync(path.join(fixture, 'src/partial.ts'), 'export const version = "staged";\n');
runGit('add', '--', 'src/partial.ts');
fs.writeFileSync(path.join(fixture, 'src/partial.ts'), 'export const version = "working";\n');
fs.unlinkSync(path.join(fixture, 'src/removed.ts'));
fs.writeFileSync(path.join(fixture, 'src/image.bin'), Buffer.from([0, 4, 5, 6]));
fs.writeFileSync(path.join(fixture, 'src/new.ts'), 'export const greeting = "新文件";\nexport const ready = true;\n');
const settingsPath = path.join(profile, 'settings.json');
if (fs.existsSync(settingsPath)) assert.equal(JSON.parse(fs.readFileSync(settingsPath, 'utf8')).activeProviderId, 'mock');
const { defaultSettings } = require('../electron/settings-store.cjs');
fs.writeFileSync(settingsPath, JSON.stringify({ ...defaultSettings, recentWorkspaces: [fixture], preferences: { theme: 'light', 'gen.turnNotify': 'never', 'gen.permissionNotify': false } }, null, 2));
app.setPath('userData', profile);
const sessionData = path.join(profile, 'chromium');
fs.mkdirSync(sessionData, { recursive: true });
app.setPath('sessionData', sessionData);
const browserPerformance = process.argv.includes('--browser-performance-only');
if (!browserPerformance) app.disableHardwareAcceleration();
delete process.env.VITE_DEV_SERVER_URL;
const reports = [];
const errors = [];
const expectedRendererCrashes = new WeakSet();
let previewWindow;
const mainPreloadPath = path.resolve(root, 'electron', 'preload.cjs').toLowerCase();
class ReviewWindow extends electron.BrowserWindow {
  constructor(options) {
    super({ ...options, show: false, webPreferences: { ...options.webPreferences, ...(!browserPerformance ? { offscreen: true, backgroundThrottling: false } : {}) } });
    if (browserPerformance) this.once('ready-to-show', () => this.showInactive());
    this.reviewWindowOptions = options;
    const preloadPath = typeof options?.webPreferences?.preload === 'string'
      ? path.resolve(options.webPreferences.preload).toLowerCase()
      : '';
    if (preloadPath === mainPreloadPath) previewWindow = this;
    this.webContents.on('console-message', (_event, level, message) => { if (level >= 3) errors.push(message); });
    this.webContents.on('render-process-gone', (_event, details) => {
      if (details.reason === 'crashed' && expectedRendererCrashes.delete(this.webContents)) return;
      errors.push(JSON.stringify(details));
    });
  }
  show() {}
  focus() {}
}
const originalLoad = Module._load;
const qualityHandlers = new Map();
const registerReviewHandler = electron.ipcMain.handle.bind(electron.ipcMain);
electron.ipcMain.handle = (channel, handler) => {
  if (channel === 'quality.invoke' || channel === 'quality.latest') qualityHandlers.set(channel, handler);
  return registerReviewHandler(channel, handler);
};
const isolatedElectron = new Proxy(electron, { get: (target, property) => property === 'BrowserWindow' ? ReviewWindow : Reflect.get(target, property) });
Module._load = function(request, parent, isMain) {
  return request === 'electron' ? isolatedElectron : originalLoad.call(this, request, parent, isMain);
};
require('../electron/main.cjs');
const evaluate = (expression) => previewWindow.webContents.executeJavaScript(expression, true);
const settle = () => evaluate('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))');
async function waitFor(expression, name) {
  new (require('node:vm').Script)(expression);
  for (let attempt = 0; attempt < 300; attempt += 1) {
    if (previewWindow && !previewWindow.isDestroyed() && await evaluate(expression).catch(() => false)) return;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  assert.fail(`Timed out waiting for ${name}`);
}
async function check(name, action) {
  try { await action(); reports.push({ name, ok: true }); console.log(`PASS ${name}`); return true; }
  catch (error) {
    reports.push({ name, ok: false, error: error.message }); console.error(`FAIL ${name}: ${error.message}`);
    try {
      fs.writeFileSync(path.join(output, 'observed-failure-dom.html'), await evaluate('document.documentElement.outerHTML'));
      await capture('observed-failure');
    } catch {}
    return false;
  }
}
const text = (selector) => evaluate(`document.querySelector(${JSON.stringify(selector)})?.textContent || ''`);
const exists = (selector) => evaluate(`Boolean(document.querySelector(${JSON.stringify(selector)}))`);
async function click(selector) {
  const point = await evaluate(`(() => { const element = document.querySelector(${JSON.stringify(selector)}); if (!element) throw new Error('Missing control: ' + ${JSON.stringify(selector)}); element.scrollIntoView({ block: 'nearest' }); const bounds = element.getBoundingClientRect(); return { x: bounds.left + bounds.width / 2, y: bounds.top + bounds.height / 2 }; })()`);
  await clickPoint(point);
}
async function clickPoint(point) {
  for (const type of ['mousePressed', 'mouseReleased']) await previewWindow.webContents.debugger.sendCommand('Input.dispatchMouseEvent', { type, button: 'left', clickCount: 1, ...point });
  await settle();
}
async function dragPoint(from, to) {
  await previewWindow.webContents.debugger.sendCommand('Input.dispatchMouseEvent', { type: 'mousePressed', button: 'left', buttons: 1, clickCount: 1, ...from });
  const steps = 4;
  for (let index = 1; index <= steps; index += 1) {
    const point = { x: from.x + (to.x - from.x) * index / steps, y: from.y + (to.y - from.y) * index / steps };
    await previewWindow.webContents.debugger.sendCommand('Input.dispatchMouseEvent', { type: 'mouseMoved', button: 'left', buttons: 1, ...point });
  }
  await previewWindow.webContents.debugger.sendCommand('Input.dispatchMouseEvent', { type: 'mouseReleased', button: 'left', buttons: 0, clickCount: 1, ...to });
  await settle();
}
async function capture(name, options = {}) {
  const { image: frame, png } = await captureOffscreenPage(previewWindow.webContents, { timeoutMs: 5000, ...options });
  assert.equal(frame.isEmpty(), false, 'App capture contains real pixels');
  fs.writeFileSync(path.join(output, `${name}.png`), png);
  return frame;
}
async function gitWorkspace() {
  if (await exists('.git-diff-back')) await click('.git-diff-back');
  if (!await exists('.gtx-panel[aria-label="源代码管理"]')) {
    await click('.rail button[aria-label="新标签页"]');
    await waitFor('!!document.querySelector(".newtab-page")', 'new tab for Git entry');
    await click('.newtab-open[data-newtab-action="review"]');
  }
  await waitFor('document.querySelector(".gtx-repository")?.getAttribute("aria-busy") === "false"', 'Git workspace');
}
async function openDiff(file, group = '未暂存') {
  await gitWorkspace();
  await click(`.gtx-file-group[aria-label=${JSON.stringify(group)}] .gtx-file-open[data-git-path=${JSON.stringify(file)}]`);
  await waitFor('document.querySelector(".git-file-diff")?.getAttribute("aria-busy") === "false"', `real diff for ${file}`);
}
app.whenReady().then(async () => {
  console.log('Loading the built App with its real preload and main IPC');
  await waitFor('!!document.querySelector(".rail")', 'restored isolated workspace');
  previewWindow.webContents.debugger.attach('1.3');
  await evaluate(`(() => {
    const key = 'yoycode.pet.v1';
    const current = JSON.parse(localStorage.getItem(key) || '{}');
    localStorage.setItem(key, JSON.stringify({ ...current, visible: true, right: 24, bottom: 24 }));
  })()`);
  await new Promise((resolve, reject) => {
    const timeout = setTimeout(() => reject(new Error('App reload after pet state reset did not finish')), 30000);
    previewWindow.webContents.once('did-finish-load', () => { clearTimeout(timeout); resolve(); });
    previewWindow.webContents.reload();
  });
  await waitFor('!!document.querySelector(".rail")', 'reloaded isolated workspace');
  await evaluate(`(() => {
    const NativeWorker = window.Worker;
    const audit = [];
    window.appWorkerReview = audit;
    window.Worker = class extends NativeWorker {
      constructor(url, options) {
        super(url, options);
        const record = { url: String(url), name: options?.name, received: 0, errors: [] };
        audit.push(record);
        this.addEventListener('message', () => { record.received += 1; });
        this.addEventListener('error', event => record.errors.push(event.message));
      }
    };
  })()`);
  const booted = await check('Built App restores the isolated real Git workspace', async () => {
    const status = await evaluate('window.zcodeDesktop.git.status()');
    assert.equal(status.ok, true);
    assert.ok(status.staged.some(file => file.path === 'src/partial.ts'));
    assert.ok(status.untracked.includes('src/new.ts'));
    await capture('startup');
  });
  assert.equal(booted, true, 'App startup gate');
  await check('YOY pet frontend stays hidden in the real App', async () => {
    assert.equal(await exists('[data-testid="pet-widget"]'), false);
    assert.equal(await exists('.pet-reopen'), false);
    assert.equal(await evaluate('JSON.parse(localStorage.getItem("yoycode.pet.v1") || "{}").visible'), true, 'legacy visible setting remains stored but cannot reopen the hidden frontend');
  });
  await check('Worktree settings reads the current tree through production IPC', async () => {
    const result = await evaluate('window.zcodeDesktop.git.worktrees()');
    assert.equal(result.ok, true, result.error);
    assert.ok(Array.isArray(result.worktrees));
    assert.equal(result.worktrees.filter((worktree) => worktree.current).length, 1);
    assert.equal(result.worktrees.some((worktree) => worktree.branch === 'main'), true);
  });
  const repositoryBefore = { status: runGit('status', '--porcelain=v1'), diff: runGit('diff', '--binary'), cached: runGit('diff', '--cached', '--binary') };
  const expectedFiles = repositoryBefore.status.split(/\r?\n/).filter(Boolean).length;
  const navigated = await check('Source control is reachable from the New Tab workspace entry', async () => {
    await click('.rail button[aria-label="新标签页"]');
    await waitFor('!!document.querySelector(".newtab-page")', 'New Tab workspace');
    assert.equal(await evaluate(`!!document.querySelector('.newtab-open[data-newtab-action="review"]')`), true);
    await click('.newtab-open[data-newtab-action="review"]');
    await waitFor('!!document.querySelector(".gtx-file-group")', 'real Git file groups');
    await capture('git-workspace');
  });
  assert.equal(navigated, true, 'Git navigation gate');
  const reviewContext = { appWindow: previewWindow, evaluate, click, clickPoint, waitFor, capture, check, fixture, ownedDirectory, gitWorkspace, settle,
    expectRendererCrash: (contents) => {
      assert.notEqual(contents, previewWindow.webContents, 'the main application renderer must never be an expected crash');
      assert.equal(contents.isDestroyed(), false);
      expectedRendererCrashes.add(contents);
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          expectedRendererCrashes.delete(contents);
          contents.removeListener('render-process-gone', observed);
          reject(new Error('Expected controlled renderer crash did not occur'));
        }, 10000);
        const observed = (_event, details) => {
          clearTimeout(timer);
          if (details.reason === 'crashed') resolve();
          else reject(new Error(`Unexpected controlled renderer exit: ${details.reason}`));
        };
        contents.once('render-process-gone', observed);
      });
    },
    overrideQualityHandler: (channel, transform) => {
      assert.ok(channel === 'quality.invoke' || channel === 'quality.latest');
      const original = qualityHandlers.get(channel);
      assert.equal(typeof original, 'function');
      electron.ipcMain.removeHandler(channel);
      registerReviewHandler(channel, (...args) => transform(original, ...args));
      return () => { electron.ipcMain.removeHandler(channel); registerReviewHandler(channel, original); };
    },
    reload: () => new Promise((resolve, reject) => {
      const timeout = setTimeout(() => reject(new Error('App reload did not finish')), 30000);
      previewWindow.webContents.once('did-finish-load', () => { clearTimeout(timeout); resolve(); });
      previewWindow.webContents.reload();
    }),
    sendKey: (event) => previewWindow.webContents.debugger.sendCommand('Input.dispatchKeyEvent', event),
    insertText: (text) => previewWindow.webContents.debugger.sendCommand('Input.insertText', { text }),
    /** Move the mouse without pressing: :hover-revealed controls need the state
     *  established before a click, or the click lands on what is underneath. */
    moveMouse: (point) => previewWindow.webContents.debugger.sendCommand('Input.dispatchMouseEvent', { type: 'mouseMoved', ...point }),
  };
  const runWrites = () => require('./app-write-checks.cjs')(reviewContext);
  if (browserPerformance) {
    await require('./app-browser-performance-checks.cjs')(reviewContext);
    assert.deepEqual(reports.filter(report => !report.ok), [], 'sidebar browser performance failures');
    assert.deepEqual(errors, [], 'renderer errors');
    return;
  }
  if (process.argv.includes('--native-background-only')) {
    await require('./app-native-background-checks.cjs')(reviewContext);
    assert.deepEqual(reports.filter(report => !report.ok), [], 'native background workflow failures');
    assert.deepEqual(errors, [], 'renderer errors');
    return;
  }
  if (process.argv.includes('--layout-only')) {
    await require('./app-layout-checks.cjs')(reviewContext);
    assert.deepEqual(reports.filter(report => !report.ok), [], 'responsive workspace layout failures');
    assert.deepEqual(errors, [], 'renderer errors');
    return;
  }
  if (process.argv.includes('--workbench-design-only')) {
    await require('./app-workbench-design-checks.cjs')(reviewContext);
    assert.deepEqual(reports.filter(report => !report.ok), [], 'workbench redesign failures');
    assert.deepEqual(errors, [], 'renderer errors');
    return;
  }
  if (process.argv.includes('--output-format-only')) {
    await require('./app-output-format-checks.cjs')(reviewContext);
    assert.deepEqual(reports.filter(report => !report.ok), [], 'output format workflow failures');
    assert.deepEqual(errors, [], 'renderer errors');
    return;
  }
  if (process.argv.includes('--preview-pane-only')) {
    await require('./app-preview-pane-checks.cjs')(reviewContext);
    assert.deepEqual(reports.filter(report => !report.ok), [], 'preview pane workflow failures');
    assert.deepEqual(errors, [], 'renderer errors');
    return;
  }
  if (process.argv.includes('--sidebar-overlap-only')) {
    await require('./app-sidebar-overlap-checks.cjs')(reviewContext);
    assert.deepEqual(reports.filter(report => !report.ok), [], 'sidebar overlap workflow failures');
    assert.deepEqual(errors, [], 'renderer errors');
    return;
  }
  if (process.argv.includes('--runtime-warning-only')) {
    await require('./app-runtime-warning-checks.cjs')(reviewContext);
    assert.deepEqual(reports.filter(report => !report.ok), [], 'runtime warning workflow failures');
    assert.deepEqual(errors, [], 'renderer errors');
    return;
  }
  if (process.argv.includes('--task-files-restore-only')) {
    await require('./app-task-files-restore-checks.cjs')(reviewContext);
    assert.deepEqual(reports.filter(report => !report.ok), [], 'task file restore workflow failures');
    assert.deepEqual(errors, [], 'renderer errors');
    return;
  }
  if (process.argv.includes('--task-files-only')) {
    await require('./app-task-files-checks.cjs')(reviewContext);
    assert.deepEqual(reports.filter(report => !report.ok), [], 'task files workflow failures');
    assert.deepEqual(errors, [], 'renderer errors');
    return;
  }
  if (process.argv.includes('--composer-design-only')) {
    await require('./app-composer-design-checks.cjs')(reviewContext);
    assert.deepEqual(reports.filter(report => !report.ok), [], 'composer design workflow failures');
    assert.deepEqual(errors, [], 'renderer errors');
    return;
  }
  if (process.argv.includes('--titlebar-only')) {
    await require('./app-titlebar-checks.cjs')(reviewContext);
    assert.deepEqual(reports.filter(report => !report.ok), [], 'titlebar workflow failures');
    assert.deepEqual(errors, [], 'renderer errors');
    return;
  }
  if (process.argv.includes('--desktop-shell-only')) {
    await require('./app-desktop-shell-checks.cjs')(reviewContext);
    assert.deepEqual(reports.filter(report => !report.ok), [], 'desktop shell workflow failures');
    assert.deepEqual(errors, [], 'renderer errors');
    return;
  }
  const runSync = () => require('./app-sync-checks.cjs')(reviewContext);
  const runBackground = () => require('./app-background-checks.cjs')(reviewContext);
  const runCancellation = () => require('./app-cancel-checks.cjs')(reviewContext);
  const runTaskBoard = () => require('./app-task-board-checks.cjs')(reviewContext);
  const runCopy = () => require('./app-copy-checks.cjs')(reviewContext);
  const runNewTab = () => require('./app-newtab-checks.cjs')(reviewContext);
  const runContextPanel = () => require('./app-context-checks.cjs')(reviewContext);
  const runAttachments = () => require('./app-attachment-checks.cjs')(reviewContext);
  if (process.argv.includes('--workspace-tools-only')) {
    const workspaceToolsReport = await require('./app-workspace-tools-checks.cjs')(reviewContext);
    assert.equal(workspaceToolsReport.ok, true, 'workspace tools dedicated report');
    assert.deepEqual(reports.filter(report => !report.ok), [], 'workspace tools failures');
    assert.deepEqual(errors, [], 'renderer errors');
    return;
  }
  if (process.argv.includes('--worktrees-only')) {
    assert.deepEqual(reports.filter(report => !report.ok), [], 'worktree settings failures');
    assert.deepEqual(errors, [], 'renderer errors');
    return;
  }
  if (process.argv.includes('--worktree-settings-only')) {
    await require('./app-worktree-settings-checks.cjs')(reviewContext);
    assert.deepEqual(reports.filter(report => !report.ok), [], 'worktree settings review failures');
    assert.deepEqual(errors, [], 'renderer errors');
    return;
  }
  if (process.argv.includes('--settings-integrations-only')) {
    await require('./app-settings-integrations-checks.cjs')(reviewContext);
    assert.deepEqual(reports.filter(report => !report.ok), [], 'settings integrations review failures');
    assert.deepEqual(errors, [], 'renderer errors');
    return;
  }
  if (process.argv.includes('--delegation-only')) {
    await require('./app-delegation-checks.cjs')(reviewContext);
    assert.deepEqual(reports.filter(report => !report.ok), [], 'delegation settings failures');
    assert.deepEqual(errors, [], 'renderer errors');
    return;
  }
  if (process.argv.includes('--task-settings-only')) {
    await require('./app-task-settings-checks.cjs')(reviewContext);
    assert.deepEqual(reports.filter(report => !report.ok), [], 'task settings failures');
    assert.deepEqual(errors, [], 'renderer errors');
    return;
  }
  if (process.argv.includes('--response-language-only')) {
    await require('./app-response-language-checks.cjs')(reviewContext);
    assert.deepEqual(reports.filter(report => !report.ok), [], 'response language settings failures');
    assert.deepEqual(errors, [], 'renderer errors');
    return;
  }
  if (process.argv.includes('--model-settings-only')) {
    await require('./app-model-settings-checks.cjs')(reviewContext);
    assert.deepEqual(reports.filter(report => !report.ok), [], 'model settings failures');
    assert.deepEqual(errors, [], 'renderer errors');
    return;
  }
  if (process.argv.includes('--hooks-only')) {
    await require('./app-hooks-settings-checks.cjs')(reviewContext);
    assert.deepEqual(reports.filter(report => !report.ok), [], 'hooks settings failures');
    assert.deepEqual(errors, [], 'renderer errors');
    return;
  }
  if (process.argv.includes('--work-area-restart-only')) {
    await require('./app-work-area-restart-checks.cjs')(reviewContext);
    assert.deepEqual(reports.filter(report => !report.ok), [], 'work area process restart failures');
    assert.deepEqual(errors, [], 'renderer errors');
    return;
  }
  if (process.argv.includes('--work-area-formats-only')) {
    await require('./app-work-area-formats-checks.cjs')(reviewContext);
    assert.deepEqual(reports.filter(report => !report.ok), [], 'work area format failures');
    assert.deepEqual(errors, [], 'renderer errors');
    return;
  }
  if (process.argv.includes('--work-area-background-app-only') || process.argv.includes('--work-area-auto-frame-only')) {
    await require('./app-work-area-background-app-checks.cjs')(reviewContext);
    assert.deepEqual(reports.filter(report => !report.ok), [], 'background app result failures');
    assert.deepEqual(errors, [], 'renderer errors');
    return;
  }
  if (process.argv.includes('--session-restore-only')) {
    await require('./app-session-restore-checks.cjs')(reviewContext);
    assert.deepEqual(reports.filter(report => !report.ok), [], 'session restoration failures');
    assert.deepEqual(errors, [], 'renderer errors');
    return;
  }
  if (process.argv.includes('--work-area-only')) {
    await require('./app-work-area-checks.cjs')(reviewContext);
    assert.deepEqual(reports.filter(report => !report.ok), [], 'automatic work area failures');
    assert.deepEqual(errors, [], 'renderer errors');
    return;
  }
  if (process.argv.includes('--toast-session-only')) {
    await require('./app-toast-session-checks.cjs')(reviewContext);
    assert.deepEqual(reports.filter(report => !report.ok), [], 'toast session failures');
    assert.deepEqual(errors, [], 'renderer errors');
    return;
  }
  if (process.argv.includes('--navigation-only')) {
    await require('./app-navigation-checks.cjs')(reviewContext);
    if (process.argv.includes('--newtab')) await runNewTab();
    assert.deepEqual(reports.filter(report => !report.ok), [], 'sidebar navigation failures');
    assert.deepEqual(errors, [], 'renderer errors');
    return;
  }
  if (process.argv.includes('--sidebar-resize-only')) {
    await require('./app-sidebar-resize-checks.cjs')(reviewContext);
    assert.deepEqual(reports.filter(report => !report.ok), [], 'sidebar resize failures');
    assert.deepEqual(errors, [], 'renderer errors');
    return;
  }
  if (process.argv.includes('--sidebar-apps-only')) {
    await require('./app-sidebar-apps-checks.cjs')(reviewContext);
    assert.deepEqual(reports.filter(report => !report.ok), [], 'sidebar application failures');
    assert.deepEqual(errors, [], 'renderer errors');
    return;
  }
  if (process.argv.includes('--sidebar-recovery-only')) {
    await require('./app-sidebar-recovery-checks.cjs')(reviewContext);
    assert.deepEqual(reports.filter(report => !report.ok), [], 'sidebar recovery failures');
    assert.deepEqual(errors, [], 'renderer errors');
    return;
  }
  if (process.argv.includes('--guard-response-only')) {
    await require('./app-guard-response-checks.cjs')(reviewContext);
    assert.deepEqual(reports.filter(report => !report.ok), [], 'guard response failures');
    assert.deepEqual(errors, [], 'renderer errors');
    return;
  }
  if (process.argv.includes('--quality-dashboard-only')) {
    await require('./app-quality-dashboard-checks.cjs')(reviewContext);
    assert.deepEqual(reports.filter(report => !report.ok), [], 'quality dashboard failures');
    assert.deepEqual(errors, [], 'renderer errors');
    return;
  }
  if (process.argv.includes('--quality-revision-only')) {
    await require('./app-quality-revision-checks.cjs')(reviewContext);
    assert.deepEqual(reports.filter(report => !report.ok), [], 'quality revision failures');
    assert.deepEqual(errors, [], 'renderer errors');
    return;
  }
  if (process.argv.includes('--runtime-preview-only')) {
    await require('./app-runtime-preview-checks.cjs')(reviewContext);
    assert.deepEqual(reports.filter(report => !report.ok), [], 'runtime preview failures');
    assert.deepEqual(errors, [], 'renderer errors');
    return;
  }
  if (process.argv.includes('--browser-navigation-only')) {
    await require('./app-browser-navigation-checks.cjs')(reviewContext);
    assert.deepEqual(reports.filter(report => !report.ok), [], 'background browser navigation failures');
    assert.deepEqual(errors, [], 'renderer errors');
    return;
  }
  if (process.argv.includes('--trajectory-only')) {
    await require('./app-trajectory-checks.cjs')(reviewContext);
    assert.deepEqual(reports.filter(report => !report.ok), [], 'model trajectory failures');
    assert.deepEqual(errors, [], 'renderer errors');
    return;
  }
  if (process.argv.includes('--editor-race-only')) {
    await require('./app-editor-race-checks.cjs')(reviewContext);
    assert.deepEqual(reports.filter(report => !report.ok), [], 'editor workspace race failures');
    assert.deepEqual(errors, [], 'renderer errors');
    return;
  }
  if (process.argv.includes('--send-recovery-only')) {
    await require('./app-send-recovery-checks.cjs')(reviewContext);
    assert.deepEqual(reports.filter(report => !report.ok), [], 'failed send recovery failures');
    assert.deepEqual(errors, [], 'renderer errors');
    return;
  }
  if (process.argv.includes('--attachment-recovery-only')) {
    await require('./app-attachment-recovery-checks.cjs')(reviewContext);
    assert.deepEqual(reports.filter(report => !report.ok), [], 'attachment recovery failures');
    assert.deepEqual(errors, [], 'renderer errors');
    return;
  }
  if (process.argv.includes('--drafts-only')) {
    await require('./app-draft-checks.cjs')(reviewContext);
    assert.deepEqual(reports.filter(report => !report.ok), [], 'composer draft failures');
    assert.deepEqual(errors, [], 'renderer errors');
    return;
  }
  if (process.argv.includes('--terminal-only')) {
    await require('./app-terminal-checks.cjs')(reviewContext);
    assert.deepEqual(reports.filter(report => !report.ok), [], 'terminal reference failures');
    assert.deepEqual(errors, [], 'renderer errors');
    return;
  }
  if (process.argv.includes('--writes-only') || process.argv.includes('--sync-only') || process.argv.includes('--background-only') || process.argv.includes('--cancel-only') || process.argv.includes('--tasks-only') || process.argv.includes('--copy-only') || process.argv.includes('--newtab-only') || process.argv.includes('--context-only') || process.argv.includes('--attach-only')) {
    if (process.argv.includes('--attach-only')) await runAttachments(); else if (process.argv.includes('--context-only')) await runContextPanel(); else if (process.argv.includes('--newtab-only')) await runNewTab(); else if (process.argv.includes('--copy-only')) await runCopy(); else if (process.argv.includes('--tasks-only')) await runTaskBoard(); else if (process.argv.includes('--cancel-only')) await runCancellation(); else if (process.argv.includes('--background-only')) await runBackground(); else if (process.argv.includes('--sync-only')) await runSync(); else await runWrites();
    assert.deepEqual(reports.filter(report => !report.ok), [], 'real App write failures');
    assert.deepEqual(errors, [], 'renderer errors');
    return;
  }
  await check('Full App reads a tracked diff through the production IPC', async () => {
    await openDiff('src/session.ts');
    assert.match(await text('.git-diff-scroll'), /tokenVersion = 1/);
    assert.match(await text('.git-diff-scroll'), /tokenVersion = 2/);
    assert.equal(await evaluate('document.querySelectorAll(".git-diff-row.add").length'), 2);
    assert.equal(await evaluate('document.querySelectorAll(".git-diff-row.del").length'), 1);
    await capture('tracked-diff-light');
  });
  await check('Full App switches index and working tree without mixing their added content', async () => {
    await openDiff('src/partial.ts', '已暂存');
    assert.match(await text('.git-diff-row.add'), /"staged"/);
    assert.doesNotMatch(await text('.git-diff-row.add'), /"working"/);
    await evaluate('document.querySelector(".git-diff-source button:first-child").click()');
    await settle();
    await waitFor('document.querySelector(".git-diff-row.add")?.textContent.includes("working")', 'working diff');
    assert.match(await text('.git-diff-row.del'), /"staged"/);
  });
  await check('Full App renders an untracked UTF8 file as two real added lines', async () => {
    await openDiff('src/new.ts', '未跟踪');
    assert.equal(await evaluate('document.querySelectorAll(".git-diff-row.add").length'), 2);
    assert.match(await text('.git-diff-scroll'), /新文件/);
    await evaluate('document.querySelector(".git-diff-source button:nth-child(2)").click()');
    await settle();
    await waitFor('document.querySelector(".git-diff-empty")?.textContent.includes("没有已暂存")', 'empty staged side of new file');
    assert.equal(await evaluate('document.querySelectorAll(".git-diff-row.add").length'), 0);
  });
  await check('Full App distinguishes binary and deleted file changes', async () => {
    await openDiff('src/image.bin');
    assert.match(await text('.git-diff-empty strong'), /二进制文件已更改/);
    assert.equal(await exists('.git-diff-stats'), false);
    await openDiff('src/removed.ts');
    assert.match(await text('.git-file-diff-toolbar'), /文件已删除/);
    assert.equal(await exists('.git-file-diff-actions .gtx-btn'), false);
    assert.equal(await evaluate('document.querySelectorAll(".git-diff-row.del").length'), 1);
  });
  await check('Diff line navigation opens the real Monaco editor at line three', async () => {
    await openDiff('src/session.ts');
    await click('.git-diff-line-link[data-line="3"]');
    await waitFor('!!document.querySelector(".monaco-editor .view-lines")', 'Monaco editor');
    await waitFor('document.querySelector(".monaco-editor .active-line-number")?.textContent.trim() === "3"', 'editor line three');
    assert.match(await text('.editor-tabs'), /session.ts/);
    assert.equal(await exists('.monaco-editor'), true, 'file source remains available without a permanent files entry');
    await capture('editor-line-three');
  });
  await check('HTML line navigation opens source code rather than a rendered preview', async () => {
    await openDiff('src/page.html');
    await click('.git-diff-line-link[data-line="2"]');
    await waitFor('document.querySelector(".editor-tab.active")?.textContent.includes("page.html")', 'HTML source editor');
    await waitFor('document.querySelector(".monaco-editor .active-line-number")?.textContent.trim() === "2"', 'HTML line two');
    assert.match(await text('.monaco-editor .view-lines'), /Updated/);
    await capture('html-source-line-two');
  });
  await check('External disk edits show the real editor conflict banner and keep-local action', async () => {
    await openDiff('src/session.ts');
    await click('.git-diff-line-link[data-line="3"]');
    await waitFor('!!document.querySelector(".editor-tabs") && !!document.querySelector(".monaco-editor .view-lines")', 'session editor for external edit');
    await new Promise((resolve) => setTimeout(resolve, 1500));
    const watchResult = await evaluate('window.zcodeDesktop.editor.watchFile("src/session.ts")');
    assert.equal(watchResult.ok, true, JSON.stringify(watchResult));
    await evaluate('window.__externalFileEvents = []; void window.zcodeDesktop.editor.onFileChanged(payload => window.__externalFileEvents.push(payload.path));');
    const sessionPath = path.join(fixture, 'src', 'session.ts');
    const localContent = fs.readFileSync(sessionPath, 'utf8');
    const editorPoint = await evaluate('(() => { const r = document.querySelector(".monaco-editor .view-lines").getBoundingClientRect(); return { x: r.left + 80, y: r.top + 20 }; })()');
    await clickPoint(editorPoint);
    await previewWindow.webContents.debugger.sendCommand('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Control', code: 'ControlLeft', windowsVirtualKeyCode: 17 });
    await previewWindow.webContents.debugger.sendCommand('Input.dispatchKeyEvent', { type: 'keyDown', key: 'a', code: 'KeyA', windowsVirtualKeyCode: 65, modifiers: 2 });
    await previewWindow.webContents.debugger.sendCommand('Input.dispatchKeyEvent', { type: 'keyUp', key: 'a', code: 'KeyA', windowsVirtualKeyCode: 65, modifiers: 2 });
    await previewWindow.webContents.debugger.sendCommand('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Control', code: 'ControlLeft', windowsVirtualKeyCode: 17 });
    await previewWindow.webContents.debugger.sendCommand('Input.insertText', { text: 'export const localDraft = true;\n' });
    await waitFor('!!document.querySelector(".editor-tab.dirty")', 'local editor draft');
    fs.writeFileSync(sessionPath, `${localContent}export const externallyChanged = true;\n`);
    await waitFor('window.zcodeDesktop.editor.stat("src/session.ts").then(stat => stat.size > ' + localContent.length + ')', 'external file stat update');
    await waitFor('window.__externalFileEvents.includes("src/session.ts")', 'external file IPC event');
    await waitFor('!!document.querySelector(".editor-external-banner")', 'external file banner');
    assert.match(await text('.editor-external-banner'), /磁盘内容已被外部修改/);
    assert.equal(await evaluate('document.querySelectorAll(".editor-external-banner button").length'), 2);
    fs.writeFileSync(sessionPath, localContent);
    await click('.editor-external-banner button.secondary');
    await waitFor('!document.querySelector(".editor-external-banner")', 'keep local editor content');
  });
  await check('Inspector uses the same real diff reader with consistent unique file counts', async () => {
    await click('.rail button[aria-label="对话"]');
    await waitFor(`document.querySelector('.git-capsule-muted')?.textContent.trim() === '工作区 ${expectedFiles}'`, 'unique repository file count');
    await click('.git-capsule-seg:first-child');
    await waitFor(`!!document.querySelector('.inspector .insp-row[title="src/new.ts"]')`, 'untracked inspector file row');
    await click('.inspector .insp-row[title="src/new.ts"]');
    await waitFor('document.querySelector(".inspector .git-file-diff")?.getAttribute("aria-busy") === "false"', 'compact real file diff');
    assert.equal(await evaluate('document.querySelectorAll(".inspector .git-diff-row.add").length'), 2);
    assert.equal((await text('.inspector-summary .insp-muted')).trim(), `工作区 ${expectedFiles}`);
    await capture('inspector-new-file');
    await click('.inspector-back');
    await waitFor(`!!document.querySelector('.inspector .insp-row[title="src/partial.ts"]')`, 'partially staged inspector row');
    await click('.inspector .insp-row[title="src/partial.ts"]');
    await waitFor('document.querySelector(".inspector .git-diff-row.add")?.textContent.includes("staged")', 'compact index side');
    await click('.inspector .git-diff-source button:first-child');
    await waitFor('document.querySelector(".inspector .git-diff-row.add")?.textContent.includes("working")', 'compact working side');
    await capture('inspector-partial-file');
    await click('.inspector-close');
  });
  await check('Bundled TypeScript worker starts and responds under the production CSP', async () => {
    await waitFor('window.appWorkerReview.some(worker => worker.name === "typescript" && worker.received > 0)', 'real TypeScript worker response');
    const workers = await evaluate('window.appWorkerReview');
    fs.writeFileSync(path.join(output, 'workers.json'), JSON.stringify(workers, null, 2));
    assert.ok(workers.some(worker => worker.name === 'typescript' && worker.received > 0));
    assert.ok(workers.every(worker => !worker.url.startsWith('data:') && worker.errors.length === 0));
  });
  await check('Persisted dark theme applies after a full App reload', async () => {
    await evaluate('window.zcodeDesktop.settings.set({ preferences: { theme: "dark", "gen.turnNotify": "never", "gen.permissionNotify": false } })');
    previewWindow.webContents.reload();
    await waitFor('!!document.querySelector(".rail") && document.documentElement.dataset.theme === "dark"', 'persisted dark App');
    await openDiff('src/session.ts');
    assert.match(await text('.git-diff-scroll'), /tokenVersion = 2/);
    await capture('tracked-diff-dark');
    previewWindow.setContentSize(1100, 720);
    await settle();
    assert.equal(await evaluate('document.documentElement.scrollWidth > innerWidth'), false);
    await capture('tracked-diff-narrow');
  });
  await check('Diff navigation resolves repository paths inside a subdirectory workspace', async () => {
    const nestedRoot = path.join(fixture, 'src');
    await evaluate(`window.zcodeDesktop.settings.set(${JSON.stringify({ recentWorkspaces: [nestedRoot] })})`);
    previewWindow.webContents.reload();
    await waitFor('document.querySelector(".rail-workspace")?.textContent.trim() === "src"', 'subdirectory workspace');
    await openDiff('src/session.ts');
    await click('.git-diff-line-link[data-line="3"]');
    await waitFor('!!document.querySelector(".editor-tabs") || document.body.textContent.includes("无法打开文件")', 'subdirectory file navigation');
    assert.equal(await exists('.editor-tabs'), true, 'repository-relative path must resolve within the opened subdirectory');
    await waitFor('document.querySelector(".monaco-editor .active-line-number")?.textContent.trim() === "3"', 'subdirectory editor line three');
    assert.match(await text('.editor-tabs'), /session.ts/);
    await capture('subdirectory-editor-line-three');
  });
  await check('Browsing full App diffs never changes file contents or the Git index', async () => {
    const after = { status: runGit('status', '--porcelain=v1'), diff: runGit('diff', '--binary'), cached: runGit('diff', '--cached', '--binary') };
    assert.deepEqual(after, repositoryBefore);
  });
  if (process.argv.includes('--writes')) await runWrites();
  if (process.argv.includes('--sync')) await runSync();
  if (process.argv.includes('--background')) await runBackground();
  if (process.argv.includes('--cancel')) await runCancellation();
  if (process.argv.includes('--tasks')) await runTaskBoard();
  if (process.argv.includes('--copy')) await runCopy();
  if (process.argv.includes('--newtab')) await runNewTab();
  if (process.argv.includes('--context')) await runContextPanel();
  fs.writeFileSync(path.join(output, 'dom-summary.json'), JSON.stringify(await evaluate('({ title: document.title, sidebar: [...document.querySelectorAll(".rail button[aria-label]")].map(button => button.getAttribute("aria-label")), content: document.querySelector(".main")?.textContent?.slice(0, 3000) })'), null, 2));
  assert.deepEqual(reports.filter(report => !report.ok), [], 'real App workflow failures');
  assert.deepEqual(errors, [], 'renderer errors');
}).catch((error) => { console.error(error.stack || error); process.exitCode = 1; }).finally(async () => {
  if (previewWindow && !previewWindow.isDestroyed()) {
    try { await evaluate('window.zcodeDesktop?.composerDraft?.flush()'); }
    catch (error) { console.error(error.stack || error); process.exitCode = 1; }
  }
  fs.writeFileSync(path.join(output, 'results.json'), JSON.stringify({ invocation: process.argv.slice(2), mode: process.argv.includes('--workspace-tools-only') ? 'workspace-tools-only' : process.argv.includes('--toast-session-only') ? 'toast-session-only' : process.argv.includes('--navigation-only') ? 'navigation-only' : process.argv.includes('--trajectory-only') ? 'trajectory-only' : process.argv.includes('--attach-only') ? 'attach-only' : process.argv.includes('--context-only') ? 'context-only' : process.argv.includes('--newtab-only') ? 'newtab-only' : process.argv.includes('--copy-only') ? 'copy-only' : process.argv.includes('--tasks-only') ? 'tasks-only' : process.argv.includes('--cancel-only') ? 'cancel-only' : process.argv.includes('--background-only') ? 'background-only' : process.argv.includes('--background') ? 'full-workflows' : process.argv.includes('--sync-only') ? 'sync-only' : process.argv.includes('--writes-only') ? 'writes-only' : process.argv.includes('--sync') ? process.argv.includes('--writes') ? 'all-git' : 'read-and-sync' : process.argv.includes('--writes') ? 'read-and-writes' : 'read-only', reports, errors, fixture, profile }, null, 2));
  if (errors.length) console.error(errors.map(message => message.slice(0, 360)).join('\n'));
  if (previewWindow && !previewWindow.isDestroyed()) previewWindow.destroy();
  app.exit(process.exitCode || 0);
});
