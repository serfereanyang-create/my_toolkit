import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AgentEvent, AppState, ChatItem } from '../types';
import { activeTurnProgress, appReducer, initialState, MAX_COMPLETED_SESSION_SNAPSHOTS } from './state';
import { elapsedTurnMs, turnStatusLabel } from './workProgress';

type Turn = Extract<ChatItem, { kind: 'turn' }>;
const at = (ms: number) => vi.setSystemTime(ms);
const emit = (state: AppState, type: string, fields: Record<string, unknown> = {}) =>
  appReducer(state, { type: 'agent/event', event: { type, sessionId: 'a', ...fields } as AgentEvent });
const load = (state: AppState, sessionId: string) => appReducer(state, { type: 'chat/load', sessionId, chat: [] });
const turn = (state: Pick<AppState, 'chat'>): Turn => {
  const result = [...state.chat].reverse().find((item): item is Turn => item.kind === 'turn');
  if (!result) throw new Error('Expected a working turn');
  return result;
};
const start = () => emit(emit(load(initialState, 'a'), 'bridge_ready'), 'turn_start');
const decide = (state: AppState, requestId: string, sessionId?: string) =>
  appReducer(state, { type: 'approval/decided', requestId, decision: 'allow_once', sessionId });
const assistants = (state: Pick<AppState, 'chat'>) => state.chat.filter((item): item is Extract<ChatItem, { kind: 'assistant' }> => item.kind === 'assistant');

beforeEach(() => { vi.useFakeTimers(); at(0); });
afterEach(() => vi.useRealTimers());

describe('effective turn time and overlapping user waits', () => {
  it.each(['allow_once', 'allow_session', 'deny'] as const)('counts 2s work + 60s approval wait + 3s work as 5s (%s)', decision => {
    let state = emit(start(), 'tool_start', { tool: 'read_file' });
    at(2_000);
    state = emit(state, 'approval_needed', { requestId: 'r1' });
    at(62_000);
    expect(activeTurnProgress(state)?.elapsedMs).toBe(2_000);
    state = appReducer(state, { type: 'approval/decided', requestId: 'r1', decision });
    at(65_000);
    expect(activeTurnProgress(state)?.elapsedMs).toBe(5_000);
    state = emit(state, 'turn_done', { status: 'ok' });
    expect(turn(state)).toMatchObject({ endedAt: 65_000, pausedMs: 60_000, pendingApprovals: [], pendingInputs: [] });
    expect(turn(state).pausedAt).toBeUndefined();
    expect(elapsedTurnMs(turn(state), 999_000)).toBe(5_000);
  });

  it.each(['action', 'event'])('pauses for guard input and resumes on its %s', route => {
    let state = start();
    at(2_000);
    state = emit(state, 'guard_confirmation_needed', { requestId: 'g1', question: 'Which?', options: [] });
    at(62_000);
    expect(activeTurnProgress(state)?.elapsedMs).toBe(2_000);
    state = route === 'action'
      ? appReducer(state, { type: 'guard/decided', sessionId: 'a', requestId: 'g1' })
      : emit(state, 'guard_confirmation_resolved', { requestId: 'g1' });
    at(65_000);
    expect(activeTurnProgress(state)?.elapsedMs).toBe(5_000);
    expect(state.guardRequests).toEqual([]);
  });

  it('resumes only after all concurrent approvals and inputs resolve, including equal IDs', () => {
    let state = start();
    at(2_000);
    state = emit(state, 'approval_needed', { requestId: 'shared' });
    const originalPause = turn(state).pausedAt;
    at(3_000);
    state = emit(state, 'approval_needed', { requestId: 'shared' });
    state = emit(state, 'guard_confirmation_needed', { requestId: 'shared', options: [] });
    state = emit(state, 'guard_confirmation_needed', { requestId: 'shared', options: [] });
    at(4_000);
    state = emit(state, 'approval_needed', { requestId: 'second' });
    expect(state.chat.filter(item => item.kind === 'approval')).toHaveLength(2);
    expect(state.guardRequests).toHaveLength(1);
    expect(state.sessionApprovals.a).toBe(2);
    at(62_000);
    state = decide(state, 'shared');
    expect(turn(state).pausedAt).toBe(originalPause);
    expect(state.sessionApprovals.a).toBe(1);
    at(64_000);
    state = decide(state, 'second');
    expect(activeTurnProgress(state)?.elapsedMs).toBe(2_000);
    at(65_000);
    state = appReducer(state, { type: 'guard/decided', sessionId: 'a', requestId: 'shared' });
    const resumed = state;
    state = decide(state, 'shared');
    state = emit(state, 'approval_needed', { requestId: 'shared' });
    state = emit(state, 'guard_confirmation_resolved', { requestId: 'shared' });
    expect(state).toBe(resumed);
    expect(state.workLog.filter(entry => entry.phase === 'running')).toEqual([]);
    at(68_000);
    expect(activeTurnProgress(state)?.elapsedMs).toBe(5_000);
    expect(turn(state).pausedMs).toBe(63_000);
  });

  it('keeps the next guard queued when the first response resolves', () => {
    let state = start();
    at(2_000);
    state = emit(state, 'guard_confirmation_needed', { requestId: 'g1', options: [] });
    state = emit(state, 'guard_confirmation_needed', { requestId: 'g2', options: [] });
    at(62_000);
    state = emit(state, 'guard_confirmation_resolved', { requestId: 'g1' });
    expect(turn(state).pausedAt).toBe(2_000);
    expect(state.guardRequests.map(request => request.requestId)).toEqual(['g2']);
    state = emit(state, 'guard_confirmation_resolved', { requestId: 'g2' });
    at(65_000);
    expect(activeTurnProgress(state)?.elapsedMs).toBe(5_000);
  });

  it.each(['allow_once', 'allow_session', 'deny'] as const)('never pauses for automatic approval %s', autoDecision => {
    let state = start();
    at(2_000);
    state = emit(state, 'approval_needed', { requestId: 'auto', autoDecision });
    expect(turn(state).pausedAt).toBeUndefined();
    expect(state.sessionApprovals.a).toBeUndefined();
    at(65_000);
    expect(activeTurnProgress(state)?.elapsedMs).toBe(65_000);
  });

  it('does not let an automatic approval release a separate input wait', () => {
    let state = start();
    at(2_000);
    state = emit(state, 'guard_confirmation_needed', { requestId: 'g1', options: [] });
    state = emit(state, 'approval_needed', { requestId: 'auto', autoDecision: 'allow_once' });
    at(62_000);
    expect(activeTurnProgress(state)?.elapsedMs).toBe(2_000);
  });

  it('supports a pause at epoch zero and clamps ended, paused, and negative clocks', () => {
    expect(elapsedTurnMs({ startedAt: 0, pausedAt: 0 }, 60_000)).toBe(0);
    expect(elapsedTurnMs({ startedAt: 0, pausedAt: 2_000, endedAt: 62_000 }, 99_000)).toBe(2_000);
    expect(elapsedTurnMs({ startedAt: 0, pausedAt: 2_000, endedAt: 1_000 }, 99_000)).toBe(1_000);
    expect(elapsedTurnMs({ startedAt: 5_000, pausedMs: 50_000 }, 4_000)).toBe(0);
    let state = emit(start(), 'approval_needed', { requestId: 'at-zero' });
    at(60_000);
    state = decide(state, 'at-zero');
    expect(turn(state).pausedMs).toBe(60_000);
    expect(activeTurnProgress(state)?.elapsedMs).toBe(0);
  });
});

describe('one reducer across session views', () => {
  it('restores A/B views, elapsed time, pending requests and immutable references', () => {
    let state = emit(start(), 'tool_start', { tool: 'read_file' });
    at(2_000);
    state = emit(state, 'approval_needed', { requestId: 'a-approval', diff: { path: 'a.ts', originalContent: '', modifiedContent: 'x' } });
    const aChat = state.chat;
    const aLog = state.workLog;
    state = load(state, 'b');
    expect(state.sessionSnapshots.a.chat).toBe(aChat);
    expect(state.sessionSnapshots.a.workLog).toBe(aLog);
    state = emit(state, 'turn_start', { sessionId: 'b' });
    state = emit(state, 'assistant_delta', { sessionId: 'b', text: 'B tail' });
    const bChat = state.chat;
    const bLog = state.workLog;
    at(10_000);
    state = emit(state, 'tool_result', { tool: 'read_file', ok: true, output: 'A result' });
    state = emit(state, 'guard_confirmation_needed', { requestId: 'a-input', question: 'A?', options: [] });
    expect(state.chat).toBe(bChat);
    expect(state.workLog).toBe(bLog);
    at(62_000);
    state = decide(state, 'a-approval'); // An async approval action may arrive after switching away.
    expect(state.sessionSnapshots.a.chat.find(item => item.kind === 'turn' && item.pausedAt === 2_000)).toBeDefined();
    state = appReducer(state, { type: 'guard/decided', sessionId: 'a', requestId: 'a-input' });
    expect(state.chat).toBe(bChat);
    at(65_000);
    const snapshot = state.sessionSnapshots.a;
    state = load(state, 'a');
    state = appReducer(state, { type: 'agent/bind', sessionId: 'a' });
    state = emit(state, 'turn_start'); // App's running-session restoration announcement.
    expect(state.chat).toBe(snapshot.chat);
    expect(state.workLog).toBe(snapshot.workLog);
    expect(turn(state)).toMatchObject({ startedAt: 0, pausedMs: 60_000 });
    expect(activeTurnProgress(state)?.elapsedMs).toBe(5_000);
    expect(state.sessionSnapshots.b.chat).toBe(bChat);
    state = load(state, 'b');
    expect(state.chat).toBe(bChat);
    expect(state.workLog).toBe(bLog);
  });

  it('keeps colliding child request IDs and decisions isolated by session', () => {
    let state = emit(start(), 'approval_needed', { requestId: 'shared' });
    state = emit(state, 'guard_confirmation_needed', { requestId: 'shared', options: [] });
    state = emit(state, 'turn_start', { sessionId: 'b' });
    state = emit(state, 'approval_needed', { sessionId: 'b', requestId: 'shared' });
    state = emit(state, 'guard_confirmation_needed', { sessionId: 'b', requestId: 'shared', options: [] });
    at(60_000);
    const aChat = state.chat;
    state = decide(state, 'shared', 'b');
    state = appReducer(state, { type: 'guard/decided', requestId: 'shared', sessionId: 'b' });
    expect(state.chat).toBe(aChat);
    expect(turn(state).pausedAt).toBe(0);
    expect(state.sessionApprovals).toEqual({ a: 1 });
    expect(state.guardRequests.map(request => request.sessionId)).toEqual(['a']);
    state = load(state, 'b');
    expect(turn(state).pausedAt).toBeUndefined();
    expect(turn(state).pausedMs).toBe(60_000);
  });

  it('routes a delayed decision to its only pending owner instead of a historical decided card', () => {
    let state = decide(emit(start(), 'approval_needed', { requestId: 'shared' }), 'shared');
    state = emit(state, 'turn_start', { sessionId: 'b' });
    state = emit(state, 'approval_needed', { sessionId: 'b', requestId: 'shared' });
    at(60_000);
    const aChat = state.chat;
    state = decide(state, 'shared');
    expect(state.chat).toBe(aChat);
    expect(state.sessionApprovals.b).toBeUndefined();
    state = load(state, 'b');
    expect(turn(state).pausedMs).toBe(60_000);
    expect(turn(state).pausedAt).toBeUndefined();
  });

  it('uses the full reducer for explicitly background events from another session', () => {
    let state = start();
    const aChat = state.chat;
    state = emit(state, 'turn_start', { sessionId: 'b', background: true });
    state = emit(state, 'tool_start', { sessionId: 'b', background: true, tool: 'read_file' });
    at(2_000);
    state = emit(state, 'approval_needed', { sessionId: 'b', background: true, requestId: 'b-wait' });
    at(62_000);
    state = decide(state, 'b-wait', 'b');
    at(65_000);
    state = emit(state, 'assistant_delta', { sessionId: 'b', background: true, text: 'background tail' });
    state = emit(state, 'turn_done', { sessionId: 'b', background: true, status: 'ok' });
    expect(state.chat).toBe(aChat);
    state = load(state, 'b');
    expect(elapsedTurnMs(turn(state), 99_000)).toBe(5_000);
    expect(assistants(state)[0].text).toBe('background tail');
    expect(state.workPhase).toBe('done');
  });

  it('retains a background approval and tail through completion while the active view is unchanged', () => {
    let state = start();
    state = load(state, 'b');
    const bChat = state.chat;
    state = emit(state, 'approval_needed', { requestId: 'hidden' });
    state = load(state, 'a');
    expect(state.chat.some(item => item.kind === 'approval' && item.requestId === 'hidden' && !item.decided)).toBe(true);
    state = load(state, 'b');
    state = emit(state, 'assistant_delta', { text: 'A final without newline' });
    state = emit(state, 'turn_done', { status: 'error', reason: 'A failed' });
    expect(state.chat).toBe(bChat);
    expect(state.agentStatus).toBe('offline');
    state = load(state, 'a');
    expect(state.workPhase).toBe('failed');
    expect(assistants(state).map(item => item.text)).toEqual(['A final without newline']);
    expect(state.chat.some(item => item.kind === 'approval' && !item.decided)).toBe(false);
  });

  it('leaves a cleared view empty while its saved session keeps streaming', () => {
    let state = appReducer(start(), { type: 'chat/clear' });
    state = emit(state, 'assistant_delta', { text: 'hidden tail' });
    expect(state.activeSessionId).toBeNull();
    expect(state.chat).toEqual([]);
    state = load(state, 'a');
    expect(assistants(state)[0].text).toBe('hidden tail');
    expect(turn(state).startedAt).toBe(0);
  });

  it('bounds completed snapshots while retaining running and waiting sessions', () => {
    let state = start();
    state = emit(state, 'turn_start', { sessionId: 'waiting' });
    state = emit(state, 'approval_needed', { sessionId: 'waiting', requestId: 'r' });
    const aChat = state.chat;
    for (let i = 0; i < MAX_COMPLETED_SESSION_SNAPSHOTS + 5; i += 1) {
      state = emit(state, 'turn_start', { sessionId: `finished-${i}` });
      state = emit(state, 'turn_done', { sessionId: `finished-${i}`, status: 'ok' });
    }
    expect(Object.keys(state.sessionSnapshots).filter(id => id.startsWith('finished-'))).toHaveLength(MAX_COMPLETED_SESSION_SNAPSHOTS);
    expect(state.sessionSnapshots['finished-0']).toBeUndefined();
    expect(state.sessionSnapshots.waiting).toBeDefined();
    expect(state.sessionSnapshots.a.chat).toBe(aChat);
    expect(state.chat).toBe(aChat);
    const cache = state.sessionSnapshots;
    state = appReducer(state, { type: 'view/set', view: 'files' });
    expect(state.sessionSnapshots).toBe(cache);
  });

  it('clears snapshots on workspace change and ignores old-workspace events', () => {
    let state = appReducer(start(), { type: 'workspace/opened', root: 'C:/work/new' });
    expect(state.sessionSnapshots).toEqual({});
    expect(state.runningSessions).toEqual([]);
    expect(state.guardRequests).toEqual([]);
    expect(emit(state, 'turn_start', { workspaceRoot: 'C:/work/old' })).toBe(state);
  });
});

describe('error continuation and authoritative termination', () => {
  it.each(['error', 'offline', 'ok', 'cancelled', 'expected-offline'])('%s settles missing tool/thinking results without inventing success', ending => {
    let state = emit(start(), 'tool_start', { tool: 'read_file' });
    state = emit(state, 'tool_result', { tool: 'read_file', ok: true, output: 'confirmed result' });
    const completed = turn(state).steps[0];
    state = emit(state, 'thinking_start');
    state = emit(state, 'thinking_delta', { text: 'unfinished thought tail' });
    state = emit(state, 'tool_start', { tool: 'run_command' });
    state = emit(state, 'error', { message: 'recoverable error before termination' });
    expect(turn(state).steps.slice(1).every(step => step.status === 'running')).toBe(true);
    at(5_000);
    state = ending === 'offline' || ending === 'expected-offline'
      ? emit(state, 'agent_offline', { expected: ending === 'expected-offline' })
      : emit(state, 'turn_done', { status: ending });
    const closed = turn(state);
    expect(closed.steps[0]).toBe(completed);
    expect(closed.steps[0]).toMatchObject({ status: 'done', ok: true, output: 'confirmed result' });
    expect(closed.steps.some(step => step.status === 'running')).toBe(false);
    const interrupted = closed.steps.slice(1);
    for (const step of interrupted) {
      expect(step.incomplete).toBe(true);
      expect(step.ok).toBeUndefined();
      expect(step.output).toContain('无法确认该步骤是否完成');
    }
    expect(interrupted[0].output).toContain('unfinished thought tail');
    expect(interrupted[0].output).toContain('未收到思考结束事件');
    expect(interrupted[1].output).toContain('未收到工具结果');
    if (ending === 'error' || ending === 'offline') {
      expect(interrupted.every(step => step.status === 'failed')).toBe(true);
      expect(turnStatusLabel(closed.steps, false)).toBe('2 个步骤失败');
      expect(state.workPhase).toBe('failed');
    } else if (ending === 'cancelled' || ending === 'expected-offline') {
      expect(interrupted.every(step => step.cancelled && step.status === 'done')).toBe(true);
      expect(turnStatusLabel(closed.steps, false, closed.cancelled)).toBe('已停止');
    } else {
      expect(interrupted.every(step => step.status === 'done' && !step.cancelled)).toBe(true);
      expect(turnStatusLabel(closed.steps, false)).toBe('2 个步骤未返回结果');
    }
  });

  it('settles unfinished background steps in the saved view without changing the active chat', () => {
    let state = start();
    const aChat = state.chat;
    state = emit(state, 'turn_start', { sessionId: 'b' });
    state = emit(state, 'tool_start', { sessionId: 'b', tool: 'read_file' });
    state = emit(state, 'turn_done', { sessionId: 'b', status: 'ok' });
    expect(state.chat).toBe(aChat);
    state = load(state, 'b');
    expect(turn(state).steps[0]).toMatchObject({ status: 'done', incomplete: true });
    expect(turn(state).steps[0].ok).toBeUndefined();
    expect(turnStatusLabel(turn(state).steps, false)).toBe('1 个步骤未返回结果');
  });

  it('keeps the same turn and live segment through a recoverable error until real completion', () => {
    let state = emit(start(), 'tool_start', { tool: 'read_file' });
    state = emit(state, 'assistant_delta', { text: 'partial' });
    const turnId = turn(state).id;
    at(2_000);
    state = emit(state, 'error', { message: 'temporary provider failure' });
    expect(state.agentStatus).toBe('running');
    expect(turn(state).endedAt).toBeUndefined();
    expect(state.workPhase).not.toBe('failed');
    state = emit(state, 'assistant_delta', { text: ' continued tail' });
    expect(assistants(state)).toHaveLength(1);
    state = emit(state, 'tool_result', { tool: 'read_file', ok: true, output: 'ok' });
    at(5_000);
    expect(activeTurnProgress(state)?.elapsedMs).toBe(5_000);
    state = emit(state, 'turn_done', { status: 'error', reason: 'final failure' });
    expect(turn(state)).toMatchObject({ id: turnId, endedAt: 5_000 });
    expect(state.workPhase).toBe('failed');
    expect(activeTurnProgress(state)).toBeNull();
    expect(assistants(state)[0]).toMatchObject({ text: 'partial continued tail' });
    state = emit(state, 'agent_offline', { expected: true });
    expect(state.workPhase).toBe('failed');
  });

  it.each(['ok', 'error', 'cancelled', 'offline', 'restart'])('%s closes all waits, freezes time and flushes the tail', ending => {
    let state = emit(start(), 'tool_start', { tool: 'read_file' });
    at(2_000);
    state = emit(state, 'approval_needed', { requestId: 'r', diff: { path: 'x', originalContent: '', modifiedContent: 'x' } });
    state = emit(state, 'guard_confirmation_needed', { requestId: 'g', options: [] });
    state = emit(state, 'assistant_delta', { text: 'tail without newline' });
    at(62_000);
    state = ending === 'offline' ? emit(state, 'agent_offline', { code: 1 })
      : ending === 'restart' ? emit(state, 'bridge_ready')
      : emit(state, 'turn_done', { status: ending });
    expect(turn(state).endedAt).toBe(62_000);
    expect(elapsedTurnMs(turn(state), 999_000)).toBe(2_000);
    expect(turn(state).pausedAt).toBeUndefined();
    expect(turn(state).pendingApprovals).toEqual([]);
    expect(turn(state).pendingInputs).toEqual([]);
    expect(state.guardRequests).toEqual([]);
    expect(state.sessionApprovals.a).toBeUndefined();
    expect(state.pendingDiffs).toEqual([]);
    expect(state.chat.some(item => item.kind === 'approval' && !item.decided)).toBe(false);
    expect(assistants(state).some(item => item.id === 'assistant-live')).toBe(false);
    expect(assistants(state)[0].text).toContain('tail without newline');
    expect(state.workLog.some(entry => entry.phase === 'running')).toBe(false);
    if (ending === 'error' || ending === 'offline') expect(state.workPhase).toBe('failed');
    const ended = state;
    expect(decide(state, 'r')).toBe(ended);
    expect(emit(state, 'guard_confirmation_resolved', { requestId: 'g' })).toBe(ended);
  });
});

describe('assistant segment boundaries and final unterminated lines', () => {
  it('flushes at tool boundaries with unique stable IDs even in the same millisecond', () => {
    let state = emit(start(), 'assistant_delta', { text: 'first tail' });
    state = emit(state, 'tool_start', { tool: 'read_file' });
    const firstId = assistants(state)[0].id;
    expect(firstId).not.toBe('assistant-live');
    state = emit(state, 'assistant_message', { text: 'first tail' });
    expect(assistants(state)).toHaveLength(1);
    state = emit(state, 'assistant_delta', { text: 'second\nlast line' });
    state = emit(state, 'tool_start', { tool: 'read_file' });
    state = emit(state, 'assistant_delta', { text: 'final tail' });
    state = emit(state, 'turn_done', { status: 'ok' });
    const replies = assistants(state);
    expect(replies.map(item => item.text)).toEqual(['first tail', 'second\nlast line', 'final tail']);
    expect(replies[0].id).toBe(firstId);
    expect(replies.some(item => item.id === 'assistant-live')).toBe(false);
    expect(new Set(state.chat.map(item => item.id)).size).toBe(state.chat.length);
  });

  it('keeps a pure-chat turn open through an error, then retains its final tail without a work card', () => {
    let state = emit(start(), 'assistant_delta', { text: 'line\nunterminated tail' });
    state = emit(state, 'error', { message: 'retrying' });
    expect(turn(state).endedAt).toBeUndefined();
    state = emit(state, 'assistant_delta', { text: ' continued' });
    state = emit(state, 'turn_done', { status: 'ok' });
    expect(state.chat.some(item => item.kind === 'turn')).toBe(false);
    expect(assistants(state)).toHaveLength(1);
    expect(assistants(state)[0].text).toBe('line\nunterminated tail continued');
    const id = assistants(state)[0].id;
    state = emit(state, 'assistant_message', { text: 'line\nunterminated tail continued' });
    expect(assistants(state)).toHaveLength(1);
    expect(assistants(state)[0].id).toBe(id);
    expect(state.agentStatus).toBe('ready');
  });

  it('preserves empty-final streamed text and distinct identical answers in separate turns', () => {
    let state = emit(start(), 'assistant_delta', { text: 'same answer' });
    state = emit(state, 'assistant_message', { text: '' });
    state = emit(state, 'turn_done', { status: 'ok' });
    state = emit(state, 'turn_start');
    state = emit(state, 'assistant_message', { text: 'same answer' });
    state = emit(state, 'turn_done', { status: 'ok' });
    expect(assistants(state).map(item => item.text)).toEqual(['same answer', 'same answer']);
    expect(new Set(assistants(state).map(item => item.id)).size).toBe(2);
  });
});
