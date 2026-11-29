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

export const DEFAULT_HOOK_TIMEOUT_MS = 5000;
export const MAX_HOOK_TIMEOUT_MS = 120000;

export function defaultHookConfig(): HookConfig {
  return { version: 1, enabled: false };
}

export function normalizeHookConfig(value: unknown): HookConfig {
  const input = asRecord(value);
  const result: HookConfig = { version: 1, enabled: input.enabled === true };
  for (const phase of HOOK_PHASES) {
    const entry = normalizeHookCommand(input[phase]);
    if (entry) result[phase] = entry;
  }
  return result;
}

export function normalizeHookCommand(value: unknown): HookCommandConfig | undefined {
  const input = asRecord(value);
  const command = typeof input.command === 'string' ? input.command.trim().slice(0, 32768) : '';
  if (!command) return undefined;
  const rawTimeout = Number(input.timeoutMs);
  const timeoutMs = Number.isFinite(rawTimeout)
    ? Math.max(100, Math.min(Math.floor(rawTimeout), MAX_HOOK_TIMEOUT_MS))
    : DEFAULT_HOOK_TIMEOUT_MS;
  return { enabled: input.enabled !== false, command, timeoutMs };
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
}
