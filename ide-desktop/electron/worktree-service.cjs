'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const { createHash, randomUUID } = require('node:crypto');
const { atomicWriteJson } = require('./atomic-file.cjs');
const { getWorktrees } = require('./git.cjs');

const execAsync = promisify(execFile);
const key = value => process.platform === 'win32' ? path.resolve(value).toLowerCase() : path.resolve(value);
const inside = (parent, child) => {
  const relative = path.relative(key(parent), key(child));
  return relative === '' || (!relative.startsWith(`..${path.sep}`) && relative !== '..' && !path.isAbsolute(relative));
};

async function canonicalLocation(value) {
  try { return await fs.realpath(value); }
  catch (error) {
    if (error.code !== 'ENOENT') throw error;
    const parent = path.dirname(value);
    if (parent === value) throw error;
    return path.join(await canonicalLocation(parent), path.basename(value));
  }
}

async function gitCommand(cwd, args) {
  const env = { ...process.env, GIT_TERMINAL_PROMPT: '0' };
  for (const variable of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_COMMON_DIR', 'GIT_INDEX_FILE', 'GIT_OBJECT_DIRECTORY', 'GIT_ALTERNATE_OBJECT_DIRECTORIES']) delete env[variable];
  try {
    const { stdout } = await execAsync('git', ['--no-pager', '-c', 'core.quotepath=false', ...args], {
      cwd, env, windowsHide: true, timeout: 60000, maxBuffer: 8 * 1024 * 1024,
    });
    return stdout;
  } catch (error) {
    throw new Error(String(error.stderr || error.message || 'Git 操作失败').trim());
  }
}

function createWorktreeService({ userDataDir, getRoot, getSettings, openPath }) {
  const registryFile = path.join(userDataDir, 'managed-worktrees.json');
  let queue = Promise.resolve();
  const enqueue = operation => {
    const result = queue.then(operation);
    queue = result.then(() => undefined, () => undefined);
    return result;
  };

  async function readRegistry() {
    try {
      const data = JSON.parse(await fs.readFile(registryFile, 'utf8'));
      if (data.version !== 1 || !Array.isArray(data.entries)) throw new Error('托管工作树记录格式无效');
      for (const entry of data.entries) {
        if (!/^[0-9a-f-]{36}$/.test(entry.id) || !path.isAbsolute(entry.path) || !path.isAbsolute(entry.parent) || !path.isAbsolute(entry.repository) || path.dirname(entry.path) !== entry.parent || !['creating', 'active', 'archiving', 'archived', 'restoring'].includes(entry.state)) throw new Error('托管工作树记录无效，请保留记录文件后检查');
      }
      return data;
    } catch (error) {
      if (error.code === 'ENOENT') return { version: 1, entries: [] };
      throw error;
    }
  }

  async function context(requested) {
    if (!requested) throw new Error('请先打开 Git 工作区');
    if (key(requested) !== key(getRoot())) throw new Error('工作区已切换，请刷新后重试');
    const listing = await getWorktrees(requested);
    if (!listing.ok) return { failure: listing };
    if (listing.worktrees.some(entry => entry.bare)) throw new Error('裸仓库不能作为工作区');
    const currentPath = (await gitCommand(requested, ['rev-parse', '--show-toplevel'])).trim();
    const common = (await gitCommand(requested, ['rev-parse', '--path-format=absolute', '--git-common-dir'])).trim();
    const commonPath = await fs.realpath(common);
    const repository = path.basename(commonPath).toLowerCase() === '.git' ? path.dirname(commonPath) : commonPath;
    const settings = await getSettings();
    const preferences = settings.preferences ?? {};
    const configuredRoot = preferences.worktreeRoot;
    if (configuredRoot !== undefined && (typeof configuredRoot !== 'string' || /[\0\r\n]/.test(configuredRoot))) throw new Error('工作树根目录无效');
    const rootDirectory = configuredRoot?.trim() || path.join(userDataDir, 'worktrees');
    if (!path.isAbsolute(rootDirectory)) throw new Error('工作树根目录需要填写绝对路径');
    return { requested, repository, currentPath, rootDirectory, preferences, worktrees: listing.worktrees };
  }

  function assertCurrent(scope) {
    if (key(scope.requested) !== key(getRoot())) throw new Error('工作区已切换，请刷新后重试');
  }

  const refName = entry => `refs/yoycode/worktrees/${entry.id}`;
  const matchTree = (scope, entry) => scope.worktrees.find(tree => key(tree.path) === key(entry.path));

  async function ensureOwned(scope, entry, tree) {
    if (entry.repository !== scope.repository || !tree || tree.bare) throw new Error('工作树不属于当前仓库或已经移除');
    const stat = await fs.lstat(entry.path);
    if (!stat.isDirectory() || stat.isSymbolicLink() || key(await fs.realpath(entry.path)) !== key(entry.path)) throw new Error('工作树路径已被替换，拒绝操作');
    if (key(await canonicalLocation(entry.parent)) !== key(entry.parent)) throw new Error('工作树父目录已被替换，拒绝操作');
    const gitDir = (await gitCommand(entry.path, ['rev-parse', '--absolute-git-dir'])).trim();
    if (entry.gitDir && key(gitDir) !== key(entry.gitDir)) throw new Error('工作树身份已变化，请检查后重试');
  }

  function displayEntry(entry, tree) {
    return {
      id: entry.id, name: entry.name, path: entry.path, head: tree?.head ?? entry.head,
      branch: tree?.branch ?? null, detached: tree?.detached ?? true, locked: tree?.locked ?? false,
      prunable: tree?.prunable ?? false, current: tree?.current ?? false, managed: true,
      status: tree ? 'active' : 'archived', createdAt: entry.createdAt, archivedAt: entry.archivedAt,
    };
  }

  async function listAt(scope, registry) {
    if (scope.failure) return { ...scope.failure, worktrees: [] };
    const entries = registry.entries.filter(entry => entry.repository === scope.repository);
    const worktrees = scope.worktrees.map(tree => {
      const entry = entries.find(item => key(item.path) === key(tree.path));
      if (entry) return displayEntry(entry, tree);
      return { ...tree, id: `external-${createHash('sha256').update(key(tree.path)).digest('hex').slice(0, 20)}`, name: tree.branch || path.basename(tree.path), managed: false, status: 'active' };
    });
    for (const entry of entries) {
      if (matchTree(scope, entry) || entry.state === 'creating') continue;
      worktrees.push(displayEntry(entry));
    }
    return { ok: true, repositoryRoot: scope.repository, currentPath: scope.currentPath, rootDirectory: scope.rootDirectory, worktrees };
  }

  async function assertArchivable(scope, entry) {
    assertCurrent(scope);
    const tree = matchTree(scope, entry);
    await ensureOwned(scope, entry, tree);
    if (tree.current || inside(entry.path, getRoot())) throw new Error('当前工作区不能归档，请先打开其他工作区');
    if (tree.locked || tree.prunable) throw new Error('已锁定或不可用的工作树不能归档');
    const status = await gitCommand(entry.path, ['status', '--porcelain=v1', '-z', '--untracked-files=all']);
    if (status) throw new Error('工作树有未提交修改或未跟踪文件，请先保留这些内容');
    const ignored = await gitCommand(entry.path, ['ls-files', '--others', '--ignored', '--exclude-standard', '-z']);
    if (ignored) throw new Error('工作树包含被忽略的文件，为避免丢失已跳过归档');
    const submodules = await gitCommand(entry.path, ['ls-files', '--stage', '-z']);
    if (submodules.split('\0').some(line => line.startsWith('160000 '))) throw new Error('包含子模块的工作树暂不归档');
    return tree;
  }

  async function archiveEntry(scope, registry, entry) {
    const tree = await assertArchivable(scope, entry);
    const head = (await gitCommand(entry.path, ['rev-parse', '--verify', 'HEAD^{commit}'])).trim();
    await gitCommand(scope.requested, ['update-ref', refName(entry), head]);
    entry.head = head;
    entry.state = 'archiving';
    entry.archivedAt = Date.now();
    await atomicWriteJson(registryFile, registry);
    await assertArchivable(scope, entry);
    assertCurrent(scope);
    await gitCommand(scope.requested, ['worktree', 'remove', '--', tree.path]);
    entry.state = 'archived';
    await atomicWriteJson(registryFile, registry);
    scope.worktrees = scope.worktrees.filter(item => key(item.path) !== key(entry.path));
    return displayEntry(entry);
  }

  async function applyRetention(scope, registry, keepId) {
    const report = { archived: [], skipped: [] };
    if (scope.preferences.worktreeAutoDelete === false) return report;
    const rawLimit = scope.preferences.worktreeKeepLimit;
    const limit = typeof rawLimit === 'number' && Number.isFinite(rawLimit) ? Math.max(1, Math.min(100, Math.trunc(rawLimit))) : 15;
    const active = registry.entries.filter(entry => entry.repository === scope.repository && matchTree(scope, entry));
    let excess = active.length - limit;
    for (const entry of active.sort((left, right) => left.createdAt - right.createdAt)) {
      if (excess <= 0) break;
      if (entry.id === keepId) continue;
      try { await archiveEntry(scope, registry, entry); report.archived.push(entry.id); excess -= 1; }
      catch (error) { report.skipped.push({ id: entry.id, reason: error.message }); }
    }
    return report;
  }

  async function targetParent(scope) {
    const location = await canonicalLocation(scope.rootDirectory);
    for (const protectedRoot of [path.join(os.homedir(), '.codex'), path.join(os.homedir(), '.config', 'opencode'), path.join(os.homedir(), '.local', 'share', 'opencode')]) {
      try {
        if (inside(await fs.realpath(protectedRoot), location)) throw new Error('不能把工作树存放在客户端私有配置目录');
      } catch (error) {
        if (error.code !== 'ENOENT') throw error;
      }
    }
    if (scope.worktrees.some(tree => inside(tree.path, location)) || inside(scope.repository, location)) throw new Error('请选择仓库外的工作树根目录');
    const repositoryKey = createHash('sha256').update(key(scope.repository)).digest('hex').slice(0, 16);
    const parent = path.join(location, repositoryKey);
    await fs.mkdir(parent, { recursive: true });
    if (key(await fs.realpath(parent)) !== key(parent)) throw new Error('工作树根目录发生变化，请重新选择');
    return parent;
  }

  function call(operation, fallback = {}) {
    const requested = getRoot();
    return enqueue(async () => {
      try {
        const scope = await context(requested);
        if (scope.failure) return { ...scope.failure, ...fallback };
        const registry = await readRegistry();
        assertCurrent(scope);
        return await operation(scope, registry);
      } catch (error) { return { ok: false, ...fallback, error: error.message || String(error) }; }
    });
  }

  return {
    list: () => call(listAt, { worktrees: [] }),
    create: input => call(async (scope, registry) => {
      const name = typeof input?.name === 'string' ? input.name.trim() : '';
      if (!name || name.length > 80 || /[\0\r\n]/.test(name)) throw new Error('请输入 1–80 字的工作树名称');
      const head = (await gitCommand(scope.requested, ['rev-parse', '--verify', 'HEAD^{commit}'])).trim();
      const parent = await targetParent(scope);
      const id = randomUUID();
      const slug = name.replace(/[^\p{L}\p{N}_-]/gu, '-').slice(0, 32).replace(/^-+|-+$/g, '') || 'worktree';
      const entry = { id, name, repository: scope.repository, parent, path: path.join(parent, `${slug}-${id.slice(0, 8)}`), head, createdAt: Date.now(), state: 'creating' };
      registry.entries.push(entry);
      await atomicWriteJson(registryFile, registry);
      assertCurrent(scope);
      await gitCommand(scope.requested, ['worktree', 'add', '--detach', '--', entry.path, head]);
      entry.gitDir = (await gitCommand(entry.path, ['rev-parse', '--absolute-git-dir'])).trim();
      entry.state = 'active';
      await atomicWriteJson(registryFile, registry);
      scope.worktrees = (await getWorktrees(scope.requested)).worktrees;
      const cleanup = await applyRetention(scope, registry, entry.id);
      return { ok: true, entry: displayEntry(entry, matchTree(scope, entry)), cleanup };
    }),
    archive: id => call(async (scope, registry) => {
      const entry = registry.entries.find(item => item.id === id && item.repository === scope.repository);
      if (!entry) throw new Error('只能归档当前仓库中由 YOYcode 创建的工作树');
      return { ok: true, entry: await archiveEntry(scope, registry, entry) };
    }),
    restore: id => call(async (scope, registry) => {
      const entry = registry.entries.find(item => item.id === id && item.repository === scope.repository);
      if (!entry || matchTree(scope, entry)) throw new Error('请选择当前仓库中已归档的工作树');
      if (key(await canonicalLocation(entry.parent)) !== key(entry.parent)) throw new Error('原工作树目录已被替换');
      try { await fs.lstat(entry.path); throw new Error('原路径已被占用，恢复不会覆盖现有文件'); }
      catch (error) { if (error.code !== 'ENOENT') throw error; }
      const head = (await gitCommand(scope.requested, ['rev-parse', '--verify', `${refName(entry)}^{commit}`])).trim();
      if (head !== entry.head) throw new Error('工作树快照已变化，拒绝恢复');
      await fs.mkdir(entry.parent, { recursive: true });
      entry.state = 'restoring';
      await atomicWriteJson(registryFile, registry);
      assertCurrent(scope);
      await gitCommand(scope.requested, ['worktree', 'add', '--detach', '--', entry.path, head]);
      entry.gitDir = (await gitCommand(entry.path, ['rev-parse', '--absolute-git-dir'])).trim();
      entry.state = 'active';
      await atomicWriteJson(registryFile, registry);
      scope.worktrees = (await getWorktrees(scope.requested)).worktrees;
      return { ok: true, entry: displayEntry(entry, matchTree(scope, entry)) };
    }),
    reveal: id => call(async (scope, registry) => {
      const listed = await listAt(scope, registry);
      const entry = listed.worktrees.find(item => item.id === id && item.status === 'active');
      if (!entry || entry.prunable) throw new Error('工作树不可用');
      const stat = await fs.stat(entry.path);
      if (!stat.isDirectory()) throw new Error('工作树路径不是目录');
      const error = await openPath(entry.path);
      if (error) throw new Error(error);
      return { ok: true };
    }),
    withWorkspaceChange: enqueue,
  };
}

module.exports = { createWorktreeService };
