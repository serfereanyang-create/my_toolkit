'use strict';

const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { spawn } = require('node:child_process');
const { createJsonStore } = require('./json-store.cjs');

const EMPTY = () => ({ connections: [], environments: [] });

function createSettingsIntegrationsStore({ userDataDir, getWorkspaceRoot }) {
  const store = createJsonStore({
    file: () => path.join(userDataDir, 'settings-integrations.json'),
    empty: EMPTY,
    normalize: normalizeData,
  });

  async function listConnections() {
    const saved = await store.inspect((data) => data.connections.map((item) => ({ ...item, source: 'saved', editable: true })));
    const discovered = await discoverSshConfig();
    const seen = new Set(saved.map((item) => connectionKey(item)));
    return [...saved, ...discovered.filter((item) => !seen.has(connectionKey(item)))];
  }

  async function addConnection(input) {
    const connection = normalizeConnectionInput(input);
    connection.id = `ssh-${randomUUID()}`;
    connection.createdAt = new Date().toISOString();
    await store.mutate((data) => {
      data.connections = data.connections.filter((item) => connectionKey(item) !== connectionKey(connection));
      data.connections.unshift(connection);
      return connection;
    });
    return { ...connection, source: 'saved', editable: true };
  }

  async function removeConnection(id) {
    let removed = false;
    await store.mutate((data) => {
      const before = data.connections.length;
      data.connections = data.connections.filter((item) => item.id !== id);
      removed = data.connections.length !== before;
      return null;
    });
    if (!removed) throw new Error('连接不存在或来自 SSH 配置文件');
    return { ok: true, id };
  }

  async function testConnection(id) {
    const connections = await listConnections();
    const connection = connections.find((item) => item.id === id);
    if (!connection) return { ok: false, message: '连接不存在' };
    const startedAt = Date.now();
    const args = ['-o', 'BatchMode=yes', '-o', 'ConnectTimeout=5', '-p', String(connection.port)];
    if (connection.identityFile) args.push('-i', connection.identityFile);
    args.push(connection.user ? `${connection.user}@${connection.host}` : connection.host, 'exit');
    try {
      const result = await runSsh(args, 8_000);
      const elapsedMs = Date.now() - startedAt;
      if (result.code === 0) return { ok: true, message: `连接成功 · ${elapsedMs} ms`, elapsedMs };
      const detail = (result.stderr || result.stdout || `退出码 ${result.code}`).trim().replace(/\s+/g, ' ').slice(0, 240);
      return { ok: false, message: detail || `连接失败（退出码 ${result.code}）`, elapsedMs };
    } catch (error) {
      return { ok: false, message: error instanceof Error ? error.message : String(error ?? '连接测试失败') };
    }
  }

  async function listEnvironments() {
    const currentPath = normalizePath(getWorkspaceRoot?.() || '');
    return await store.inspect(async (data) => ({
      currentPath,
      entries: await Promise.all(data.environments.map(async (item) => {
        try {
          return { ...await inspectEnvironment(item.path), id: item.id, addedAt: item.addedAt, lastOpenedAt: item.lastOpenedAt || null };
        } catch (error) {
          return { ...item, exists: false, error: error instanceof Error ? error.message : '项目目录不可用' };
        }
      })),
    }));
  }

  async function addEnvironment(rawPath) {
    const inspected = await inspectEnvironment(rawPath);
    let result;
    await store.mutate((data) => {
      const existing = data.environments.find((item) => normalizePath(item.path) === inspected.path);
      if (existing) {
        result = { ...inspected, id: existing.id, addedAt: existing.addedAt, lastOpenedAt: existing.lastOpenedAt || null };
        return null;
      }
      result = { ...inspected, id: `env-${randomUUID()}`, addedAt: new Date().toISOString(), lastOpenedAt: null };
      data.environments.unshift(result);
      return null;
    });
    return result;
  }

  async function refreshEnvironment(id) {
    let result;
    await store.mutate(async (data) => {
      const item = data.environments.find((entry) => entry.id === id);
      if (!item) throw new Error('项目不存在');
      const inspected = await inspectEnvironment(item.path);
      result = { ...inspected, id, addedAt: item.addedAt, lastOpenedAt: item.lastOpenedAt || null };
      Object.assign(item, result);
      return null;
    });
    return result;
  }

  async function markEnvironmentOpened(id) {
    await store.mutate((data) => {
      const item = data.environments.find((entry) => entry.id === id);
      if (item) item.lastOpenedAt = new Date().toISOString();
      return null;
    });
    return { ok: true };
  }

  async function removeEnvironment(id) {
    let removed = false;
    await store.mutate((data) => {
      const before = data.environments.length;
      data.environments = data.environments.filter((item) => item.id !== id);
      removed = data.environments.length !== before;
      return null;
    });
    if (!removed) throw new Error('项目不存在');
    return { ok: true, id };
  }

  return { listConnections, addConnection, removeConnection, testConnection, listEnvironments, addEnvironment, refreshEnvironment, markEnvironmentOpened, removeEnvironment };
}

function normalizeData(value) {
  const input = value && typeof value === 'object' && !Array.isArray(value) ? value : {};
  return {
    connections: Array.isArray(input.connections) ? input.connections.map(normalizeStoredConnection).filter(Boolean) : [],
    environments: Array.isArray(input.environments) ? input.environments.map(normalizeStoredEnvironment).filter(Boolean) : [],
  };
}

function normalizeStoredConnection(value) {
  try {
    return { ...normalizeConnectionInput(value), id: String(value.id), createdAt: typeof value.createdAt === 'string' ? value.createdAt : new Date(0).toISOString() };
  } catch {
    return null;
  }
}

function normalizeStoredEnvironment(value) {
  if (!value || typeof value !== 'object' || typeof value.id !== 'string' || typeof value.path !== 'string') return null;
  return {
    id: value.id,
    path: normalizePath(value.path),
    name: typeof value.name === 'string' ? value.name : path.basename(value.path),
    kind: typeof value.kind === 'string' ? value.kind : 'folder',
    packageManager: typeof value.packageManager === 'string' ? value.packageManager : null,
    scripts: Array.isArray(value.scripts) ? value.scripts.filter((item) => typeof item === 'string').slice(0, 24) : [],
    addedAt: typeof value.addedAt === 'string' ? value.addedAt : new Date(0).toISOString(),
    lastOpenedAt: typeof value.lastOpenedAt === 'string' ? value.lastOpenedAt : null,
  };
}

function normalizeConnectionInput(value) {
  const input = value && typeof value === 'object' ? value : {};
  const label = cleanField(input.label, '连接', 120);
  const host = cleanHost(input.host);
  const user = cleanUser(input.user);
  const port = Number(input.port || 22);
  if (!host) throw new Error('主机地址不能为空');
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('端口必须是 1 到 65535');
  const identityFile = typeof input.identityFile === 'string' ? input.identityFile.trim().slice(0, 400) : '';
  return { label, host, user, port, identityFile };
}

function cleanField(value, fallback, max) {
  const text = typeof value === 'string' ? value.trim() : '';
  return (text || fallback).slice(0, max);
}

function cleanHost(value) {
  const text = typeof value === 'string' ? value.trim() : '';
  return /^[^\s\\/]+$/.test(text) ? text.slice(0, 255) : '';
}

function cleanUser(value) {
  const text = typeof value === 'string' ? value.trim() : '';
  return /^[^\s@\\/]+$/.test(text) ? text.slice(0, 120) : '';
}

function connectionKey(item) {
  return `${item.user || ''}@${item.host}:${item.port}`.toLowerCase();
}

async function discoverSshConfig() {
  const file = path.join(os.homedir(), '.ssh', 'config');
  let raw;
  try { raw = await fs.readFile(file, 'utf8'); } catch { return []; }
  const found = [];
  let current = null;
  const flush = () => {
    if (!current || !current.host || current.host.includes('*') || current.host.includes('?')) return;
    found.push({
      id: `ssh-config:${current.host}`,
      label: current.host,
      host: current.hostName || current.host,
      user: current.user || '',
      port: current.port || 22,
      identityFile: current.identityFile || '',
      source: 'ssh-config',
      editable: false,
    });
  };
  for (const line of raw.split(/\r?\n/)) {
    const match = /^\s*(Host|HostName|User|Port|IdentityFile)\s+(.+?)\s*$/i.exec(line);
    if (!match) continue;
    const key = match[1].toLowerCase();
    const value = match[2].trim();
    if (key === 'host') { flush(); current = { host: value.split(/\s+/)[0] }; }
    else if (current) current[key === 'hostname' ? 'hostName' : key === 'identityfile' ? 'identityFile' : key.toLowerCase()] = key === 'port' ? Number(value) || 22 : value;
  }
  flush();
  return found;
}

async function inspectEnvironment(rawPath) {
  if (typeof rawPath !== 'string' || !rawPath.trim()) throw new Error('项目目录不能为空');
  const resolved = await fs.realpath(path.resolve(rawPath));
  const stat = await fs.stat(resolved);
  if (!stat.isDirectory()) throw new Error('项目路径不是目录');
  const names = new Set(await fs.readdir(resolved));
  let packageJson = null;
  try { packageJson = JSON.parse(await fs.readFile(path.join(resolved, 'package.json'), 'utf8')); } catch { /* no package.json */ }
  const scripts = packageJson?.scripts && typeof packageJson.scripts === 'object' ? Object.keys(packageJson.scripts).slice(0, 24) : [];
  const packageManager = names.has('pnpm-lock.yaml') ? 'pnpm' : names.has('yarn.lock') ? 'yarn' : names.has('bun.lockb') || names.has('bun.lock') ? 'bun' : names.has('package-lock.json') ? 'npm' : packageJson ? 'npm' : null;
  const kind = packageJson ? 'node' : names.has('pyproject.toml') || names.has('requirements.txt') ? 'python' : names.has('go.mod') ? 'go' : names.has('Cargo.toml') ? 'rust' : 'folder';
  return { path: normalizePath(resolved), name: typeof packageJson?.name === 'string' && packageJson.name.trim() ? packageJson.name.trim() : path.basename(resolved), kind, packageManager, scripts, exists: true, error: null };
}

function normalizePath(value) {
  return typeof value === 'string' && value ? path.normalize(value) : '';
}

function runSsh(args, timeoutMs) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.platform === 'win32' ? 'ssh.exe' : 'ssh', args, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    let finished = false;
    const timer = setTimeout(() => {
      if (finished) return;
      finished = true;
      child.kill();
      reject(new Error('连接测试超时'));
    }, timeoutMs);
    child.stdout.on('data', (chunk) => { stdout += String(chunk); });
    child.stderr.on('data', (chunk) => { stderr += String(chunk); });
    child.once('error', (error) => { if (!finished) { finished = true; clearTimeout(timer); reject(error); } });
    child.once('close', (code) => { if (!finished) { finished = true; clearTimeout(timer); resolve({ code: code ?? 1, stdout, stderr }); } });
  });
}

module.exports = { createSettingsIntegrationsStore, inspectEnvironment, normalizeConnectionInput };
