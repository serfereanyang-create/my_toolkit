import { describe, expect, it } from 'vitest';
import {
  filterCommands,
  matchesQuery,
  moveIndex,
  pageStep,
  resolveKey,
  type SlashKeyAction,
  type SlashKeyState,
} from './slashMenuKeyboard';

/** Deterministic PRNG (mulberry32). The menu's rules are small and the input
 *  space is small, so the randomized cases exist to catch *combinations* a
 *  hand-written table would miss — e.g. Home on an empty list, PageUp from
 *  index 0 of a 1-row list, Escape with a filter applied. A fixed seed keeps a
 *  failure reproducible. */
function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const KEYS = [
  'ArrowDown', 'ArrowUp', 'PageDown', 'PageUp', 'Home', 'End',
  'Enter', 'Escape', 'Tab', 'ArrowLeft', 'ArrowRight', 'a', 'Backspace',
] as const;

describe('resolveKey — the rules the menu got wrong', () => {
  const base: SlashKeyState = { key: 'ArrowDown', index: 0, length: 10, pageSize: 5 };

  it('never intercepts Tab (the focus trap owns it)', () => {
    // The old handler re-purposed Tab as page-down on the panel element, so a
    // keyboard user could never leave the dialog.
    expect(resolveKey({ ...base, key: 'Tab' })).toEqual({ type: 'pass' });
  });

  it('never intercepts ArrowLeft / ArrowRight (caret movement in the search box)', () => {
    // The old handler jumped five rows on ←/→, which is also what made editing
    // a filter string impossible with the arrow keys.
    expect(resolveKey({ ...base, key: 'ArrowLeft' })).toEqual({ type: 'pass' });
    expect(resolveKey({ ...base, key: 'ArrowRight' })).toEqual({ type: 'pass' });
  });

  it('closes on the first Escape, filter or not', () => {
    // The hint bar says "Esc 关闭"; the old code cleared the filter first.
    expect(resolveKey({ ...base, key: 'Escape' })).toEqual({ type: 'close' });
  });

  it('moves by viewport rows, not a hardcoded 5, on PageDown / PageUp', () => {
    expect(resolveKey({ ...base, key: 'PageDown', pageSize: 3 }))
      .toEqual({ type: 'move', index: 3 });
    expect(resolveKey({ ...base, key: 'PageUp', index: 9, pageSize: 3 }))
      .toEqual({ type: 'move', index: 6 });
    // A page taller than the list lands on the last row, not past it.
    expect(resolveKey({ ...base, key: 'PageDown', pageSize: 12 }))
      .toEqual({ type: 'move', index: 9 });
  });

  it('moves to the ends on Home / End', () => {
    expect(resolveKey({ ...base, key: 'End', index: 2 })).toEqual({ type: 'move', index: 9 });
    expect(resolveKey({ ...base, key: 'Home', index: 7 })).toEqual({ type: 'move', index: 0 });
  });

  it('picks only when there is something to pick', () => {
    expect(resolveKey({ ...base, key: 'Enter', index: 3 })).toEqual({ type: 'pick', index: 3 });
    expect(resolveKey({ ...base, key: 'Enter', length: 0, index: 0 }))
      .toEqual({ type: 'pass' });
  });

  it('does not wrap the highlight at either end', () => {
    // Wrapping hides whether you are at the first or the last row.
    expect(resolveKey({ ...base, key: 'ArrowUp', index: 0 })).toEqual({ type: 'move', index: 0 });
    expect(resolveKey({ ...base, key: 'ArrowDown', index: 9 })).toEqual({ type: 'move', index: 9 });
  });
});

describe('moveIndex / pageStep edges', () => {
  it('clamps inside an empty list to 0', () => {
    expect(moveIndex(3, 1, 0)).toBe(0);
    expect(moveIndex(3, -1, 0)).toBe(0);
  });

  it('falls back to five rows when the panel has not been measured', () => {
    // jsdom and the first paint both report 0 heights; the step must still be
    // usable rather than 0 (which would make PageDown a no-op).
    expect(pageStep(0, 40)).toBe(5);
    expect(pageStep(400, 0)).toBe(5);
    expect(pageStep(Number.NaN, 40)).toBe(5);
  });

  it('never returns a step below one row', () => {
    expect(pageStep(10, 40)).toBe(1);
  });
});

describe('filtering', () => {
  const items = [
    { command: '/explain', description: '解释当前文件代码' },
    { command: '/fix', description: '修复当前文件中的 bug' },
    { command: '/git status', description: '查看 Git 工作区状态' },
  ];

  it('matches command and description, case-insensitively', () => {
    expect(filterCommands(items, 'GIT').map((i) => i.command)).toEqual(['/git status']);
    expect(filterCommands(items, '解释').map((i) => i.command)).toEqual(['/explain']);
  });

  it('returns everything for an empty or whitespace query', () => {
    expect(filterCommands(items, '')).toHaveLength(3);
    expect(filterCommands(items, '   ')).toHaveLength(3);
  });

  it('returns nothing for a miss', () => {
    expect(filterCommands(items, 'zzz')).toHaveLength(0);
    expect(matchesQuery(items[0], 'zzz')).toBe(false);
  });
});

describe('randomized invariants', () => {
  it('every key sequence keeps the highlight inside the list and never traps Tab', () => {
    const random = mulberry32(0x5eed1234);
    for (let trial = 0; trial < 200; trial++) {
      const length = Math.floor(random() * 12); // 0..11, includes empty
      const pageSize = 1 + Math.floor(random() * 15);
      let index = Math.floor(random() * Math.max(length, 1));

      for (let step = 0; step < 12; step++) {
        const key = KEYS[Math.floor(random() * KEYS.length)];
        const action: SlashKeyAction = resolveKey({ key, index, length, pageSize });

        // Tab and the horizontal arrows must always fall through, whatever the
        // state — this is the trap guard, asserted rather than assumed.
        if (key === 'Tab' || key === 'ArrowLeft' || key === 'ArrowRight') {
          expect(action.type).toBe('pass');
        }
        if (action.type === 'move' || action.type === 'pick') {
          if (length === 0) {
            // A pick on an empty list would dereference an undefined row.
            expect(action.type).toBe('move');
            expect(action.index).toBe(0);
          } else {
            expect(action.index).toBeGreaterThanOrEqual(0);
            expect(action.index).toBeLessThanOrEqual(length - 1);
          }
        }
        if (action.type === 'move') index = action.index;
        if (action.type === 'pick') {
          // After a pick the menu closes; anything further is a fresh state, so
          // keep the invariant check meaningful by re-deriving a valid index.
          index = Math.min(index, Math.max(length - 1, 0));
        }
      }
    }
  });

  it('Home and End are the extrema for every length', () => {
    for (let length = 0; length <= 40; length++) {
      const end = resolveKey({ key: 'End', index: 0, length, pageSize: 5 });
      expect(end).toEqual({ type: 'move', index: Math.max(length - 1, 0) });
      expect(resolveKey({ key: 'Home', index: 40, length, pageSize: 5 }))
        .toEqual({ type: 'move', index: 0 });
    }
  });

  it('filtering then moving stays in range for random query/command pairs', () => {
    const random = mulberry32(0xa11ce);
    const alphabet = 'abcdefg/ 中文';
    const word = (n: number) => Array.from({ length: n }, () => alphabet[Math.floor(random() * alphabet.length)]).join('');
    const pool = Array.from({ length: 30 }, (_, i) => ({ command: `/${word(1 + (i % 5))}`, description: word(1 + (i % 7)) }));

    for (let trial = 0; trial < 200; trial++) {
      const filtered = filterCommands(pool, word(Math.floor(random() * 3)));
      const index = Math.floor(random() * Math.max(filtered.length, 1));
      const action = resolveKey({ key: 'Enter', index, length: filtered.length, pageSize: 5 });
      if (filtered.length === 0) {
        expect(action).toEqual({ type: 'pass' });
      } else {
        expect(action.type).toBe('pick');
        expect(filtered[(action as { index: number }).index]).toBeDefined();
      }
    }
  });
});
