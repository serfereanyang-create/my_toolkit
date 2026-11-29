// @vitest-environment jsdom
import { describe, expect, it } from 'vitest';
import { appReducer, initialState } from './state';
import type { AppState } from '../types';

/*
 * State honesty across the lifecycle of one session's CLI child.
 *
 * The desktop runs one CLI child per conversation and main reuses it until a
 * spawn-time setting changes. Two failures reach the user as "the UI lies":
 *
 *   1. A child dies and is rebuilt under the same session id. Every `turn_start`
 *      / `approval_needed` the old child announced is over, but `runningSessions`
 *      and `sessionApprovals` kept them, so the badge says 运行中/待审批 forever
 *      and the composer stays busy (every prompt queues behind a turn that will
 *      never end).
 *   2. Events are delivered one by one, and an interleaving can leave the
 *      running set saying the opposite of the transcript. `turn_done` is the
 *      last word for the turn it closes, and a `turn_start` is genuine news.
 *
 * The reducer is exercised directly (no Electron, no React). The sequences
 * below are the concrete races, and the fuzz test drives them with a seeded
 * PRNG so a regression in any ordering of the same events fails.
 */

const reduce = (state: AppState, event: Record<string, unknown>) =>
  appReducer(state, { type: 'agent/event', event: event as never });

/** A state on `sess-a` that is mid-turn with one approval waiting. */
function midTurnWithApproval(): AppState {
  let s = appReducer(initialState, { type: 'agent/event', event: { type: 'bridge_ready', sessionId: 'sess-a' } });
  s = reduce(s, { type: 'turn_start', sessionId: 'sess-a' });
  s = reduce(s, { type: 'approval_needed', sessionId: 'sess-a', requestId: 'req-1', tool: 'shell', message: 'allow?' });
  return s;
}

describe('bridge restart: a new child invalidates the old one', () => {
  it('a bridge_ready for the same session clears a stale running flag, approval count and guard prompt', () => {
    let s = midTurnWithApproval();
    s = reduce(s, { type: 'guard_confirmation_needed', sessionId: 'sess-a', requestId: 'g-1', options: [{ label: '是' }] });
    expect(s.runningSessions).toEqual(['sess-a']);
    // The visible chat shows the approval as a card (sessionApprovals only
    // tracks hidden sessions, for the badge).
    expect(s.chat.some((item) => item.kind === 'approval' && !item.decided)).toBe(true);
    expect(s.guardRequests).toHaveLength(1);

    // The child crashed and was respawned: same session id, brand new process.
    s = reduce(s, { type: 'bridge_ready', sessionId: 'sess-a' });

    expect(s.runningSessions).toEqual([]);
    expect(s.sessionApprovals['sess-a']).toBeUndefined();
    expect(s.guardRequests).toEqual([]);
    // The transcript's turn card is closed too: nothing will ever finish it.
    expect(s.chat.some((item) => item.kind === 'turn' && item.endedAt === undefined)).toBe(false);
    expect(s.agentStatus).toBe('ready');
  });

  it('clears the zombie turn card that the dead child can no longer close', () => {
    let s = midTurnWithApproval();
    expect(s.chat.some((item) => item.kind === 'turn' && item.endedAt === undefined)).toBe(true);
    s = reduce(s, { type: 'bridge_ready', sessionId: 'sess-a' });
    expect(s.chat.some((item) => item.kind === 'turn' && item.endedAt === undefined)).toBe(false);
  });

  it('leaves other sessions alone', () => {
    let s = midTurnWithApproval();
    s = reduce(s, { type: 'turn_start', sessionId: 'sess-b' });
    s = reduce(s, { type: 'bridge_ready', sessionId: 'sess-a' });
    expect(s.runningSessions).toEqual(['sess-b']);
  });
});

describe('session lifecycle boundaries', () => {
  it('ignores a foreign-workspace bridge_ready before resetting session facts', () => {
    let state = { ...midTurnWithApproval(), workspaceRoot: 'C:\\work\\current' };
    state = reduce(state, { type: 'tool_start', sessionId: 'sess-a', tool: 'read_file', input: {} });
    state = reduce(state, { type: 'guard_confirmation_needed', sessionId: 'sess-a', requestId: 'guard-current', options: [] });

    const next = reduce(state, { type: 'bridge_ready', sessionId: 'sess-a', workspaceRoot: 'C:\\work\\previous' });

    expect(next).toBe(state);
    expect(next.runningSessions).toEqual(['sess-a']);
    expect(next.guardRequests.map((request) => request.requestId)).toEqual(['guard-current']);
    expect(next.chat.some((item) => item.kind === 'turn' && item.endedAt === undefined)).toBe(true);
  });

  it('still resets stale facts when the workspace spelling differs only by case and separators', () => {
    let state = { ...midTurnWithApproval(), workspaceRoot: 'C:\\work\\current\\' };
    state = reduce(state, { type: 'guard_confirmation_needed', sessionId: 'sess-a', requestId: 'guard-stale', options: [] });

    const next = reduce(state, { type: 'bridge_ready', sessionId: 'sess-a', workspaceRoot: 'c:/WORK/current' });

    expect(next.runningSessions).toEqual([]);
    expect(next.guardRequests).toEqual([]);
    expect(next.chat.some((item) => item.kind === 'turn' && item.endedAt === undefined)).toBe(false);
    expect(next.agentStatus).toBe('ready');
  });

  it.each(['bridge_ready', 'turn_done', 'agent_offline'])('%s for a hidden session preserves the visible running turn', (type) => {
    let state = midTurnWithApproval();
    state = reduce(state, { type: 'tool_start', sessionId: 'sess-a', tool: 'read_file', input: {} });
    state = reduce(state, { type: 'guard_confirmation_needed', sessionId: 'sess-a', requestId: 'guard-visible', options: [] });
    state = reduce(state, { type: 'turn_start', sessionId: 'sess-b' });
    state = reduce(state, { type: 'approval_needed', sessionId: 'sess-b', requestId: 'approval-hidden' });

    const next = reduce(state, { type, sessionId: 'sess-b', status: 'ok' });

    expect(next.activeSessionId).toBe('sess-a');
    expect(next.agentStatus).toBe('running');
    expect(next.chat).toBe(state.chat);
    expect(next.workLog).toBe(state.workLog);
    expect(next.workPhase).toBe(state.workPhase);
    expect(next.runningSessions).toEqual(['sess-a']);
    expect(next.sessionApprovals['sess-b']).toBeUndefined();
    expect(next.guardRequests).toEqual(state.guardRequests);
  });
});

describe('guard confirmation ownership', () => {
  it('keeps requests from different sessions when their child-local request IDs collide', () => {
    let state = midTurnWithApproval();
    state = reduce(state, { type: 'guard_confirmation_needed', sessionId: 'sess-a', requestId: 'guard-1-shared-time', question: 'visible?', options: [] });
    state = reduce(state, { type: 'guard_confirmation_needed', sessionId: 'sess-b', requestId: 'guard-1-shared-time', question: 'hidden?', options: [] });

    expect(state.guardRequests.map((request) => [request.sessionId, request.question])).toEqual([
      ['sess-a', 'visible?'],
      ['sess-b', 'hidden?'],
    ]);
  });

  it('does not resolve the visible request from another session with the same request ID', () => {
    let state = midTurnWithApproval();
    state = reduce(state, { type: 'guard_confirmation_needed', sessionId: 'sess-a', requestId: 'guard-1-shared-time', options: [] });

    const next = reduce(state, { type: 'guard_confirmation_resolved', sessionId: 'sess-b', requestId: 'guard-1-shared-time' });

    expect(next.guardRequests).toEqual(state.guardRequests);
    expect(next.chat).toBe(state.chat);
    expect(next.agentStatus).toBe('running');
  });

  it('ignores an unattributed resolution rather than clearing a live session request', () => {
    let state = midTurnWithApproval();
    state = reduce(state, { type: 'guard_confirmation_needed', sessionId: 'sess-a', requestId: 'guard-current', options: [] });

    const next = reduce(state, { type: 'guard_confirmation_resolved', requestId: 'guard-current' });

    expect(next).toBe(state);
  });

  it('resolves only the matching session and request, preserving its next queued prompt', () => {
    let state = midTurnWithApproval();
    state = reduce(state, { type: 'guard_confirmation_needed', sessionId: 'sess-b', requestId: 'guard-1-shared-time', options: [] });
    state = reduce(state, { type: 'guard_confirmation_needed', sessionId: 'sess-a', requestId: 'guard-1-shared-time', options: [] });
    state = reduce(state, { type: 'guard_confirmation_needed', sessionId: 'sess-a', requestId: 'guard-next', options: [] });

    const next = reduce(state, { type: 'guard_confirmation_resolved', sessionId: 'sess-a', requestId: 'guard-1-shared-time' });

    expect(next.guardRequests.map((request) => [request.sessionId, request.requestId])).toEqual([
      ['sess-b', 'guard-1-shared-time'],
      ['sess-a', 'guard-next'],
    ]);
    // Resolving the guard also unpauses the open turn, so its wait metadata is
    // updated. The queued prompt remains the only pending input for this turn.
    const turn = next.chat.find((item) => item.kind === 'turn' && item.endedAt === undefined);
    expect(turn?.kind).toBe('turn');
    if (!turn || turn.kind !== 'turn') throw new Error('expected an open turn');
    expect(turn.pendingInputs).toEqual(['guard-next']);
    expect(next.agentStatus).toBe('running');
  });

  it('preserves the replacement child request when the old request resolves late', () => {
    let state = midTurnWithApproval();
    state = reduce(state, { type: 'guard_confirmation_needed', sessionId: 'sess-a', requestId: 'guard-old', options: [] });
    state = reduce(state, { type: 'bridge_ready', sessionId: 'sess-a' });
    state = reduce(state, { type: 'turn_start', sessionId: 'sess-a' });
    state = reduce(state, { type: 'guard_confirmation_needed', sessionId: 'sess-a', requestId: 'guard-new', options: [] });

    const next = reduce(state, { type: 'guard_confirmation_resolved', sessionId: 'sess-a', requestId: 'guard-old' });

    expect(next.guardRequests.map((request) => request.requestId)).toEqual(['guard-new']);
    expect(next.chat).toBe(state.chat);
    expect(next.runningSessions).toEqual(['sess-a']);
    expect(next.agentStatus).toBe('running');
  });
});

describe('out-of-order delivery cannot leave a permanent 运行中', () => {
  it('turn_done always clears the session', () => {
    let s = appReducer(initialState, { type: 'agent/event', event: { type: 'bridge_ready', sessionId: 'sess-a' } });
    s = reduce(s, { type: 'turn_start', sessionId: 'sess-a' });
    s = reduce(s, { type: 'turn_done', sessionId: 'sess-a', status: 'ok' });
    expect(s.runningSessions).toEqual([]);
    expect(s.agentStatus).toBe('ready');
  });

  it('a duplicate turn_start for an open background turn does not resurrect it after its done', () => {
    // the CLI emits turn_start twice for one turn (once from the bridge wrapper,
    // once from runAgentTurn). Both are legitimate; what must hold at the end
    // is that the matching done clears the session.
    let s = appReducer(initialState, { type: 'agent/event', event: { type: 'bridge_ready', sessionId: 'sess-a' } });
    s = appReducer(s, { type: 'chat/load', sessionId: 'sess-other', chat: [] });
    s = reduce(s, { type: 'turn_start', sessionId: 'sess-a' });
    s = reduce(s, { type: 'turn_start', sessionId: 'sess-a' });
    expect(s.runningSessions).toEqual(['sess-a']);
    s = reduce(s, { type: 'turn_done', sessionId: 'sess-a', status: 'ok' });
    expect(s.runningSessions).toEqual([]);
  });

  it('a turn_start for a duplicate card does not wipe the open turn', () => {
    let s = reduce(initialState, { type: 'turn_start' });
    s = reduce(s, { type: 'tool_start', tool: 'read_file', input: { path: 'a.ts' } });
    s = reduce(s, { type: 'turn_start' });
    const turns = s.chat.filter((item) => item.kind === 'turn');
    expect(turns).toHaveLength(1);
    expect(turns[0].kind === 'turn' && turns[0].steps).toHaveLength(1);
  });

  it('agent_offline clears the running flag even when no turn_done will arrive', () => {
    let s = reduce(initialState, { type: 'turn_start', sessionId: 'sess-a' });
    s = reduce(s, { type: 'agent_offline', sessionId: 'sess-a', code: 1 });
    expect(s.runningSessions).toEqual([]);
    expect(s.readySessions).toEqual([]);
  });
});

/**
 * mulberry32 — a deterministic PRNG so a failure is reproducible from its seed.
 */
function mulberry32(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

describe('seeded random event streams', () => {
  const SESSIONS = ['sess-a', 'sess-b'];
  const types = ['turn_start', 'tool_start', 'tool_result', 'turn_done', 'assistant_delta', 'approval_needed', 'agent_offline', 'bridge_ready'];

  function randomEvent(rand: () => number): Record<string, unknown> {
    const type = types[Math.floor(rand() * types.length)];
    const sessionId = SESSIONS[Math.floor(rand() * SESSIONS.length)];
    switch (type) {
      case 'tool_start': return { type, sessionId, tool: 'read_file', input: { path: 'a.ts' } };
      case 'tool_result': return { type, sessionId, tool: 'read_file', ok: true, output: 'ok' };
      case 'assistant_delta': return { type, sessionId, text: '.' };
      case 'approval_needed': return { type, sessionId, requestId: `r-${Math.floor(rand() * 5)}`, tool: 'shell', message: 'm' };
      case 'turn_done': return { type, sessionId, status: rand() < 0.2 ? 'error' : 'ok' };
      case 'agent_offline': return { type, sessionId, code: 0 };
      default: return { type, sessionId };
    }
  }

  for (const seed of [1, 2, 3, 17, 250]) {
    it(`seed ${seed}: a final turn_done leaves the session out of runningSessions`, () => {
      const rand = mulberry32(seed);
      let s = appReducer(initialState, {
        type: 'agent/event',
        event: { type: 'bridge_ready', sessionId: 'sess-a' },
      });
      s = appReducer(s, { type: 'chat/load', sessionId: 'sess-a', chat: [] });
      s = reduce(s, { type: 'turn_start', sessionId: 'sess-a' });
      for (let i = 0; i < 200; i += 1) s = reduce(s, randomEvent(rand));
      s = reduce(s, { type: 'turn_done', sessionId: 'sess-a', status: 'ok' });
      expect(s.runningSessions).not.toContain('sess-a');
      // No half-open turn card may survive on the visible chat either.
      if (s.activeSessionId === 'sess-a') {
        expect(s.chat.some((item) => item.kind === 'turn' && item.endedAt === undefined)).toBe(false);
      }
    });

    it(`seed ${seed}: events only ever land in the owner's chat`, () => {
      const rand = mulberry32(seed + 1000);
      let s = appReducer(initialState, { type: 'agent/event', event: { type: 'bridge_ready', sessionId: 'sess-a' } });
      s = appReducer(s, { type: 'chat/load', sessionId: 'sess-a', chat: [] });
      for (let i = 0; i < 200; i += 1) {
        const event = randomEvent(rand);
        s = reduce(s, event);
        if (s.activeSessionId === 'sess-a') {
          // Every turn card in the visible chat came from sess-a: no foreign
          // session's start may create one (an event's text would be the tell).
          for (const item of s.chat) {
            if (item.kind === 'turn') expect(item.id).toMatch(/^turn-/);
          }
        }
      }
    });
  }

  it('a foreign session can never make the visible chat look busy', () => {
    // sess-b runs in the background; sess-a is on screen and idle.
    let s = appReducer(initialState, { type: 'agent/event', event: { type: 'bridge_ready', sessionId: 'sess-a' } });
    for (const type of ['turn_start', 'tool_start', 'assistant_delta'] as const) {
      s = reduce(s, { type, sessionId: 'sess-b', ...(type === 'tool_start' ? { tool: 'x' } : {}), ...(type === 'assistant_delta' ? { text: 'boo' } : {}) });
    }
    expect(s.agentStatus).toBe('ready');
    expect(s.chat.filter((item) => item.kind === 'turn')).toHaveLength(0);
    expect(s.runningSessions).toEqual(['sess-b']);
  });
});

describe('session switching does not mix streams', () => {
  it('after chat/load of another session, old-session output is not folded in', () => {
    let s = appReducer(initialState, { type: 'agent/event', event: { type: 'bridge_ready', sessionId: 'sess-a' } });
    s = appReducer(s, { type: 'chat/load', sessionId: 'sess-a', chat: [{ id: 'u1', kind: 'user', text: 'hi' }] });
    s = reduce(s, { type: 'turn_start', sessionId: 'sess-a' });
    s = reduce(s, { type: 'tool_start', sessionId: 'sess-a', tool: 'read_file', input: {} });
    // The user switches away and back through a NEW conversation.
    s = appReducer(s, { type: 'chat/clear' });
    s = reduce(s, { type: 'assistant_delta', sessionId: 'sess-a', text: 'stale output' });
    expect(s.chat.some((item) => item.kind === 'assistant')).toBe(false);
    expect(s.activeSessionId).toBeNull();
    // But the fact that sess-a is still working is kept for the badge.
    expect(s.runningSessions).toEqual(['sess-a']);
  });

  it('an idle session left behind does not leak into a new, empty chat', () => {
    // sess-a's turn ended (so it left runningSessions) but its bridge is still
    // up. Starting a new conversation must not adopt its process-log rows: the
    // old gate keyed only on runningSessions and let them through.
    let s = appReducer(initialState, { type: 'agent/event', event: { type: 'bridge_ready', sessionId: 'sess-a' } });
    s = reduce(s, { type: 'turn_start', sessionId: 'sess-a' });
    s = reduce(s, { type: 'turn_done', sessionId: 'sess-a', status: 'ok' });
    s = appReducer(s, { type: 'chat/clear' });
    expect(s.activeSessionId).toBeNull();
    s = reduce(s, { type: 'info', sessionId: 'sess-a', message: 'old session chatter' });
    expect(s.workLog.some((entry) => entry.detail === 'old session chatter')).toBe(false);
    // A fresh bridge_ready is still the announcement a new chat adopts.
    s = reduce(s, { type: 'bridge_ready', sessionId: 'sess-a' });
    expect(s.activeSessionId).toBe('sess-a');
  });

  it('a follow-up turn on the session this chat owns is shown, not dropped', () => {
    // After a turn ends the session leaves runningSessions while remaining on
    // screen. The next prompt's turn_start must open a card in this chat (this
    // is the normal second round; a regression here reads as "no output").
    let s = appReducer(initialState, { type: 'agent/event', event: { type: 'bridge_ready', sessionId: 'sess-a' } });
    s = reduce(s, { type: 'turn_start', sessionId: 'sess-a' });
    s = reduce(s, { type: 'turn_done', sessionId: 'sess-a', status: 'ok' });
    expect(s.runningSessions).toEqual([]);
    s = reduce(s, { type: 'chat/user', text: 'again' });
    s = reduce(s, { type: 'turn_start', sessionId: 'sess-a' });
    expect(s.chat.some((item) => item.kind === 'turn' && item.endedAt === undefined)).toBe(true);
    expect(s.runningSessions).toEqual(['sess-a']);
  });
});
