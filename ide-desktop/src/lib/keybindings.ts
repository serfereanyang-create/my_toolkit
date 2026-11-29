/**
 * Keyboard shortcut model (iteration 19): the canonical action list, chord
 * parsing/serialisation, event matching and conflict detection. Both the
 * rebinding UI and App's global dispatcher consume this. The main-process
 * store mirrors the validation contract; parity is checked by Node tests.
 */

export type Chord = { ctrl: boolean; shift: boolean; alt: boolean; meta: boolean; key: string };

export type ShortcutAction = {
  id: string;
  /** Chinese label for the settings page. */
  label: string;
  group: '常规' | '聊天' | '面板';
  /** Default chord in serialized form, e.g. "Ctrl+Shift+P". */
  default: string;
};

/** All rebindable GLOBAL shortcuts. Editor-internal keys live in Monaco and
 *  are intentionally excluded — rebinding those would desync addCommand(). */
export const SHORTCUT_ACTIONS: ShortcutAction[] = [
  { id: 'palette', label: '命令面板（模糊搜索所有命令）', group: '常规', default: 'Ctrl+Shift+P' },
  { id: 'quick-open', label: '快速打开文件（模糊查找）', group: '常规', default: 'Ctrl+P' },
  { id: 'search-workspace', label: '工作区全文搜索', group: '常规', default: 'Ctrl+Shift+F' },
  { id: 'bookmarks-view', label: '书签总览', group: '常规', default: 'Ctrl+Shift+B' },
  { id: 'settings', label: '打开设置', group: '常规', default: 'Ctrl+,' },
  { id: 'toggle-terminal', label: '底部终端', group: '常规', default: 'Ctrl+T' },
  { id: 'new-chat', label: '新建聊天', group: '常规', default: 'Ctrl+N' },
  { id: 'toggle-details', label: '展开/折叠全部步骤详情', group: '聊天', default: 'Ctrl+O' },
  { id: 'toggle-sidebar', label: '切换侧栏', group: '面板', default: 'Ctrl+B' },
  { id: 'side-chat', label: '侧边聊天', group: '面板', default: 'Ctrl+Alt+S' },
  { id: 'browser', label: '浏览器面板', group: '面板', default: 'Ctrl+Alt+B' },
];

/** Lookup of a declared action by its stable id. */
export function findAction(id: string): ShortcutAction | undefined {
  return SHORTCUT_ACTIONS.find((a) => a.id === id);
}

/** Normalize a KeyboardEvent.key to canonical chord-key form: 'a', 'comma',
 *  'f5', 'enter', 'arrowdown', 'space'. Single printable chars lowercased. */
export function normalizeKey(raw: string): string {
  const k = String(raw ?? '');
  const special: Record<string, string> = {
    ' ': 'space', ',': 'comma', '.': 'period', '/': 'slash', '\\': 'backslash',
    ';': 'semicolon', "'": 'quote', '[': 'lbracket', ']': 'rbracket', '`': 'backquote',
    '-': 'minus', '=': 'equal',
    '↓': 'arrowdown', '↑': 'arrowup', '←': 'arrowleft', '→': 'arrowright',
    '⌫': 'backspace', esc: 'escape', return: 'enter', spacebar: 'space',
  };
  if (Object.hasOwn(special, k)) return special[k];
  if (k.length === 1) return k.toLowerCase();
  return Object.hasOwn(special, k.toLowerCase()) ? special[k.toLowerCase()] : k.toLowerCase();
}

const KEY_DISPLAY: Record<string, string> = {
  comma: ',', period: '.', slash: '/', backslash: '\\', semicolon: ';', quote: "'",
  lbracket: '[', rbracket: ']', backquote: '`', minus: '-', equal: '=', space: 'Space',
  arrowdown: '↓', arrowup: '↑', arrowleft: '←', arrowright: '→', escape: 'Esc',
  enter: 'Enter', tab: 'Tab', backspace: '⌫',
};

function isKnownKey(key: string): boolean {
  return Object.hasOwn(KEY_DISPLAY, key)
    || /^(f(?:[1-9]|1[0-9]|2[0-4])|delete|insert|home|end|pageup|pagedown|[a-z0-9.,;'"`/\\\[\]=+-])$/.test(key);
}

const MODIFIERS: Record<string, keyof Omit<Chord, 'key'>> = {
  ctrl: 'ctrl', control: 'ctrl', '⌃': 'ctrl', shift: 'shift', '⇧': 'shift',
  alt: 'alt', option: 'alt', '⌥': 'alt', meta: 'meta', cmd: 'meta',
  command: 'meta', '⌘': 'meta', win: 'meta',
};

/** Parse GUI "Ctrl+Shift+P" syntax, including named/display keys and Ctrl++. */
export function parseChord(serialized: string): Chord | null {
  if (typeof serialized !== 'string' || serialized.length > 32) return null;
  const text = serialized.trim();
  if (!text) return null;
  const parts = text === '+' ? ['+'] : text.endsWith('++')
    ? [...text.slice(0, -2).split('+'), '+'] : text.split('+');
  const key = normalizeKey(parts.pop()!.trim());
  if (!isKnownKey(key)) return null;
  const chord: Chord = { ctrl: false, shift: false, alt: false, meta: false, key };
  for (const part of parts) {
    const name = part.trim().toLowerCase();
    if (!Object.hasOwn(MODIFIERS, name)) return null;
    const modifier = MODIFIERS[name];
    if (!modifier || chord[modifier]) return null;
    chord[modifier] = true;
  }
  return chord;
}

/** Serialize back to canonical display form, e.g. "Ctrl+Shift+P". */
export function serializeChord(chord: Chord): string {
  const mods: string[] = [];
  if (chord.ctrl) mods.push('Ctrl');
  if (chord.alt) mods.push('Alt');
  if (chord.shift) mods.push('Shift');
  if (chord.meta) mods.push('Meta');
  const key = KEY_DISPLAY[chord.key] ?? (chord.key.length === 1 || /^f\d+$/.test(chord.key) ? chord.key.toUpperCase() : chord.key);
  return mods.length ? [...mods, key].join('+') : String(key);
}

/** Build a chord from a live KeyboardEvent (used by the rebinding capture UI). */
export function chordFromEvent(event: {
  key: string; ctrlKey: boolean; shiftKey: boolean; altKey: boolean; metaKey: boolean;
}): Chord | null {
  const raw = event.key;
  const bare = raw.toLowerCase();
  if (bare === 'control' || bare === 'shift' || bare === 'alt' || bare === 'meta') return null; // modifier-only press
  return {
    ctrl: event.ctrlKey, shift: event.shiftKey, alt: event.altKey, meta: event.metaKey,
    key: normalizeKey(raw),
  };
}

/** True when a KeyboardEvent matches a chord. Cmd counts as Ctrl (VS Code
 *  convention): a chord asking for ctrl matches ctrl or meta presses, and a
 *  bare meta chord only matches meta. */
export function chordMatches(event: {
  key: string; ctrlKey: boolean; shiftKey: boolean; altKey: boolean; metaKey: boolean;
}, chord: Chord): boolean {
  // Ctrl and Cmd are alternatives for a Ctrl chord, not permission to accept
  // additional modifiers (Ctrl+Meta is a distinct chord).
  if (!chord.meta && event.ctrlKey && event.metaKey) return false;
  const ctrlHeld = chord.meta ? event.ctrlKey : (event.ctrlKey || event.metaKey);
  const metaHeld = chord.meta ? event.metaKey : false;
  return ctrlHeld === chord.ctrl
    && metaHeld === chord.meta
    && event.shiftKey === chord.shift
    && event.altKey === chord.alt
    && normalizeKey(event.key) === chord.key;
}

const RESERVED_EDITING_KEYS: Record<string, string> = {
  s: '保存文件', k: 'AI 内联编辑', space: '手动触发补全',
  c: '复制', v: '粘贴', x: '剪切', a: '全选', z: '撤销', y: '重做',
};

/**
 * Safety rules for a user-entered chord in the global context:
 * Function keys also work without base modifiers. Fixed editor/composer
 * actions and OS window controls cannot be shadowed by a global binding.
 */
export function validateChord(chord: Chord): string | null {
  if (!isKnownKey(chord.key)) return '无效或不支持的按键，请选择 Ctrl+Alt+J 等组合键';
  if (/^f(?:[1-9]|1[0-9]|2[0-4])$/.test(chord.key) && !chord.ctrl && !chord.alt && !chord.meta) return null;
  if (!chord.ctrl && !chord.alt && !chord.meta) {
    return '全局快捷键必须包含 Ctrl、Alt 或 Meta，请选择 Ctrl+Alt+J 等组合键';
  }
  let owner: string | undefined;
  if ((chord.ctrl || chord.meta) && !chord.alt) {
    if (chord.key === 'w' || chord.key === 'q') owner = '关闭窗口/退出应用';
    else if (!chord.shift) owner = RESERVED_EDITING_KEYS[chord.key];
  }
  if (chord.alt && !chord.ctrl && !chord.meta && chord.key === 'f4') owner = '关闭窗口';
  if (chord.key === 'enter') owner = '发送消息/输入换行';
  if (chord.key === 'escape') owner = '停止生成/关闭浮层';
  if (!chord.ctrl && !chord.meta && ['arrowup', 'arrowdown'].includes(chord.key)) owner = '浏览输入历史';
  if (owner) return `该组合键由「${owner}」保留，请选择其他组合键`;
  return null;
}

/**
 * Resolve the effective chord per action: user override when present AND
 * valid, else the default. Invalid overrides are dropped (they may predate
 * new safety rules).
 */
export function resolveBindings(overrides: Record<string, string>): Record<string, Chord> {
  const out: Record<string, Chord> = {};
  for (const action of SHORTCUT_ACTIONS) {
    const candidate = overrides?.[action.id];
    let chord = candidate ? parseChord(candidate) : null;
    if (chord && validateChord(chord)) chord = null;
    out[action.id] = chord ?? parseChord(action.default)!;
  }
  return out;
}

/** Include the Ctrl/Cmd alias in collisions, using the same live matching rules. */
export function findConflicts(bindings: Record<string, Chord>): Map<string, string[]> {
  const byChord = new Map<string, string[]>();
  for (const [id, chord] of Object.entries(bindings)) {
    for (const [ctrl, meta] of [[true, false], [false, true], [false, false], [true, true]]) {
      if (!chordMatches({ key: chord.key, ctrlKey: ctrl, metaKey: meta, shiftKey: chord.shift, altKey: chord.alt }, chord)) continue;
      const key = serializeChord({ ...chord, ctrl, meta });
      const list = byChord.get(key) ?? [];
      list.push(id);
      byChord.set(key, list);
    }
  }
  const conflicts = new Map<string, string[]>();
  for (const [key, ids] of byChord) if (ids.length > 1) conflicts.set(key, ids);
  return conflicts;
}

function actionName(id: string): string {
  return `「${findAction(id)?.label ?? id}」（${id}）`;
}

function validateOverride(id: string, value: unknown): string | null {
  if (!findAction(id)) return `未知快捷键动作${actionName(id)}，请选择设置列表中的动作；导入时请移除该项后重试`;
  const chord = typeof value === 'string' ? parseChord(value) : null;
  const error = chord ? validateChord(chord) : '格式无效，请使用 Ctrl+Shift+P 或 Ctrl+Alt+J 等组合键';
  return error ? `${actionName(id)}：${error}` : null;
}

function conflictError(bindings: Record<string, Chord>, actionId?: string): string | null {
  for (const [key, ids] of findConflicts(bindings)) {
    if (!actionId || ids.includes(actionId)) {
      return `${ids.map(actionName).join('与')}使用同一键位 ${key}，请选择不同的组合键后重试`;
    }
  }
  return null;
}

/** Validate an import atomically, before filtering or replacing any entries. */
export function validateBindings(overrides: unknown): string | null {
  if (!overrides || typeof overrides !== 'object' || Array.isArray(overrides)
    || ![Object.prototype, null].includes(Object.getPrototypeOf(overrides))) {
    return '快捷键配置必须是动作到组合键的对象，请修正配置格式后重试';
  }
  for (const [id, value] of Object.entries(overrides)) {
    const error = validateOverride(id, value);
    if (error) return error;
  }
  return conflictError(resolveBindings(overrides as Record<string, string>));
}

/** Check edits/resets against effective defaults; preserve unrelated legacy data. */
export function validateBindingChange(overrides: Record<string, string>, actionId: string, value: unknown): string | null {
  const action = findAction(actionId);
  const error = validateOverride(actionId, value === null ? action?.default : value);
  if (error) return error;
  const next = { ...overrides };
  if (value === null) delete next[actionId];
  else next[actionId] = value as string;
  return conflictError(resolveBindings(next), actionId);
}

/**
 * Given an event and resolved bindings, return the action id that owns the
 * unique matching chord. Legacy conflicts never silently choose a winner.
 */
export function matchAction(event: {
  key: string; ctrlKey: boolean; shiftKey: boolean; altKey: boolean; metaKey: boolean;
}, bindings: Record<string, Chord>): string | null {
  let matched: string | null = null;
  for (const action of SHORTCUT_ACTIONS) {
    const chord = bindings[action.id];
    if (chord && chordMatches(event, chord)) {
      if (matched) return null;
      matched = action.id;
    }
  }
  return matched;
}
