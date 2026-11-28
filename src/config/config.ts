import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import type { AppConfig, BeginnerRestoreConfig, CliArgs, DelegationLevel, FileConfig, FileProfileConfig } from './types.js';
import type { ApprovalMode, ProviderName, ReasoningEffort } from '../providers/types.js';
import { isApprovalMode } from '../providers/types.js';
import type { ToolScope } from '../tools/scope.js';
import { VENDOR_PROFILES, firstEnv, isVendorId } from '../providers/vendors.js';
import { DEFAULT_DELEGATION_LEVEL } from '../agent/toolStrategy.js';
import { PUBLIC_READ_NETWORK } from '../safety/network.js';

/**
 * Read a config's delegation level, applying the default for an absent value.
 *
 * Exists so an `AppConfig` assembled by hand — tests, embedding, an older
 * persisted settings file — gets the documented default rather than reading as
 * `undefined` and being treated as "off" by a truthiness check somewhere.
 */
export function delegationLevelOf(config: Pick<AppConfig, 'delegation'>): DelegationLevel {
  return config.delegation ?? DEFAULT_DELEGATION_LEVEL;
}

const defaultModels: Record<ProviderName, string> = {
  mock: 'mock-code-agent-v1',
  openai: 'gpt-5.6-sol',
  'openai-responses': 'gpt-5.6-sol',
  anthropic: 'claude-3-5-sonnet-latest',
  gemini: 'gemini-2.5-flash',
  grok: VENDOR_PROFILES.grok.defaultModel,
  glm: VENDOR_PROFILES.glm.defaultModel,
  kimi: VENDOR_PROFILES.kimi.defaultModel,
  deepseek: VENDOR_PROFILES.deepseek.defaultModel,
};

export const BEGINNER_PROFILE: FileProfileConfig = {
  approval: 'ask',
  toolScope: 'compact',
  delegation: 'balanced',
  reasoningEffort: 'low',
  maxTokens: 12_000,
  locale: 'zh',
};

/** Apply the same built-in preset used by `--profile beginner` to a live session. */
export function applyBeginnerProfile(config: AppConfig): void {
  if (config.profile !== 'beginner' && !config.beginnerPrevious) {
    const previous: BeginnerRestoreConfig = {
      approval: config.approval,
      toolScope: config.toolScope,
      delegation: config.delegation,
      reasoningEffort: config.reasoningEffort,
      maxTokens: config.maxTokens,
      locale: config.locale,
      profile: config.profile,
    };
    config.beginnerPrevious = previous;
  }
  Object.assign(config, BEGINNER_PROFILE);
  config.profile = 'beginner';
}

/** Restore the live settings captured by `/beginner`, if this was a hot switch. */
export function restoreBeginnerProfile(config: AppConfig): boolean {
  if (!config.beginnerPrevious) return false;
  Object.assign(config, config.beginnerPrevious);
  delete config.beginnerPrevious;
  return true;
}

export async function loadConfig(args: CliArgs, env: NodeJS.ProcessEnv = process.env): Promise<AppConfig> {
  const workspaceRoot = resolve(args.workspace ?? process.cwd());
  const configPath = resolve(args.configPath ?? resolve(workspaceRoot, '.aicode/config.json'));
  const fileConfig = await readFileConfig(configPath);
  const profileName = args.profile ?? fileConfig.defaultProfile;
  const profileConfig = profileName
    ? fileConfig.profiles?.[profileName] ?? (profileName === 'beginner' ? BEGINNER_PROFILE : undefined)
    : undefined;
  if (profileName && !profileConfig && profileName !== 'beginner') throw new Error(`Profile not found in config: ${profileName}`);
  const mergedFileConfig = { ...withoutProfiles(fileConfig), ...profileConfig };

  const provider = args.provider ?? providerFromEnv(env) ?? mergedFileConfig.provider ?? 'openai';
  const environmentBaseUrl = baseUrlFromEnv(provider, env);
  const fileBaseUrl = mergedFileConfig.baseUrl;
  const model = args.model
    ?? vendorModelFromEnv(provider, env)
    ?? envValue(env, `${provider.toUpperCase()}_MODEL`)
    ?? modelFromEnv(provider, env)
    ?? mergedFileConfig.model
    ?? defaultModels[provider];
  const sessionDir = resolve(workspaceRoot, args.sessionDir ?? envValue(env, 'AICODE_SESSION_DIR') ?? mergedFileConfig.sessionDir ?? '.aicode/sessions');

  return {
    provider,
    model,
    baseUrl: args.baseUrl ?? environmentBaseUrl ?? fileBaseUrl ?? defaultBaseUrl(provider),
    customProvider: args.customProvider ?? false,
    computerAnyApp: args.computerAnyApp ?? false,
    backgroundBrowser: args.backgroundBrowserOnly === true || args.backgroundBrowser === true,
    backgroundBrowserOnly: args.backgroundBrowserOnly ?? false,
    excelAutomation: args.excelAutomation ?? false,
    allowedApps: args.allowedApps,
    enabledPluginTools: args.enabledPluginTools,
    apiKey: apiKeyFromEnv(provider, env) ?? mergedFileConfig.apiKey,
    approval: args.approval ?? approvalFromEnv(env) ?? mergedFileConfig.approval ?? 'ask',
    workspaceRoot,
    sessionDir,
    resumeSessionId: args.resumeSessionId,
    prompt: args.prompt,
    maxSteps: args.maxSteps ?? maxStepsFromEnv(env) ?? mergedFileConfig.maxSteps,
    maxTokens: args.maxTokens ?? maxTokensFromEnv(env) ?? mergedFileConfig.maxTokens,
    requestTimeoutMs: args.requestTimeoutMs ?? mergedFileConfig.requestTimeoutMs,
    noBanner: args.noBanner ?? false,
    version: args.version ?? false,
    json: args.json ?? false,
    noColor: args.noColor ?? false,
    quiet: args.quiet ?? false,
    verbose: args.verbose ?? args.debug ?? false,
    debug: args.debug ?? false,
    ci: args.ci ?? false,
    noInput: args.noInput ?? false,
    configPath,
    profile: profileName,
    doctor: args.doctor ?? false,
    invokeTool: args.invokeTool,
    toolInput: args.toolInput,
    guiTool: args.guiTool,
    guiInput: args.guiInput,
    completionShell: args.completionShell,
    confirmPlan: args.confirmPlan ?? false,
    autoReview: args.autoReview ?? autoReviewFromEnv(env) ?? mergedFileConfig.autoReview ?? false,
    delegation: args.delegation ?? delegationFromEnv(env) ?? mergedFileConfig.delegation ?? DEFAULT_DELEGATION_LEVEL,
    desktopBridge: args.desktopBridge ?? false,
    usageLog: args.usageLog ?? envValue(env, 'AICODE_USAGE_LOG'),
    reasoningEffort: args.reasoningEffort ?? reasoningEffortFromEnv(env) ?? mergedFileConfig.reasoningEffort,
    toolScope: args.toolScope ?? toolScopeFromEnv(env) ?? mergedFileConfig.toolScope,
    locale: mergedFileConfig.locale,
    // Per-call tier dispatch is ON for a real CLI/desktop run (this function is
    // the only place that assembles the user's live config) and OFF for
    // hand-built runtimes, which is what keeps tests and fixtures on one model:
    // routing a fixture to a live provider would turn `node --test` into network
    // traffic. An explicitly configured endpoint — `--base-url`, the matching
    // environment variable, or `baseUrl` in the config file — is a request to
    // use exactly that endpoint (a local fixture, a proxy, a self-hosted
    // gateway), so it turns tier routing off too. If only the built-in constant
    // is in play (no explicit endpoint anywhere) dispatch stays on.
    dispatch: mergedFileConfig.dispatch ?? !(args.baseUrl || environmentBaseUrl || fileBaseUrl),
    network: resolveNetworkConfig(env, mergedFileConfig),
  };
}

// Public web research is enabled by default. SSRF/private-target checks still
// run in safety/network.ts. The public-read capability is scoped by the trusted
// calling tool; it is not an egress wildcard for shell/POST/download. Users can
// replace the list via .aicode/config.json or AICODE_NETWORK_ALLOWLIST.
export const DEFAULT_NETWORK_ALLOWLIST = [
  PUBLIC_READ_NETWORK,
  'wikipedia.org',
  'developer.mozilla.org',
  // github.com covers api.github.com and raw.githubusercontent.com through the
  // suffix rule, but they are spelled out so the intent survives a future
  // switch to exact matching.
  'github.com',
  'api.github.com',
  'raw.githubusercontent.com',
  'pypi.org',
  'registry.npmjs.org',
  'nodejs.org',
  // Provider docs and API references the model cites constantly.
  'openai.com',
  // Search endpoints used by the web_search tool (Bing RSS / DuckDuckGo HTML,
  // no API key). Keep this aligned with src/tools/search-web.ts.
  'duckduckgo.com',
  'bing.com',
];

function resolveNetworkConfig(
  env: NodeJS.ProcessEnv,
  fileConfig: FileProfileConfig,
): { enabled: boolean; allowlist: string[]; proxy?: string } {
  const envFlag = env.AICODE_NETWORK;
  const disabledByEnv = envFlag === '0' || envFlag === 'false' || envFlag === 'off';
  const enabled = disabledByEnv ? false : fileConfig.network?.enabled ?? true;
  const rawEnvList = envValue(env, 'AICODE_NETWORK_ALLOWLIST');
  const envList = rawEnvList
    ? rawEnvList.split(',').map((s) => s.trim()).filter(Boolean)
    : undefined;
  const fileList = fileConfig.network?.allowlist;
  // An explicitly configured empty array means "allow nothing". Falling back to
  // the default allowlist here would quietly re-open egress the user closed.
  const allowlist = envList ?? (Array.isArray(fileList) ? fileList : DEFAULT_NETWORK_ALLOWLIST);
  // Proxy: the environment wins at request time (utils/proxy.ts), this is only
  // the settings-level fallback for machines that cannot set env variables.
  const proxy = fileConfig.network?.proxy?.trim() || undefined;
  return proxy ? { enabled, allowlist, proxy } : { enabled, allowlist };
}

export function safeConfig(config: AppConfig) {
  return {
    provider: config.provider,
    model: config.model,
    baseUrl: redactBaseUrl(config.baseUrl),
    apiKey: redactSecret(config.apiKey),
    approval: config.approval,
    workspaceRoot: config.workspaceRoot,
    sessionDir: config.sessionDir,
    configPath: config.configPath,
    profile: config.profile,
    maxSteps: config.maxSteps,
    maxTokens: config.maxTokens,
    requestTimeoutMs: config.requestTimeoutMs,
    dispatch: config.dispatch,
    delegation: delegationLevelOf(config),
    network: config.network
      ? { enabled: config.network.enabled, allowlist: config.network.allowlist, proxy: config.network.proxy ? redactBaseUrl(config.network.proxy) : undefined }
      : undefined,
    json: config.json,
    noColor: config.noColor,
    quiet: config.quiet,
    verbose: config.verbose,
    debug: config.debug,
    ci: config.ci,
    noInput: config.noInput,
    locale: config.locale,
  };
}

export function requireProviderAuth(config: AppConfig) {
  if (config.provider === 'mock') return;
  if (config.apiKey) return;
  const variable = isVendorId(config.provider)
    ? VENDOR_PROFILES[config.provider].apiKeyEnvVars[0]
    : config.provider === 'openai' || config.provider === 'openai-responses'
      ? 'OPENAI_API_KEY'
      : config.provider === 'anthropic'
        ? 'ANTHROPIC_API_KEY'
        : 'GEMINI_API_KEY';
  throw new Error(`${variable} is required for provider ${config.provider}. Set it in the environment or .aicode/config.json.`);
}

/** Read an environment variable as "present" only when it contains non-blank text. */
function envValue(env: NodeJS.ProcessEnv, name: string): string | undefined {
  const value = env[name];
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : undefined;
}

function providerFromEnv(env: NodeJS.ProcessEnv): ProviderName | undefined {
  const value = envValue(env, 'AICODE_PROVIDER');
  if (value === undefined) return undefined;
  // Unknown values used to fall through to `openai`, quietly sending a
  // misspelled provider's traffic to the default endpoint. Fail loudly instead.
  return providerValue(value);
}

function approvalFromEnv(env: NodeJS.ProcessEnv): ApprovalMode | undefined {
  const value = envValue(env, 'AICODE_APPROVAL');
  return value === undefined ? undefined : approvalValue(value);
}

function reasoningEffortFromEnv(env: NodeJS.ProcessEnv): ReasoningEffort | undefined {
  const value = envValue(env, 'AICODE_REASONING_EFFORT');
  if (value === undefined) return undefined;
  return reasoningEffortValue(value);
}

function toolScopeFromEnv(env: NodeJS.ProcessEnv): ToolScope | undefined {
  const value = envValue(env, 'AICODE_TOOL_SCOPE');
  if (value === undefined) return undefined;
  return toolScopeValue(value);
}

function modelFromEnv(provider: ProviderName, env: NodeJS.ProcessEnv) {
  if (provider === 'openai-responses') return envValue(env, 'OPENAI_RESPONSES_MODEL') ?? envValue(env, 'OPENAI_MODEL');
  if (provider === 'openai') return envValue(env, 'OPENAI_MODEL');
  if (provider === 'anthropic') return envValue(env, 'ANTHROPIC_MODEL');
  if (provider === 'gemini') return envValue(env, 'GEMINI_MODEL');
  return envValue(env, 'MOCK_MODEL');
}

/** 厂商档案的多名环境变量（XAI/GROK、ZHIPU/GLM、MOONSHOT/KIMI 等）。 */
function vendorModelFromEnv(provider: ProviderName, env: NodeJS.ProcessEnv) {
  if (!isVendorId(provider)) return undefined;
  return firstEnv(VENDOR_PROFILES[provider].modelEnvVars, env)?.trim() || undefined;
}

/** Vendor-specific endpoint variables, first non-empty wins. */
function vendorBaseUrlEnvVars(provider: ProviderName): string[] {
  if (provider === 'grok') return ['XAI_BASE_URL', 'GROK_BASE_URL'];
  if (provider === 'glm') return ['ZHIPU_BASE_URL', 'GLM_BASE_URL', 'ZAI_BASE_URL'];
  if (provider === 'kimi') return ['MOONSHOT_BASE_URL', 'KIMI_BASE_URL'];
  if (provider === 'deepseek') return ['DEEPSEEK_BASE_URL'];
  return [`${provider.toUpperCase()}_BASE_URL`];
}

/**
 * Environment-supplied endpoint only.
 *
 * This used to bake the built-in constant into the return value for every
 * provider, which made the file's `baseUrl` dead code (`env ?? file ?? default`
 * could never reach `file`). Defaults now live in `defaultBaseUrl`, after the
 * file, so precedence is CLI > env > file > constant.
 */
function baseUrlFromEnv(provider: ProviderName, env: NodeJS.ProcessEnv): string | undefined {
  if (isVendorId(provider)) {
    const value = firstEnv(vendorBaseUrlEnvVars(provider), env);
    return value?.trim() || undefined;
  }
  if (provider === 'openai-responses') return envValue(env, 'OPENAI_RESPONSES_BASE_URL') ?? envValue(env, 'AICODE_OPENAI_BASE_URL');
  if (provider === 'openai') return envValue(env, 'AICODE_OPENAI_BASE_URL') ?? envValue(env, 'OPENAI_BASE_URL');
  if (provider === 'anthropic') return envValue(env, 'ANTHROPIC_BASE_URL');
  if (provider === 'gemini') return envValue(env, 'GEMINI_BASE_URL');
  return undefined;
}

function defaultBaseUrl(provider: ProviderName): string | undefined {
  if (isVendorId(provider)) return VENDOR_PROFILES[provider].defaultBaseUrl;
  if (provider === 'openai-responses') return 'https://api.openai.com/v1';
  if (provider === 'openai') return 'https://ai.furry.edu.gr/v1';
  if (provider === 'anthropic') return 'https://api.anthropic.com/v1';
  return undefined;
}

function apiKeyFromEnv(provider: ProviderName, env: NodeJS.ProcessEnv) {
  if (isVendorId(provider)) {
    const value = firstEnv(VENDOR_PROFILES[provider].apiKeyEnvVars, env);
    return value?.trim() || undefined;
  }
  if (provider === 'openai' || provider === 'openai-responses') return envValue(env, 'OPENAI_API_KEY');
  if (provider === 'anthropic') return envValue(env, 'ANTHROPIC_API_KEY');
  // Gemini's own documented variable. It used to fall through to
  // MOCK_API_KEY, so `--provider gemini` with GEMINI_API_KEY set failed
  // `requireProviderAuth` ("GEMINI_API_KEY is required") and the provider
  // itself then threw on the first call.
  if (provider === 'gemini') return envValue(env, 'GEMINI_API_KEY');
  return envValue(env, 'MOCK_API_KEY');
}

function maxStepsFromEnv(env: NodeJS.ProcessEnv) {
  if (!env.AICODE_MAX_STEPS) return undefined;
  const value = Number(env.AICODE_MAX_STEPS);
  return Number.isInteger(value) && value > 0 ? value : undefined;
}

function maxTokensFromEnv(env: NodeJS.ProcessEnv) {
  if (!env.AICODE_MAX_TOKENS) return undefined;
  const value = Number(env.AICODE_MAX_TOKENS);
  return Number.isInteger(value) && value > 0 ? value : undefined;
}

/**
 * Auto-review is opt-in: an unrecognized value is treated as "unset" rather than
 * "on". A security-relevant toggle must not be enabled by a typo.
 */
function autoReviewFromEnv(env: NodeJS.ProcessEnv): boolean | undefined {
  const raw = env.AICODE_AUTO_REVIEW;
  if (raw === undefined || raw === '') return undefined;
  const value = raw.trim().toLowerCase();
  if (value === '1' || value === 'true' || value === 'on' || value === 'yes') return true;
  if (value === '0' || value === 'false' || value === 'off' || value === 'no') return false;
  return undefined;
}

/**
 * An unrecognized value is "unset", never a level.
 *
 * Same reasoning as autoReviewFromEnv: this knob decides both how much money a
 * turn spends and whether writes go through the main agent's approval, so a
 * typo must fall back to the default rather than pick a level by accident.
 */
function delegationFromEnv(env: NodeJS.ProcessEnv): DelegationLevel | undefined {
  const raw = env.AICODE_DELEGATION;
  if (raw === undefined || raw === '') return undefined;
  const value = raw.trim().toLowerCase();
  return value === 'off' || value === 'balanced' || value === 'eager' ? value : undefined;
}

async function readFileConfig(path: string): Promise<FileConfig> {
  try {
    const text = await readFile(path, 'utf8');
    // Windows Notepad and some PowerShell redirects write UTF-8 with a BOM.
    // `JSON.parse('\uFEFF{...}')` throws, which used to stop the CLI before it
    // could even report a config error.
    const parsed = JSON.parse(text.replace(/^\uFEFF/, '')) as unknown;
    if (!isRecord(parsed)) throw new Error('expected a JSON object');
    return normalizeFileConfig(parsed);
  } catch (error) {
    if (isMissingFile(error)) return {};
    throw new Error(`Invalid config file ${path}: ${error instanceof Error ? error.message : String(error)}`);
  }
}

function normalizeFileConfig(input: Record<string, unknown>): FileConfig {
  const base = normalizeProfile(input);
  const defaultProfile = typeof input.defaultProfile === 'string' && input.defaultProfile.trim() ? input.defaultProfile.trim() : undefined;
  const profiles = isRecord(input.profiles)
    ? Object.fromEntries(Object.entries(input.profiles).filter(([, value]) => isRecord(value)).map(([name, value]) => [name, normalizeProfile(value as Record<string, unknown>)]))
    : undefined;
  return { ...base, defaultProfile, profiles };
}

function reasoningEffortValue(value: unknown): ReasoningEffort | undefined {
  return value === 'auto' || value === 'off' || value === 'low' || value === 'medium' || value === 'high' || value === 'max' ? value : undefined;
}

function normalizeProfile(input: Record<string, unknown>): FileProfileConfig {
  // Defined-only merge: a key the profile did not write must not exist on the
  // returned object at all. Returning every key (with `undefined` for absent
  // ones) made `{...topLevel, ...profile}` overwrite the top-level provider,
  // apiKey, approval and network with `undefined` for any profile that only
  // set `model`.
  const out: FileProfileConfig = {};
  const provider = providerValue(input.provider);
  if (provider !== undefined) out.provider = provider;
  const model = stringValue(input.model, 'model');
  if (model !== undefined) out.model = model;
  const baseUrl = stringValue(input.baseUrl, 'baseUrl');
  if (baseUrl !== undefined) out.baseUrl = baseUrl;
  const apiKey = stringValue(input.apiKey, 'apiKey');
  if (apiKey !== undefined) out.apiKey = apiKey;
  const approval = approvalValue(input.approval);
  if (approval !== undefined) out.approval = approval;
  const reasoningEffort = reasoningEffortValue(input.reasoningEffort);
  if (reasoningEffort !== undefined) out.reasoningEffort = reasoningEffort;
  const sessionDir = stringValue(input.sessionDir, 'sessionDir');
  if (sessionDir !== undefined) out.sessionDir = sessionDir;
  const maxSteps = positiveIntegerValue(input.maxSteps);
  if (maxSteps !== undefined) out.maxSteps = maxSteps;
  const maxTokens = positiveIntegerValue(input.maxTokens);
  if (maxTokens !== undefined) out.maxTokens = maxTokens;
  if (typeof input.requestTimeoutMs === 'number' && Number.isSafeInteger(input.requestTimeoutMs) && input.requestTimeoutMs > 0 && input.requestTimeoutMs <= 2_147_483_647) {
    out.requestTimeoutMs = input.requestTimeoutMs;
  }
  if (typeof input.autoReview === 'boolean') out.autoReview = input.autoReview;
  if (typeof input.dispatch === 'boolean') out.dispatch = input.dispatch;
  const delegation = delegationValue(input.delegation);
  if (delegation !== undefined) out.delegation = delegation;
  const toolScope = toolScopeValue(input.toolScope);
  if (toolScope !== undefined) out.toolScope = toolScope;
  if (input.locale === 'zh' || input.locale === 'en') out.locale = input.locale;
  const network = normalizeNetwork(input.network);
  if (network !== undefined) out.network = network;
  return out;
}

/**
 * A configured string must be a non-blank string.
 *
 * `typeof v === 'string'` used to let `""` and `"   "` through, which produced
 * an empty model id, a session dir equal to the workspace root, and an empty
 * API key that still satisfied `apiKey ? ...` in some paths.
 */
function stringValue(value: unknown, field: string): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'string') throw new Error(`${field} must be a string`);
  const trimmed = value.trim();
  if (trimmed === '') throw new Error(`${field} must not be blank`);
  return trimmed;
}

function positiveIntegerValue(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isInteger(value) && value > 0 ? value : undefined;
}

function delegationValue(value: unknown): DelegationLevel | undefined {
  return value === 'off' || value === 'balanced' || value === 'eager' ? value : undefined;
}

function toolScopeValue(value: unknown): ToolScope | undefined {
  return value === 'auto' || value === 'compact' || value === 'standard' || value === 'full' ? value : undefined;
}

function booleanSetting(value: unknown): boolean | undefined {
  if (typeof value === 'boolean') return value;
  if (value === 0 || value === 1) return value === 1;
  if (typeof value === 'string') {
    const normalized = value.trim().toLowerCase();
    if (normalized === 'true' || normalized === '1' || normalized === 'yes' || normalized === 'on') return true;
    if (normalized === 'false' || normalized === '0' || normalized === 'no' || normalized === 'off') return false;
  }
  return undefined;
}

function normalizeNetwork(value: unknown): { enabled?: boolean; allowlist?: string[]; proxy?: string } | undefined {
  if (value === undefined || value === null) return undefined;
  if (!isRecord(value)) throw new Error('network must be an object');
  let enabled: boolean | undefined;
  if (value.enabled !== undefined && value.enabled !== null) {
    enabled = booleanSetting(value.enabled);
    if (enabled === undefined) {
      throw new Error('network.enabled must be a boolean or one of "true"/"false"/"1"/"0"/"yes"/"no"/"on"/"off"');
    }
  }
  let allowlist: string[] | undefined;
  if (value.allowlist !== undefined && value.allowlist !== null) {
    if (!Array.isArray(value.allowlist)) throw new Error('network.allowlist must be an array of host names');
    allowlist = value.allowlist.map((entry, index) => {
      if (typeof entry !== 'string') throw new Error(`network.allowlist[${index}] must be a string`);
      return entry;
    });
  }
  let proxy: string | undefined;
  if (value.proxy !== undefined && value.proxy !== null) {
    if (typeof value.proxy !== 'string') throw new Error('network.proxy must be a string');
    proxy = value.proxy.trim() || undefined;
  }
  if (enabled === undefined && allowlist === undefined && proxy === undefined) return undefined;
  return { enabled, allowlist, proxy };
}

function withoutProfiles(config: FileConfig): FileProfileConfig {
  const { defaultProfile: _defaultProfile, profiles: _profiles, ...profile } = config;
  return profile;
}

function providerValue(value: unknown): ProviderName | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'string') throw new Error('provider must be a string');
  const normalized = value.trim();
  if (normalized === '') throw new Error('provider must not be blank');
  if (normalized === 'mock' || normalized === 'openai' || normalized === 'openai-responses' || normalized === 'anthropic' || normalized === 'gemini' || isVendorId(normalized)) {
    return normalized as ProviderName;
  }
  // A typo such as `openai-response` used to become `openai` and send the
  // request to the default endpoint while keeping the typed model name.
  throw new Error(`Unsupported provider: ${normalized}`);
}

function approvalValue(value: unknown): ApprovalMode | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'string') throw new Error('approval must be a string');
  const normalized = value.trim().toLowerCase();
  if (!isApprovalMode(normalized)) throw new Error(`Unsupported approval mode: ${value}`);
  return normalized;
}

function redactSecret(value: string | undefined) {
  if (!value) return undefined;
  if (value.length <= 8) return '***';
  return `${value.slice(0, 4)}...${value.slice(-4)}`;
}

/** Mask userinfo embedded in a URL (`https://user:token@gateway/v1`). */
function redactBaseUrl(value: string | undefined): string | undefined {
  if (!value) return undefined;
  return value.replace(/\/\/([^/@]+)@/, '//***@');
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isMissingFile(error: unknown) {
  return isRecord(error) && error.code === 'ENOENT';
}
