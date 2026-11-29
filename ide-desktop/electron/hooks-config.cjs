'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');
const { randomUUID } = require('node:crypto');

const HOOK_CONFIG_PATH = '.aicode/hooks.json';
const PHASES = ['beforeTool', 'afterTool', 'onError'];
const DEFAULT_TIMEOUT_MS = 5000;
const MAX_TIMEOUT_MS = 120000;

function createHooksStore({ getWorkspaceRoot, invalidateAgent }) {
  async function get() {
    const file = configFile(getWorkspaceRoot());
    try {
      return normalize(JSON.parse(await fs.readFile(file, 'utf8')));
    } catch (error) {
      if (error?.code === 'ENOENT') return defaultConfig();
      throw new Error(`钩子配置无法读取：${error instanceof Error ? error.message : String(error)}`);
    }
  }

  async function set(input) {
    const checked = validate(input);
    if (!checked.ok) throw new Error(checked.errors.join('；'));
    const next = normalize(input);
    const file = configFile(getWorkspaceRoot());
    await fs.mkdir(path.dirname(file), { recursive: true });
    const temporary = `${file}.${randomUUID()}.tmp`;
    await fs.writeFile(temporary, `${JSON.stringify(next, null, 2)}\n`, 'utf8');
    try {
      await fs.rename(temporary, file);
    } catch (error) {
      await fs.rm(temporary, { force: true }).catch(() => undefined);
      throw error;
    }
    await invalidateAgent?.();
    return next;
  }

  function validate(input) {
    const errors = [];
    if (!input || typeof input !== 'object' || Array.isArray(input)) errors.push('配置必须是对象');
    const value = normalize(input);
    for (const phase of PHASES) {
      const item = input && typeof input === 'object' && !Array.isArray(input) ? input[phase] : undefined;
      if (item === undefined || item === null) continue;
      if (typeof item !== 'object' || Array.isArray(item)) errors.push(`${phase} 必须是对象`);
      else if (typeof item.command !== 'string' || item.command.trim() === '') errors.push(`${phase} 需要填写命令`);
      else if (item.command.includes('\0')) errors.push(`${phase} 命令不能包含空字节`);
    }
    return { ok: errors.length === 0, errors, config: value };
  }

  return { get, set, validate };
}

function configFile(root) {
  if (typeof root !== 'string' || !root.trim()) throw new Error('请先打开工作区');
  return path.join(path.resolve(root), HOOK_CONFIG_PATH);
}

function defaultConfig() {
  return { version: 1, enabled: false };
}

function normalize(value) {
  const input = value && typeof value === 'object' && !Array.isArray(value) ? value : {};
  const result = { version: 1, enabled: input.enabled === true };
  for (const phase of PHASES) {
    const entry = normalizeEntry(input[phase]);
    if (entry) result[phase] = entry;
  }
  return result;
}

function normalizeEntry(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const command = typeof value.command === 'string' ? value.command.trim().slice(0, 32768) : '';
  if (!command) return undefined;
  const rawTimeout = Number(value.timeoutMs);
  const timeoutMs = Number.isFinite(rawTimeout)
    ? Math.max(100, Math.min(Math.floor(rawTimeout), MAX_TIMEOUT_MS))
    : DEFAULT_TIMEOUT_MS;
  return { enabled: value.enabled !== false, command, timeoutMs };
}

module.exports = { createHooksStore, defaultConfig, normalize, HOOK_CONFIG_PATH, PHASES };
