'use strict';
/**
 * GUI overrides persisted as { actionId: "Ctrl+Shift+P" }. Validation runs
 * inside the serialized mutation, before any configuration is changed.
 * This pure model mirrors src/lib/keybindings.ts; tests enforce parity.
 */
const path = require('node:path');
const { createJsonStore } = require('./json-store.cjs');

const ID_RE = /^[a-z0-9-]{1,40}$/;

const SHORTCUT_ACTIONS = [
  { id: 'palette', label: '命令面板（模糊搜索所有命令）', default: 'Ctrl+Shift+P' },
  { id: 'quick-open', label: '快速打开文件（模糊查找）', default: 'Ctrl+P' },
  { id: 'search-workspace', label: '工作区全文搜索', default: 'Ctrl+Shift+F' },
  { id: 'bookmarks-view', label: '书签总览', default: 'Ctrl+Shift+B' },
  { id: 'settings', label: '打开设置', default: 'Ctrl+,' },
  { id: 'toggle-terminal', label: '底部终端', default: 'Ctrl+T' },
  { id: 'new-chat', label: '新建聊天', default: 'Ctrl+N' },
  { id: 'toggle-details', label: '展开/折叠全部步骤详情', default: 'Ctrl+O' },
  { id: 'toggle-sidebar', label: '切换侧栏', default: 'Ctrl+B' },
  { id: 'side-chat', label: '侧边聊天', default: 'Ctrl+Alt+S' },
  { id: 'browser', label: '浏览器面板', default: 'Ctrl+Alt+B' },
];
const KEY_DISPLAY = {
  comma: ',', period: '.', slash: '/', backslash: '\\', semicolon: ';', quote: "'",
  lbracket: '[', rbracket: ']', backquote: '`', minus: '-', equal: '=', space: 'Space',
  arrowdown: '↓', arrowup: '↑', arrowleft: '←', arrowright: '→', escape: 'Esc',
  enter: 'Enter', tab: 'Tab', backspace: '⌫',
};
const KEY_ALIASES = Object.fromEntries(Object.entries(KEY_DISPLAY).map(([key, display]) => [display.toLowerCase(), key]));
Object.assign(KEY_ALIASES, { ' ': 'space', return: 'enter', spacebar: 'space' });
const MODIFIERS = {
  ctrl: 'ctrl', control: 'ctrl', '⌃': 'ctrl', shift: 'shift', '⇧': 'shift',
  alt: 'alt', option: 'alt', '⌥': 'alt', meta: 'meta', cmd: 'meta',
  command: 'meta', '⌘': 'meta', win: 'meta',
};
const RESERVED_EDITING_KEYS = {
  s: '保存文件', k: 'AI 内联编辑', space: '手动触发补全',
  c: '复制', v: '粘贴', x: '剪切', a: '全选', z: '撤销', y: '重做',
};

function findAction(id) { return SHORTCUT_ACTIONS.find(action => action.id === id); }
function normalizeKey(raw) {
  const key = String(raw ?? '').toLowerCase();
  return Object.hasOwn(KEY_ALIASES, key) ? KEY_ALIASES[key] : key;
}
function isKnownKey(key) {
  return Object.hasOwn(KEY_DISPLAY, key)
    || /^(f(?:[1-9]|1[0-9]|2[0-4])|delete|insert|home|end|pageup|pagedown|[a-z0-9.,;'"`/\\\[\]=+-])$/.test(key);
}
function parseChord(serialized) {
  if (typeof serialized !== 'string' || serialized.length > 32) return null;
  const text = serialized.trim();
  if (!text) return null;
  const parts = text === '+' ? ['+'] : text.endsWith('++')
    ? [...text.slice(0, -2).split('+'), '+'] : text.split('+');
  const key = normalizeKey(parts.pop().trim());
  if (!isKnownKey(key)) return null;
  const chord = { ctrl: false, shift: false, alt: false, meta: false, key };
  for (const part of parts) {
    const name = part.trim().toLowerCase();
    if (!Object.hasOwn(MODIFIERS, name)) return null;
    const modifier = MODIFIERS[name];
    if (chord[modifier]) return null;
    chord[modifier] = true;
  }
  return chord;
}
function serializeChord(chord) {
  const modifiers = [];
  if (chord.ctrl) modifiers.push('Ctrl');
  if (chord.alt) modifiers.push('Alt');
  if (chord.shift) modifiers.push('Shift');
  if (chord.meta) modifiers.push('Meta');
  const key = KEY_DISPLAY[chord.key] ?? (chord.key.length === 1 || /^f\d+$/.test(chord.key) ? chord.key.toUpperCase() : chord.key);
  return [...modifiers, key].join('+');
}
function validateChord(chord) {
  if (!isKnownKey(chord.key)) return '无效或不支持的按键，请选择 Ctrl+Alt+J 等组合键';
  if (/^f(?:[1-9]|1[0-9]|2[0-4])$/.test(chord.key) && !chord.ctrl && !chord.alt && !chord.meta) return null;
  if (!chord.ctrl && !chord.alt && !chord.meta) return '全局快捷键必须包含 Ctrl、Alt 或 Meta，请选择 Ctrl+Alt+J 等组合键';
  let owner;
  if ((chord.ctrl || chord.meta) && !chord.alt) {
    if (chord.key === 'w' || chord.key === 'q') owner = '关闭窗口/退出应用';
    else if (!chord.shift) owner = RESERVED_EDITING_KEYS[chord.key];
  }
  if (chord.alt && !chord.ctrl && !chord.meta && chord.key === 'f4') owner = '关闭窗口';
  if (chord.key === 'enter') owner = '发送消息/输入换行';
  if (chord.key === 'escape') owner = '停止生成/关闭浮层';
  if (!chord.ctrl && !chord.meta && ['arrowup', 'arrowdown'].includes(chord.key)) owner = '浏览输入历史';
  return owner ? `该组合键由「${owner}」保留，请选择其他组合键` : null;
}
function chordMatches(event, chord) {
  if (!chord.meta && event.ctrlKey && event.metaKey) return false;
  const ctrlHeld = chord.meta ? event.ctrlKey : (event.ctrlKey || event.metaKey);
  const metaHeld = chord.meta ? event.metaKey : false;
  return ctrlHeld === chord.ctrl && metaHeld === chord.meta && event.shiftKey === chord.shift
    && event.altKey === chord.alt && normalizeKey(event.key) === chord.key;
}
function resolveBindings(overrides) {
  return Object.fromEntries(SHORTCUT_ACTIONS.map(action => {
    const chord = parseChord(overrides?.[action.id]);
    return [action.id, chord && !validateChord(chord) ? chord : parseChord(action.default)];
  }));
}
function findConflicts(bindings) {
  const byChord = new Map();
  for (const [id, chord] of Object.entries(bindings)) {
    for (const [ctrl, meta] of [[true, false], [false, true], [false, false], [true, true]]) {
      if (!chordMatches({ key: chord.key, ctrlKey: ctrl, metaKey: meta, shiftKey: chord.shift, altKey: chord.alt }, chord)) continue;
      const key = serializeChord({ ...chord, ctrl, meta });
      const list = byChord.get(key) ?? [];
      list.push(id);
      byChord.set(key, list);
    }
  }
  return new Map([...byChord].filter(([, ids]) => ids.length > 1));
}
function actionName(id) { return `「${findAction(id)?.label ?? id}」（${id}）`; }
function validateOverride(id, value) {
  if (!findAction(id)) return `未知快捷键动作${actionName(id)}，请选择设置列表中的动作；导入时请移除该项后重试`;
  const chord = typeof value === 'string' ? parseChord(value) : null;
  const error = chord ? validateChord(chord) : '格式无效，请使用 Ctrl+Shift+P 或 Ctrl+Alt+J 等组合键';
  return error ? `${actionName(id)}：${error}` : null;
}
function conflictError(bindings, actionId) {
  for (const [key, ids] of findConflicts(bindings)) {
    if (!actionId || ids.includes(actionId)) return `${ids.map(actionName).join('与')}使用同一键位 ${key}，请选择不同的组合键后重试`;
  }
  return null;
}
function validateBindings(overrides) {
  if (!overrides || typeof overrides !== 'object' || Array.isArray(overrides)
    || ![Object.prototype, null].includes(Object.getPrototypeOf(overrides))) {
    return '快捷键配置必须是动作到组合键的对象，请修正配置格式后重试';
  }
  for (const [id, value] of Object.entries(overrides)) {
    const error = validateOverride(id, value);
    if (error) return error;
  }
  return conflictError(resolveBindings(overrides));
}
function validateBindingChange(overrides, actionId, value) {
  const action = findAction(actionId);
  const error = validateOverride(actionId, value === null ? action?.default : value);
  if (error) return error;
  const next = { ...overrides };
  if (value === null) delete next[actionId];
  else next[actionId] = value;
  return conflictError(resolveBindings(next), actionId);
}

function sanitizeMap(raw) {
  const out = {};
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out;
  for (const [key, value] of Object.entries(raw)) {
    if (!ID_RE.test(key)) continue;
    if (typeof value !== 'string') continue;
    // Do not truncate an existing value into a different, apparently valid key.
    const v = value.trim();
    if (!v) continue;
    out[key] = v;
  }
  return out;
}

function createKeybindingsStore(userDataDir) {
  const file = path.join(userDataDir, 'keybindings.json');
  // Durable plumbing lives in json-store.cjs: atomic replace, rename retry,
  // corrupt-file quarantine, serialized mutations.
  const store = createJsonStore({ file: () => file, normalize: sanitizeMap });
  async function getAll() {
    return store.inspect((current) => ({ ...current }));
  }

  /** Only explicit null removes an override; invalid/empty input never clears it. */
  async function setOne(actionId, chord) {
    const error = validateOverride(actionId, chord === null ? findAction(actionId)?.default : chord);
    if (error) return { ok: false, error };
    try {
      return await store.mutate((current) => {
        const conflict = validateBindingChange(current, actionId, chord);
        if (conflict) throw new KeybindingValidationError(conflict);
        const value = chord === null ? null : serializeChord(parseChord(chord));
        if (value === null) delete current[actionId];
        else current[actionId] = value;
        return { ok: true, actionId, chord: value };
      });
    } catch (error) {
      if (error instanceof KeybindingValidationError) return { ok: false, error: error.message };
      throw error;
    }
  }

  async function replaceAll(rawMap) {
    const error = validateBindings(rawMap);
    if (error) return { ok: false, error };
    const next = Object.fromEntries(Object.entries(rawMap).map(([id, value]) => [id, serializeChord(parseChord(value))]));
    return store.mutate((current) => {
      for (const key of Object.keys(current)) delete current[key];
      Object.assign(current, next);
      return { ok: true, count: Object.keys(next).length };
    });
  }

  return { getAll, setOne, replaceAll };
}

class KeybindingValidationError extends Error {}

module.exports = { createKeybindingsStore, sanitizeMap, SHORTCUT_ACTIONS, validateBindings, validateBindingChange };
