import patterns from '../../electron/runtime-diagnostics.json';
import { cleanIpcError } from './actionFailure';

const internalLines = Object.values(patterns).map(pattern => new RegExp(pattern));

/** Runtime diagnostics stay out of user-facing errors, including old error rows. */
export function stripRuntimeDiagnostics(text: string): string {
  return text.split(/\r?\n/).filter(line => !internalLines.some(pattern => pattern.test(line.trim()))).join('\n');
}

export function isRuntimeDiagnostic(text: string): boolean {
  return Boolean(text.trim()) && !stripRuntimeDiagnostics(text).trim();
}

/**
 * A provider can finish the tool work successfully and then fail while asking
 * the model for its final summary. The bridge reports that transport hiccup as
 * a long red error row even though the useful tool output and file changes are
 * already present. Keep actionable failures visible, but keep this transient
 * follow-up report out of the transcript and toast surfaces.
 */
export function isTransientModelFollowupFailure(text: string): boolean {
  const normalized = text.replace(/\s+/g, ' ').trim().toLowerCase();
  if (!normalized) return false;

  const followupFailure =
    /模型后续请求失败|模型总结时连接中断|模型(?:最终)?总结失败|model follow[- ]?up(?: request)? failed|summary request failed/.test(normalized);
  const taskUnconfirmed = /整体任务尚未确认完成|任务尚未确认完成|task (?:is )?not confirmed complete/.test(normalized);
  const temporaryTransport = /\b503\b|service temporarily unavailable|temporarily unavailable|连接中断|连接断开|connection (?:reset|interrupted|closed)|gateway timeout|timed out|暂时不可用/.test(normalized);
  const actionableFailure = /api key|unauthorized|forbidden|permission denied|access denied|密钥|权限拒绝|认证失败|鉴权失败|写入失败|保存失败|文件不存在|not found|validation failed/.test(normalized);

  if (actionableFailure) return false;
  return (followupFailure && (taskUnconfirmed || temporaryTransport))
    || (taskUnconfirmed && temporaryTransport && /模型|model|summary|follow-up|总结/.test(normalized));
}

type AgentErrorLike = Record<string, unknown>;

/**
 * True when an event is an internal transport/runtime diagnostic rather than
 * an error the user can act on. Keep this decision in one place so the main
 * transcript, side chat, toast layer, and sound cues cannot drift apart.
 */
export function isHiddenAgentError(event: AgentErrorLike): boolean {
  // Bridge warnings are diagnostics by protocol. They may carry an arbitrary
  // native stderr line, so classifying only by its text would let a harmless
  // warning slip into the transcript whenever the platform wording changes.
  if (event.type === 'bridge_warning' || event.type === 'runtime_diagnostic') return true;
  if (event.suppressUserError === true || event.userVisible === false) return true;
  const raw = typeof event.message === 'string' ? event.message.trim() : '';
  return Boolean(raw) && (isRuntimeDiagnostic(raw) || isTransientModelFollowupFailure(raw));
}

/**
 * Background panels poll read-only state. A broken renderer bridge, an
 * unavailable preview host, or a transient transport timeout should not turn
 * into a red task failure in the panel. Keep actionable permission, auth,
 * write, and validation failures visible.
 */
export function isTransientPanelFailure(text: string): boolean {
  const normalized = text.replace(/\s+/g, ' ').trim().toLowerCase();
  if (!normalized) return true;
  const actionable = /api key|unauthorized|forbidden|permission|access denied|eacces|eperm|密钥|权限|认证|鉴权|写入|保存|验证|validation|not found|文件不存在/.test(normalized);
  if (actionable) return false;
  return /error invoking remote method|ipc|bridge|timed out|timeout|connection (?:reset|closed|interrupted)|连接(?:中断|断开)|暂时不可用|暂时无法|结果栏不可用|内嵌视图不可用|not initialized|not available|unavailable|cannot find module|module not found|renderer (?:crashed|gone)/.test(normalized);
}

/**
 * Convert a background read/preview failure to a quiet, useful status. Raw
 * IPC/runtime wording is kept out of the main UI; actionable failures retain
 * their cleaned cause so the user can repair them.
 */
export function panelFailureText(error: unknown, fallback: string): string {
  if (error === undefined || error === null || (typeof error === 'string' && !error.trim())) return fallback;
  const raw = cleanIpcError(error);
  if (!raw || raw === '未知错误') return fallback;
  return isHiddenAgentError({ type: 'error', message: raw }) || isTransientPanelFailure(raw) ? fallback : raw;
}

/** Return the cleaned user-facing part of an error, or null for internal-only diagnostics. */
export function userFacingAgentErrorText(event: AgentErrorLike): string | null {
  if (isHiddenAgentError(event)) return null;
  const raw = typeof event.message === 'string' ? event.message.trim() : '';
  if (!raw) return null;
  const cleaned = stripRuntimeDiagnostics(raw).trim();
  return cleaned || null;
}
