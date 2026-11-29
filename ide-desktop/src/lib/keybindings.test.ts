// @vitest-environment jsdom
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  parseChord, serializeChord, chordMatches, chordFromEvent, validateChord,
  resolveBindings, findConflicts, matchAction, normalizeKey, SHORTCUT_ACTIONS,
  validateBindings, validateBindingChange,
} from './keybindings';
import { ShortcutsSettings } from '../components/Settings/ShortcutsSettings';

const shortcutApi = vi.hoisted(() => ({ get: vi.fn(), set: vi.fn() }));
vi.mock('./ipc', () => ({ desktop: { keybindings: shortcutApi } }));
(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

describe('normalizeKey', () => {
  it('maps printable chars to lowercase and specials to names', () => {
    expect(normalizeKey('A')).toBe('a');
    expect(normalizeKey(' ')).toBe('space');
    expect(normalizeKey(',')).toBe('comma');
    expect(normalizeKey('ArrowDown')).toBe('arrowdown');
  });
});

describe('parseChord / serializeChord roundtrip', () => {
  for (const text of ['Ctrl+Shift+P', 'Ctrl+P', 'Ctrl+,', 'Ctrl+T', 'Shift+Ctrl+P']) {
    it(`roundtrips ${text}`, () => {
      const chord = parseChord(text);
      expect(chord).not.toBeNull();
      // serialise reorders modifiers, so compare via parse of serialise
      expect(parseChord(serializeChord(chord!))).toEqual(chord);
    });
  }

  it('parses ctrl/shift flags irrespective of order', () => {
    const a = parseChord('Ctrl+Shift+P');
    const b = parseChord('Shift+Ctrl+P');
    expect(a).toEqual(b);
  });

  it('treats literal plus key: Ctrl++', () => {
    const chord = parseChord('Ctrl++');
    expect(chord).toEqual({ ctrl: true, shift: false, alt: false, meta: false, key: '+' });
  });

  it('rejects garbage and empty', () => {
    expect(parseChord('')).toBeNull();
    expect(parseChord('Ctrl+')).toBeNull();
    expect(parseChord('Ctrl+NotAKey')).toBeNull();
    expect(parseChord('Ctrl+Shift')).toBeNull();
  });

  it('accepts bare F-keys', () => {
    expect(parseChord('F7')?.key).toBe('f7');
  });

  it('normalises esc to escape', () => {
    expect(parseChord('Escape')?.key).toBe('escape');
    expect(parseChord('Esc')?.key).toBe('escape');
  });
});

describe('validateChord', () => {
  it('requires a base modifier for ordinary keys', () => {
    expect(validateChord({ ctrl: false, shift: false, alt: false, meta: false, key: 'a' }))
      .toMatch(/Ctrl|Alt/);
    expect(validateChord({ ctrl: false, shift: true, alt: false, meta: false, key: 'a' }))
      .toMatch(/Ctrl|Alt/);
  });
  it('allows bare function keys, including the runtime F6 binding', () => {
    expect(validateChord({ ctrl: false, shift: false, alt: false, meta: false, key: 'f5' })).toBeNull();
    expect(validateBindingChange({}, 'settings', 'F6')).toBeNull();
    expect(matchAction({ key: 'F6', ctrlKey: false, shiftKey: false, altKey: false, metaKey: false }, resolveBindings({ settings: 'F6' }))).toBe('settings');
  });
  it('reserves Ctrl+W and Ctrl+Q', () => {
    expect(validateChord({ ctrl: true, shift: false, alt: false, meta: false, key: 'w' })).toMatch(/保留/);
    expect(validateChord({ ctrl: true, shift: false, alt: false, meta: false, key: 'q' })).toMatch(/保留/);
  });
  it('permits normal chords', () => {
    expect(validateChord(parseChord('Ctrl+Shift+P')!)).toBeNull();
    expect(validateChord(parseChord('Ctrl+Alt+S')!)).toBeNull();
  });
});

describe('ShortcutsSettings save boundary', () => {
  let container: HTMLDivElement;
  let root: Root;
  beforeEach(() => {
    shortcutApi.get.mockReset().mockResolvedValue({});
    shortcutApi.set.mockReset().mockResolvedValue({ ok: true });
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });
  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
  });
  async function mount(overrides: Record<string, string> = {}) {
    shortcutApi.get.mockResolvedValue(overrides);
    await act(async () => root.render(createElement(ShortcutsSettings)));
  }
  function row(id: string) {
    const label = SHORTCUT_ACTIONS.find(action => action.id === id)!.label;
    const found = [...container.querySelectorAll<HTMLElement>('.setting-row')].find(node => node.querySelector('.setting-row-title')?.textContent === label);
    if (!found) throw new Error(`Missing shortcut row: ${id}`);
    return found;
  }
  async function capture(id: string) {
    await act(async () => row(id).querySelector<HTMLButtonElement>('.sc-chip')!.click());
  }
  async function press(key: string, ctrlKey = false, metaKey = false, altKey = false) {
    await act(async () => { document.dispatchEvent(new KeyboardEvent('keydown', { key, ctrlKey, metaKey, altKey, bubbles: true, cancelable: true })); });
  }
  it('rejects duplicates before IPC and shows both action names without changing saved overrides', async () => {
    const overrides = { browser: 'Ctrl+Alt+J' };
    await mount(overrides);
    await capture('settings');
    await press('t', true);
    expect(shortcutApi.set).not.toHaveBeenCalled();
    expect(container.querySelector('[role="alert"]')?.textContent).toContain('打开设置');
    expect(container.querySelector('[role="alert"]')?.textContent).toContain('底部终端');
    expect(overrides).toEqual({ browser: 'Ctrl+Alt+J' });
  });
  it.each([['k', 'AI 内联编辑'], ['Unidentified', '格式无效']])('shows named reserved/invalid-key errors for %s', async (key, reason) => {
    await mount();
    await capture('settings');
    await press(key, true);
    expect(shortcutApi.set).not.toHaveBeenCalled();
    expect(container.querySelector('[role="alert"]')?.textContent).toContain('打开设置');
    expect(container.querySelector('[role="alert"]')?.textContent).toContain(reason);
  });
  it('rejects a conflicting reset before IPC', async () => {
    await mount({ palette: 'Ctrl+P', 'quick-open': 'Ctrl+Alt+P' });
    await act(async () => row('quick-open').querySelector<HTMLButtonElement>('.sc-reset')!.click());
    expect(shortcutApi.set).not.toHaveBeenCalled();
    expect(container.querySelector('[role="alert"]')?.textContent).toContain('快速打开文件');
    expect(container.querySelector('[role="alert"]')?.textContent).toContain('命令面板');
  });
  it('shows IPC failures with the action name and permits retry', async () => {
    await mount();
    shortcutApi.set.mockRejectedValueOnce(new Error('EACCES: settings file is read-only'));
    await capture('settings');
    await press('j', true, false, true);
    expect(container.querySelector('[role="alert"]')?.textContent).toContain('打开设置');
    expect(container.querySelector('[role="alert"]')?.textContent).toContain('EACCES');
    await press('j', true, false, true);
    expect(shortcutApi.set).toHaveBeenCalledTimes(2);
    expect(shortcutApi.set).toHaveBeenLastCalledWith('settings', 'Ctrl+Alt+J');
  });
  it('serializes capture while a save is pending and accepts bare F6', async () => {
    await mount();
    let finish!: (value: { ok: boolean }) => void;
    shortcutApi.set.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    await capture('settings');
    await press('F6');
    await press('F7');
    expect(shortcutApi.set).toHaveBeenCalledTimes(1);
    expect(shortcutApi.set).toHaveBeenCalledWith('settings', 'F6');
    await act(async () => finish({ ok: true }));
  });
  it('exposes legacy conflicts instead of discarding the loaded map', async () => {
    await mount({ 'new-chat': 'Ctrl+T', browser: 'Ctrl+Alt+J' });
    expect(container.querySelector('[role="alert"]')?.textContent).toContain('新建聊天');
    expect(container.querySelector('[role="alert"]')?.textContent).toContain('底部终端');
    expect(row('browser').querySelector('.sc-custom-badge')).not.toBeNull();
    expect(shortcutApi.set).not.toHaveBeenCalled();
  });
});

describe('chordMatches / chordFromEvent', () => {
  const ev = (key: string, mods: Partial<{ ctrl: boolean; shift: boolean; alt: boolean; meta: boolean }> = {}) => ({
    key, ctrlKey: !!mods.ctrl, shiftKey: !!mods.shift, altKey: !!mods.alt, metaKey: !!mods.meta,
  });
  it('matches exact modifier combination', () => {
    const chord = parseChord('Ctrl+Shift+P')!;
    expect(chordMatches(ev('P', { ctrl: true, shift: true }), chord)).toBe(true);
    expect(chordMatches(ev('p', { ctrl: true }), chord)).toBe(false); // missing shift
  });
  it('ignores modifier-only presses when building chords', () => {
    expect(chordFromEvent(ev('Control'))).toBeNull();
  });
  it('captures letters case-insensitively', () => {
    const chord = parseChord('Ctrl+P')!;
    expect(chordMatches(ev('P', { ctrl: true }), chord)).toBe(true);
  });
});

describe('resolveBindings', () => {
  it('uses defaults when no overrides', () => {
    const map = resolveBindings({});
    expect(map['palette']).toEqual(parseChord('Ctrl+Shift+P'));
    expect(SHORTCUT_ACTIONS.find(action => action.id === 'toggle-sidebar')?.default).toBe('Ctrl+B');
    expect(map['toggle-sidebar']).toEqual(parseChord('Ctrl+B'));
  });
  it('applies valid overrides', () => {
    const map = resolveBindings({ 'toggle-terminal': 'Ctrl+Shift+`' });
    expect(serializeChord(map['toggle-terminal'])).toBe('Ctrl+Shift+`');
    expect(map['toggle-terminal']).toEqual(parseChord('Ctrl+Shift+`'));
  });
  it('drops invalid overrides', () => {
    const map = resolveBindings({ 'quick-open': 'A' }); // no modifier — rejected
    expect(map['quick-open']).toEqual(parseChord('Ctrl+P'));
  });
  it('covers every declared action', () => {
    const map = resolveBindings({});
    for (const a of SHORTCUT_ACTIONS) expect(map[a.id]).toBeTruthy();
  });
});

describe('findConflicts', () => {
  it('detects two actions sharing a chord', () => {
    const bindings = resolveBindings({ 'new-chat': 'Ctrl+T' }); // clash with toggle-terminal
    const conflicts = findConflicts(bindings);
    const ids = conflicts.get('Ctrl+T') ?? [];
    expect(ids.sort()).toEqual(['new-chat', 'toggle-terminal']);
  });
  it('no conflicts on defaults', () => {
    expect(findConflicts(resolveBindings({})).size).toBe(0);
  });
});

describe('matchAction', () => {
  it('returns the owner action id for a matching event', () => {
    const bindings = resolveBindings({});
    expect(matchAction({ key: 'P', ctrlKey: true, shiftKey: true, altKey: false, metaKey: false }, bindings)).toBe('palette');
    expect(matchAction({ key: 'P', ctrlKey: true, shiftKey: false, altKey: false, metaKey: false }, bindings)).toBe('quick-open');
  });
  it('returns null when nothing matches', () => {
    const bindings = resolveBindings({});
    expect(matchAction({ key: 'x', ctrlKey: false, shiftKey: false, altKey: false, metaKey: false }, bindings)).toBeNull();
  });
  it('maps Ctrl+B to the real sidebar toggle action', () => {
    const bindings = resolveBindings({});
    expect(matchAction({ key: 'b', ctrlKey: true, shiftKey: false, altKey: false, metaKey: false }, bindings)).toBe('toggle-sidebar');
  });
  it('does not silently pick the first action for legacy duplicate bindings', () => {
    const bindings = resolveBindings({ 'new-chat': 'Ctrl+T' });
    expect(matchAction({ key: 't', ctrlKey: true, shiftKey: false, altKey: false, metaKey: false }, bindings)).toBeNull();
    expect(matchAction({ key: ',', ctrlKey: true, shiftKey: false, altKey: false, metaKey: false }, bindings)).toBe('settings');
  });
  it('does not treat an extra Ctrl+Meta press as the plain Ctrl chord', () => {
    const bindings = resolveBindings({});
    expect(matchAction({ key: 'p', ctrlKey: true, shiftKey: false, altKey: false, metaKey: true }, bindings)).toBeNull();
  });
});

describe('GUI chord validity and conflict validation before saving', () => {
  it.each(['Ctrl+Ctrl+J', 'Ctrl+J++', 'Ctrl+++', 'Ctrl++J', 'Ctrl+Alt+', 'ctrl-j'])('rejects malformed %s', text => {
    expect(parseChord(text)).toBeNull();
  });
  it.each(['Ctrl+Comma', 'Ctrl+Space', 'Ctrl+ArrowDown', 'Ctrl+Backspace', 'Ctrl+Equal', 'Ctrl++'])('roundtrips named and displayed keys: %s', text => {
    const chord = parseChord(text);
    expect(chord).not.toBeNull();
    expect(parseChord(serializeChord(chord!))).toEqual(chord);
  });
  it('rejects event keys that cannot be saved and later matched', () => {
    const chord = chordFromEvent({ key: 'Unidentified', ctrlKey: true, altKey: false, shiftKey: false, metaKey: false });
    expect(chord).not.toBeNull();
    expect(validateChord(chord!)).toMatch(/无效|不支持/);
  });
  it.each([
    ['Meta+W', '关闭'], ['Alt+F4', '关闭'], ['Ctrl+S', '保存文件'],
    ['Ctrl+K', 'AI 内联编辑'], ['Meta+Space', '补全'], ['Ctrl+Enter', '发送消息'],
  ])('reports the owner of reserved key %s', (text, owner) => {
    const error = validateBindingChange({}, 'settings', text);
    expect(error).toContain('打开设置');
    expect(error).toContain(owner);
    expect(error).toMatch(/选择|改用/);
  });
  it('names both owners of a duplicate default or override', () => {
    const error = validateBindingChange({}, 'quick-open', 'Ctrl+T');
    expect(error).toContain('快速打开文件');
    expect(error).toContain('底部终端');
    expect(error).toContain('Ctrl+T');
    expect(error).toMatch(/选择|修改/);
  });
  it('detects Ctrl and Meta chords sharing the same live Cmd event', () => {
    const map = resolveBindings({ palette: 'Meta+P' });
    expect([...findConflicts(map).values()]).toContainEqual(['palette', 'quick-open']);
    expect(validateBindingChange({}, 'palette', 'Meta+P')).toContain('快速打开文件');
    expect(matchAction({ key: 'p', ctrlKey: false, shiftKey: false, altKey: false, metaKey: true }, map)).toBeNull();
  });
  it('validates reset against the restored default without mutating overrides', () => {
    const overrides = { palette: 'Ctrl+P', 'quick-open': 'Ctrl+Alt+P' };
    expect(validateBindingChange(overrides, 'quick-open', null)).toContain('命令面板');
    expect(overrides).toEqual({ palette: 'Ctrl+P', 'quick-open': 'Ctrl+Alt+P' });
  });
  it('permits distinct modifiers and non-conflicting GUI bindings', () => {
    expect(validateBindingChange({}, 'palette', 'Ctrl+Alt+J')).toBeNull();
    expect(validateBindingChange({}, 'palette', 'Ctrl+Meta+P')).toBeNull();
    expect(validateBindings({ palette: 'Ctrl+Alt+J', 'quick-open': 'Ctrl+Alt+Shift+J' })).toBeNull();
  });
  it('names invalid and unknown actions instead of silently filtering an imported map', () => {
    expect(validateBindings({ settings: 'ctrl-,' })).toContain('打开设置');
    expect(validateBindings({ teleport: 'Ctrl+Alt+J' })).toContain('teleport');
    expect(validateBindings(null)).toMatch(/配置|对象/);
  });
});
