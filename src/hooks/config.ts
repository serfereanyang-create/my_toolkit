import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { runSandboxedCommand, type SandboxOptions, type SandboxResult } from '../safety/sandbox.js';
import { makeScriptableHooks, type HookEvent, type HookRegistry } from './hooks.js';

export const HOOK_PHASES = ['beforeTool', 'afterTool', 'onError'] as const;
export type HookPhase = typeof HOOK_PHASES[number];

export type HookCommandConfig = {
  enabled: boolean;
  command: string;
  timeoutMs: number;
};

export type HookConfig = {
  version: 1;
  enabled: boolean;
  beforeTool?: HookCommandConfig;
  afterTool?: HookCommandConfig;
  onError?: HookCommandConfig;
};

export const DEFAULT_HOOK_TIMEOUT_MS = 5_000;
export const MAX_HOOK_TIMEOUT_MS = 120_000;
export const HOOK_CONFIG_PATH = '.aicode/hooks.json';

export function defaultHookConfig(): HookConfig {
  return { version: 1, enabled: false };
}

export async function readHookConfig(workspaceRoot: string, relativePath = HOOK_CONFIG_PATH): Promise<HookConfig> {
  const file = resolve(workspaceRoot, relativePath);
  try {
    return normalizeHookConfig(JSON.parse(await readFile(file, 'utf8')));
  } catch (error) {
    if (isMissingFile(error)) return defaultHookConfig();
    throw new Error(`Invalid hook config ${file}: ${error instanceof Error ? error.message : String(error)}`);
  }
}

export function normalizeHookConfig(value: unknown): HookConfig {
  const input = isRecord(value) ? value : {};
  const result: HookConfig = {
    version: 1,
    enabled: input.enabled === true,
  };
  for (const phase of HOOK_PHASES) {
    const normalized = normalizeCommandConfig(input[phase]);
    if (normalized) result[phase] = normalized;
  }
  return result;
}

export function createConfiguredHooks(
  workspaceRoot: string,
  options: { runCommand?: (options: SandboxOptions) => Promise<SandboxResult> } = {},
): HookRegistry {
  const runCommand = options.runCommand ?? runSandboxedCommand;
  let configPromise: Promise<HookConfig> | undefined;
  const config = () => {
    configPromise ??= readHookConfig(workspaceRoot);
    return configPromise;
  };

  const script: { beforeTool?: (event: HookEvent) => Promise<void>; afterTool?: (event: HookEvent) => Promise<void>; onError?: (event: HookEvent) => Promise<void> } = {};
  for (const phase of HOOK_PHASES) {
    script[phase] = async (event) => {
      const current = await config();
      const entry = current.enabled ? current[phase] : undefined;
      if (!entry?.enabled || !entry.command.trim()) return;
      const result = await runCommand({
        command: entry.command,
        cwd: workspaceRoot,
        timeoutMs: entry.timeoutMs,
        maxBuffer: 256 * 1024,
        scrubSecrets: true,
        env: {
          ...process.env,
          AICODE_HOOK_PHASE: phase,
          AICODE_HOOK_TOOL: event.tool,
          AICODE_HOOK_EVENT: JSON.stringify(serializeHookEvent(event)).slice(0, 12_000),
        },
      });
      if (result.cancelled || result.timedOut || (result.code ?? 0) !== 0) {
        const detail = [result.stdout.trim(), result.stderr.trim()].filter(Boolean).join('\n').slice(0, 2_000);
        throw new Error(`hook ${phase} failed${detail ? `: ${detail}` : ` (exit ${result.code ?? 'unknown'})`}`);
      }
    };
  }

  return makeScriptableHooks(script, { onHookError: (phase, error) => {
    if (phase === 'beforeTool') return;
    const message = error instanceof Error ? error.message : String(error);
    try { process.stderr.write(`aicode: hook ${phase} failed: ${message}\n`); } catch { /* stderr gone */ }
  } });
}

function normalizeCommandConfig(value: unknown): HookCommandConfig | undefined {
  if (!isRecord(value)) return undefined;
  const command = typeof value.command === 'string' ? value.command.trim().slice(0, 32_768) : '';
  if (!command) return undefined;
  const rawTimeout = Number(value.timeoutMs);
  const timeoutMs = Number.isFinite(rawTimeout)
    ? Math.max(100, Math.min(Math.floor(rawTimeout), MAX_HOOK_TIMEOUT_MS))
    : DEFAULT_HOOK_TIMEOUT_MS;
  return { enabled: value.enabled !== false, command, timeoutMs };
}

function serializeHookEvent(event: HookEvent) {
  return {
    tool: event.tool,
    ...(event.input !== undefined ? { input: serializeValue(event.input) } : {}),
    ...(event.result !== undefined ? { result: serializeValue(event.result) } : {}),
    ...(event.error !== undefined ? { error: serializeValue(event.error) } : {}),
  };
}

function serializeValue(value: unknown, seen = new Set<object>()): unknown {
  if (value instanceof Error) return { name: value.name, message: value.message, stack: value.stack };
  if (value === null || typeof value !== 'object') return value;
  if (seen.has(value)) return '[Circular]';
  seen.add(value);
  if (Array.isArray(value)) return value.map((item) => serializeValue(item, seen));
  if (!isRecord(value)) return String(value);
  return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, serializeValue(item, seen)]));
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isMissingFile(error: unknown) {
  return isRecord(error) && error.code === 'ENOENT';
}

