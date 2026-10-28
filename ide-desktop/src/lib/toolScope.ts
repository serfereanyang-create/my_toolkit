import { useSyncExternalStore } from 'react';
import type { AgentEvent, ResolvedToolScope, ToolScope, ToolScopeReason, ToolScopeResolution, ToolScopeResolvedEvent } from '../types';

/*
 * `tool_scope_resolved` — the CLI's answer to "what scope is actually in force".
 *
 * Why this exists: the picker only ever knew what the user chose. When the
 * choice is `auto`, the CLI resolves it per turn (task difficulty, task board,
 * reasoning tier) and then applies a session floor that only ever WIDENS — a
 * session that once needed `full` keeps `full` for every later turn, including
 * plugin/MCP tools. The UI kept saying 自动, so the user had no way to know the
 * agent was running with the complete tool surface.
 *
 * Protocol (see cli/src/cli/desktopBridge.ts, `toolScopeResolvedPayload`):
 *
 *   type       'tool_scope_resolved'
 *   sessionId  the CLI session the value belongs to
 *   toolScope  the effective scope — always compact | standard | full
 *   requested  what the user asked for — auto | compact | standard | full
 *   resolution 'explicit' when requested was concrete, 'auto' when resolved
 *   reason     why that value — see `toolScopeReasonLabel`
 *   at         ms since epoch
 *
 * Dedupe is on the CLI side: the first event always arrives, then only a change
 * in the effective value. The renderer must therefore treat absence as "still
 * the last value" and not as "unknown".
 *
 * The field list below is the cross-repo contract. `toolScopeProtocol.test.ts`
 * compares it with the CLI's copy verbatim, so renaming a field on either side
 * fails a test instead of silently blanking the menu.
 */
export const TOOL_SCOPE_RESOLVED_EVENT = 'tool_scope_resolved' as const;

export const TOOL_SCOPE_EVENT_FIELDS = ['type', 'sessionId', 'toolScope', 'requested', 'resolution', 'reason', 'at'] as const;

const RESOLVED_SCOPES: ReadonlySet<string> = new Set(['compact', 'standard', 'full']);
const REQUESTED_SCOPES: ReadonlySet<string> = new Set(['auto', 'compact', 'standard', 'full']);
const SCOPE_REASONS: ReadonlySet<string> = new Set(['explicit', 'task-board', 'reasoning', 'complexity', 'floor']);

export function isResolvedToolScope(value: unknown): value is ResolvedToolScope {
  return typeof value === 'string' && RESOLVED_SCOPES.has(value);
}

export function isToolScope(value: unknown): value is ToolScope {
  return typeof value === 'string' && REQUESTED_SCOPES.has(value);
}

export function isToolScopeReason(value: unknown): value is ToolScopeReason {
  return typeof value === 'string' && SCOPE_REASONS.has(value);
}

/**
 * Parse one event into a resolution, or null.
 *
 * Validated rather than cast: the event crosses a process boundary and the
 * payload is `unknown` by design (every bridge event is). An unrecognised
 * `toolScope` must never reach the menu — showing a made-up scope would be
 * worse than showing the previous one, because this UI exists to be trusted.
 */
export function parseToolScopeEvent(event: AgentEvent): ToolScopeResolution | null {
  if (event.type !== TOOL_SCOPE_RESOLVED_EVENT) return null;
  const sessionId = typeof event.sessionId === 'string' ? event.sessionId : '';
  const effective = event.toolScope;
  const requested = event.requested ?? 'auto';
  if (!sessionId) return null;
  if (!isResolvedToolScope(effective)) return null;
  if (!isToolScope(requested)) return null;
  return {
    sessionId,
    effective,
    requested,
    resolution: event.resolution === 'explicit' ? 'explicit' : 'auto',
    // An old CLI that predates the field sends `undefined`; an explicit pick is
    // then the only safe inference, and for `auto` the note already says the
    // value was resolved for this turn. Better a coarse truth than an invented
    // cause — this UI exists to be trusted.
    reason: isToolScopeReason(event.reason) ? event.reason : (requested === 'auto' ? 'complexity' : 'explicit'),
    at: typeof event.at === 'number' && Number.isFinite(event.at) ? event.at : Date.now(),
  };
}

export const toolScopeLabel: Record<ToolScope, string> = {
  auto: '自动',
  compact: '精简',
  standard: '标准',
  full: '完整',
};

/**
 * The user-facing cause for an auto resolution.
 *
 * These are the CLI's own four signals in the user's words. `explicit` cannot
 * co-occur with an auto pick; it is only here so the map is total, and it
 * reads as the generic case rather than inventing a cause.
 */
const autoCause: Record<ToolScopeReason, string> = {
  'task-board': '任务需要任务板',
  reasoning: '推理强度较高',
  floor: '沿用本会话此前更宽的档位',
  complexity: '按任务大小自动解析',
  explicit: '按任务大小自动解析',
};

/**
 * The subtitle the menu shows for the picked option.
 *
 * Rules (and the property test pins them):
 *   - picked `auto` → always show the resolved value: the picker's label alone
 *     says nothing about what the agent can do this turn.
 *   - picked concrete → show only when the effective value differs, which can
 *     only be the widen-only floor (explicit picks are otherwise verbatim).
 *   - equal and concrete → null, the label is the truth.
 *
 * Text names the mechanism, not just the value, because "current: 完整" under a
 * pick of 标准 looks like a bug unless it says the session widened.
 */
export function toolScopeNote(picked: ToolScope, resolved: ToolScopeResolution | null): string | null {
  if (!resolved) return null;
  if (picked === 'auto') {
    return `当前：${toolScopeLabel[resolved.effective]}（${autoCause[resolved.reason]}，本会话只增不减）`;
  }
  if (resolved.effective !== picked) {
    return `当前：${toolScopeLabel[resolved.effective]}（本会话已放宽，不会再收窄）`;
  }
  return null;
}

/** Whether the menu should render a note at all — the property the tests pin. */
export function showsToolScopeNote(picked: ToolScope, effective: ResolvedToolScope): boolean {
  return picked === 'auto' || effective !== picked;
}

/**
 * Per-session resolutions, module-level.
 *
 * The renderer has no per-session run-state object to put this on: `AppState`
 * has `runningSessions` and `sessionApprovals` but nothing scope-shaped, and
 * the reducer is not this change's to extend. A small external store keyed by
 * session id gives every component the right value for the session it is
 * showing (the composer sits in the same tree as `state.activeSessionId`) and
 * keeps the event off the chat transcript, where it would render as an
 * unknown-type row.
 *
 * `useSyncExternalStore` rather than context so the Composer (which does not
 * take scope props) can read it without threading a provider through App.
 */
type Listener = () => void;

const resolutions = new Map<string, ToolScopeResolution>();
const listeners = new Set<Listener>();

/** Record one event. No-op when it says exactly what is already stored. */
export function recordToolScopeResolution(resolution: ToolScopeResolution): boolean {
  const previous = resolutions.get(resolution.sessionId);
  if (
    previous
    && previous.effective === resolution.effective
    && previous.requested === resolution.requested
    && previous.resolution === resolution.resolution
    && previous.reason === resolution.reason
  ) {
    return false;
  }
  // A new object each time so `useSyncExternalStore` sees a change when the
  // effective value flips and flips back.
  resolutions.set(resolution.sessionId, { ...resolution });
  listeners.forEach((listener) => listener());
  return true;
}

/** The last resolution for a session, or null before the first event. */
export function toolScopeResolutionFor(sessionId: string | null | undefined): ToolScopeResolution | null {
  if (!sessionId) return null;
  return resolutions.get(sessionId) ?? null;
}

/** Test hook: forget everything (each vitest file gets a fresh module anyway). */
export function resetToolScopeResolutions(): void {
  resolutions.clear();
  listeners.forEach((listener) => listener());
}

function subscribe(listener: Listener): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/**
 * Read the resolution for the session on screen.
 *
 * `getSnapshot` returns the map entry itself, so it stays referentially stable
 * between events; `recordToolScopeResolution` replaces the entry only when the
 * value actually changed, which is what tells React to re-render.
 */
export function useToolScopeResolution(sessionId: string | null | undefined) {
  return useSyncExternalStore(
    subscribe,
    () => toolScopeResolutionFor(sessionId),
    () => null,
  );
}

export type { ToolScopeResolution, ToolScopeResolvedEvent };

/**
 * Apply a picker change to BOTH places the scope lives.
 *
 * Two independent state sources existed: `settings.preferences.toolScope` (a
 * NEW bridge reads it at spawn, main.cjs:342) and a live `setToolScope` IPC
 * call (an EXISTING bridge). App.tsx awaited them back to back with nothing
 * tying them together, and its only caller discarded the promise, so an IPC
 * failure was an unhandled rejection that left settings and the running child
 * disagreeing with no message.
 *
 * Policy, in the order that makes the failure recoverable:
 *   1. Persist first. If that fails nothing else happens and the user is told:
 *      the pick did not happen at all.
 *   2. Apply to the live child next. If THAT fails the settings stay — the
 *      pick is the user's intent and reinstating it on restart is the lesser
 *      harm. The error is still surfaced, and the new `tool_scope_resolved`
 *      event makes the divergence visible in the picker instead of silent.
 *
 * Injected hooks instead of `desktop.*` so the policy is unit-testable without
 * Electron, and so the async ordering is pinned rather than implied.
 */
export async function applyToolScopeChange(
  toolScope: ToolScope,
  hooks: {
    persist(toolScope: ToolScope): Promise<unknown>;
    applyLive(toolScope: ToolScope): Promise<unknown>;
    bridgeRunning: boolean;
  },
): Promise<{ ok: boolean; stage?: 'persist' | 'live'; error?: unknown }> {
  try {
    await hooks.persist(toolScope);
  } catch (error) {
    return { ok: false, stage: 'persist', error };
  }
  if (!hooks.bridgeRunning) return { ok: true };
  try {
    await hooks.applyLive(toolScope);
    return { ok: true };
  } catch (error) {
    return { ok: false, stage: 'live', error };
  }
}
