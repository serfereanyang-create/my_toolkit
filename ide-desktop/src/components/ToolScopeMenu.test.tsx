// @vitest-environment jsdom
import { afterEach, describe, expect, it, beforeEach } from 'vitest';
import { createElement } from 'react';
import { act } from 'react-dom/test-utils';
import { createRoot, type Root } from 'react-dom/client';
import { ToolScopeMenu } from './ToolScopeMenu';
import {
  applyToolScopeChange,
  resetToolScopeResolutions,
  recordToolScopeResolution,
  showsToolScopeNote,
  toolScopeNote,
  TOOL_SCOPE_RESOLVED_EVENT,
  isToolScopeReason,
  parseToolScopeEvent,
  type ToolScopeResolution,
} from '../lib/toolScope';
import type { ResolvedToolScope, ToolScope } from '../types';

/*
 * The picker has to answer "what is the agent actually allowed to do", not
 * "what did I click". Two behaviours are pinned here:
 *
 *   - the note is shown exactly when the resolved value differs from something
 *     the picker label implies (picked `auto`, or an explicit pick widened by
 *     the session floor);
 *   - the note text names the resolved scope, for all 4 picks × 3 resolved
 *     values × both "same as picked" outcomes.
 *
 * jsdom is already in node_modules (App.silent-failure.test.tsx uses it) and
 * selected per-file with the pragma above, so no new dependency and no change
 * to the node-default vitest config.
 */
const SESSION = 'sess_scope_menu';

function resolution(effective: ResolvedToolScope, requested: ToolScope = 'auto'): ToolScopeResolution {
  return {
    sessionId: SESSION,
    effective,
    requested,
    resolution: requested === 'auto' ? 'auto' : 'explicit',
    reason: requested === 'auto' ? 'complexity' : 'explicit',
    at: 1,
  };
}

let container: HTMLDivElement;
let root: Root;

/** Record an event the way App's bridge listener does (inside act). */
function announce(value: ToolScopeResolution) {
  act(() => { recordToolScopeResolution(value); });
}

beforeEach(() => {
  resetToolScopeResolutions();
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  (globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

function render(value: ToolScope, sessionId: string | null = SESSION) {
  act(() => {
    root.render(createElement(ToolScopeMenu, { value, sessionId, onPick: () => {}, onClose: () => {} }));
  });
  return container;
}

function noteText(): string | null {
  const node = container.querySelector<HTMLElement>('[data-tool-scope-note="effective"]');
  return node?.textContent ?? null;
}

const SCOPES: ToolScope[] = ['auto', 'compact', 'standard', 'full'];
const RESOLVED: ResolvedToolScope[] = ['compact', 'standard', 'full'];
const LABEL: Record<ResolvedToolScope, string> = { compact: '精简', standard: '标准', full: '完整' };

describe('ToolScopeMenu effective-scope note', () => {
  it('shows every pick × resolved value in the combination the rule predicts', () => {
    for (const picked of SCOPES) {
      for (const effective of RESOLVED) {
        act(() => resetToolScopeResolutions());
        announce(resolution(effective));
        render(picked);
        const text = noteText();
        const expected = showsToolScopeNote(picked, effective);
        expect(expected, `rule for ${picked}/${effective}`).toBe(picked === 'auto' || effective !== picked);
        if (expected) {
          expect(text, `${picked}/${effective} must show a note`).not.toBeNull();
          // "当前：精简（…）" — the scope name is the part the user acts on.
          expect(text).toContain(LABEL[effective]);
        } else {
          expect(text, `${picked}/${effective} must not show a note`).toBeNull();
        }
      }
    }
  });

  it('names the mechanism for auto and for a floor-widened explicit pick', () => {
    announce(resolution('full', 'auto'));
    render('auto');
    expect(noteText()).toContain('当前：完整');
    expect(noteText()).toContain('只增不减');

    act(() => resetToolScopeResolutions());
    announce(resolution('full', 'standard'));
    render('standard');
    expect(noteText()).toContain('当前：完整');
    expect(noteText()).toContain('放宽');
  });

  it('shows nothing before the first event arrives', () => {
    render('auto');
    expect(noteText()).toBeNull();
    render('full');
    expect(noteText()).toBeNull();
  });

  it('ignores a resolution that belongs to another session', () => {
    // The session on screen has no event of its own; a background session's
    // value must not leak into this menu.
    act(() => resetToolScopeResolutions());
    announce({ ...resolution('full'), sessionId: 'sess_other' });
    render('auto', SESSION);
    expect(noteText()).toBeNull();
  });

  it('updates when the CLI announces a new effective scope', () => {
    announce(resolution('compact'));
    render('auto');
    expect(noteText()).toContain('当前：精简');
    announce(resolution('full'));
    expect(noteText()).toContain('当前：完整');
  });

  it('copy matches the resolver: board, reasoning and widen-only are named', () => {
    render('auto');
    const menu = container.textContent ?? '';
    expect(menu).toContain('任务难度');
    expect(menu).toContain('任务板');
    expect(menu).toContain('推理强度');
    expect(menu).toContain('只增不减');
  });
});

describe('toolScopeNote is deterministic with generated inputs', () => {
  /** mulberry32, same generator as the CLI protocol test. */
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

  it('shows a note iff picked is auto or the effective value differs (200 seeded cases)', () => {
    const random = mulberry32(0x5eed_0006);
    const requests: ToolScope[] = ['auto', 'compact', 'standard', 'full'];
    for (let i = 0; i < 200; i += 1) {
      const picked = requests[Math.floor(random() * requests.length)];
      const effective = RESOLVED[Math.floor(random() * RESOLVED.length)];
      const requested = random() < 0.5 ? picked : effective;
      const value = resolution(effective, requested);
      const expected = picked === 'auto' || effective !== picked;
      expect(showsToolScopeNote(picked, effective), `case ${i}: ${picked} -> ${effective}`).toBe(expected);
      expect(toolScopeNote(picked, value) !== null, `case ${i}: ${picked} -> ${effective}`).toBe(expected);
      if (expected) expect(toolScopeNote(picked, value)).toContain(LABEL[effective]);
    }
  });
});

describe('the event type string is the one the CLI sends', () => {
  it('is tool_scope_resolved', () => {
    expect(TOOL_SCOPE_RESOLVED_EVENT).toBe('tool_scope_resolved');
  });
});

describe('applyToolScopeChange state-source policy', () => {
  const noop = async () => undefined;

  it('persists before touching the live bridge', async () => {
    const calls: string[] = [];
    const outcome = await applyToolScopeChange('standard', {
      persist: async () => { calls.push('persist'); },
      applyLive: async () => { calls.push('live'); },
      bridgeRunning: true,
    });
    expect(outcome.ok).toBe(true);
    expect(calls).toEqual(['persist', 'live']);
  });

  it('does not touch the bridge when persisting fails', async () => {
    const calls: string[] = [];
    const outcome = await applyToolScopeChange('full', {
      persist: async () => { calls.push('persist'); throw new Error('disk full'); },
      applyLive: async () => { calls.push('live'); },
      bridgeRunning: true,
    });
    expect(outcome).toEqual({ ok: false, stage: 'persist', error: expect.any(Error) });
    expect(calls).toEqual(['persist']);
  });

  it('reports a live failure but keeps the persisted value', async () => {
    const outcome = await applyToolScopeChange('compact', {
      persist: noop,
      applyLive: async () => { throw new Error('bridge gone'); },
      bridgeRunning: true,
    });
    expect(outcome.ok).toBe(false);
    expect(outcome.stage).toBe('live');
    expect((outcome.error as Error).message).toBe('bridge gone');
  });

  it('skips the bridge when none is running (the next spawn reads settings)', async () => {
    let live = false;
    const outcome = await applyToolScopeChange('auto', {
      persist: noop,
      applyLive: async () => { live = true; },
      bridgeRunning: false,
    });
    expect(outcome).toEqual({ ok: true });
    expect(live).toBe(false);
  });
});

describe('the event carries the reason, and the note names it', () => {
  const base = { type: 'tool_scope_resolved' as const, sessionId: SESSION, at: 7 };

  it('parses every reason the CLI can send', () => {
    const reasons = ['explicit', 'task-board', 'reasoning', 'complexity', 'floor'] as const;
    for (const reason of reasons) {
      const parsed = parseToolScopeEvent({ ...base, toolScope: 'full', requested: 'auto', resolution: 'auto', reason } as never);
      expect(parsed?.reason, reason).toBe(reason);
    }
  });

  it('substitutes a coarse reason for a CLI that predates the field', () => {
    // An old child process must not blank the menu; the note falls back to the
    // generic "resolved for this turn" wording rather than inventing a cause.
    const auto = parseToolScopeEvent({ ...base, toolScope: 'standard', requested: 'auto', resolution: 'auto' } as never);
    expect(auto?.reason).toBe('complexity');
    expect(auto?.effective).toBe('standard');

    const explicit = parseToolScopeEvent({ ...base, toolScope: 'full', requested: 'full', resolution: 'explicit' } as never);
    expect(explicit?.reason).toBe('explicit');
  });

  it('rejects a garbage reason value instead of showing it', () => {
    const parsed = parseToolScopeEvent({ ...base, toolScope: 'full', requested: 'auto', resolution: 'auto', reason: 'because' } as never);
    expect(parsed?.reason).toBe('complexity');
    expect(isToolScopeReason('because')).toBe(false);
    expect(isToolScopeReason('floor')).toBe(true);
  });

  it('never crashes on an unknown scope even when the reason is valid', () => {
    const parsed = parseToolScopeEvent({ ...base, toolScope: 'readonly', requested: 'auto', resolution: 'auto', reason: 'floor' } as never);
    expect(parsed).toBeNull();
  });

  it('the auto note names the cause the CLI reported', () => {
    const cases: Array<[ToolScopeResolution['reason'], string]> = [
      ['task-board', '任务需要任务板'],
      ['reasoning', '推理强度较高'],
      ['floor', '沿用本会话此前更宽的档位'],
      ['complexity', '按任务大小自动解析'],
    ];
    for (const [reason, copy] of cases) {
      act(() => resetToolScopeResolutions());
      announce({ ...resolution('full'), reason });
      render('auto');
      expect(noteText(), reason).toContain('当前：完整');
      expect(noteText(), reason).toContain(copy);
      act(() => root.unmount());
      container.innerHTML = '';
      root = createRoot(container);
    }
  });

  it('a reason change alone re-renders the note', () => {
    // Same effective scope, different cause: the dedupe must not swallow it,
    // or the note would keep claiming "the session widened" after a fresh
    // auto resolution started explaining it by task size.
    announce({ ...resolution('full'), reason: 'floor' });
    render('auto');
    expect(noteText()).toContain('沿用本会话此前更宽的档位');
    announce({ ...resolution('full'), reason: 'task-board' });
    expect(noteText()).toContain('任务需要任务板');
  });
});
