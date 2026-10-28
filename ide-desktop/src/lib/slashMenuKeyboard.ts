/*
 * Keyboard semantics for the slash command menu, kept free of React and of the
 * DOM so the rules can be asserted directly instead of inferred from a render.
 *
 * Why this is a separate module: the menu used to own its own keydown handler
 * (ArrowUp/Down, ArrowLeft/Right, Tab, Enter, Escape) while sitting inside an
 * `aria-modal` dialog that had no focus trap at all. That combination broke in
 * four separate ways at once:
 *
 *   1. Tab was intercepted and re-purposed as "page down", so there was no way
 *      out of the dialog with the keyboard — a trap in the bad sense. The
 *      handler was also on the panel, so Tab pressed on the last control
 *      cycled the highlight instead of leaving.
 *   2. ArrowLeft/ArrowRight moved the highlight, so pressing Left while
 *      editing the search box jumped five rows instead of moving the caret.
 *   3. Escape cleared the filter first, so the key labelled "Esc 关闭" in the
 *      hint bar closed the menu only on the second press.
 *   4. The page step was a hardcoded 5 rows, unrelated to how many rows the
 *      resizable panel actually showed.
 *
 * `resolveKey` is now the single place those four rules live.
 */

export type SlashKeyAction =
  | { type: 'pass' }
  | { type: 'close' }
  | { type: 'pick'; index: number }
  | { type: 'move'; index: number };

export type SlashKeyState = {
  key: string;
  index: number;
  length: number;
  pageSize: number;
};

function clamp(index: number, length: number): number {
  if (length <= 0) return 0;
  if (index < 0) return 0;
  if (index > length - 1) return length - 1;
  return index;
}

/**
 * Which highlight index a key moves to. `length === 0` always yields 0, which
 * the caller treats as "nothing to pick" because `pick` is only emitted when
 * `length > 0`.
 *
 * Movement clamps rather than wraps: a wrapped list makes it impossible to
 * tell whether you are at the first or the last row without counting, and the
 * menu's own scroll-into-view depends on the index being ordered.
 */
export function moveIndex(index: number, delta: number, length: number, pad = 0): number {
  return clamp(index + delta + pad, length);
}

/** Rows a PageUp/PageDown should skip for the panel's current height. */
export function pageStep(viewportHeight: number, rowHeight: number): number {
  if (!(viewportHeight > 0) || !(rowHeight > 0)) return 5;
  return Math.max(1, Math.floor(viewportHeight / rowHeight));
}

/**
 * `KeyboardEvent.key` semantics for the menu.
 *
 * Keys this function does not name are returned as `pass`, which is what makes
 * ArrowLeft/ArrowRight (and every other editing key) behave normally in the
 * search box. Tab is deliberately not handled here at all: the dialog's focus
 * trap owns it, and intercepting it here is what made the menu a trap.
 *
 * The handler must never run while an IME composition is in flight, so the
 * caller checks `isComposing` before calling this.
 */
export function resolveKey(state: SlashKeyState): SlashKeyAction {
  const { key, index, length, pageSize } = state;
  switch (key) {
    case 'ArrowDown':
      return { type: 'move', index: moveIndex(index, 1, length) };
    case 'ArrowUp':
      return { type: 'move', index: moveIndex(index, -1, length) };
    case 'PageDown':
      return { type: 'move', index: moveIndex(index, pageSize, length) };
    case 'PageUp':
      return { type: 'move', index: moveIndex(index, -pageSize, length) };
    case 'Home':
      return { type: 'move', index: 0 };
    case 'End':
      return { type: 'move', index: clamp(length - 1, length) };
    case 'Enter':
      return length > 0 ? { type: 'pick', index: clamp(index, length) } : { type: 'pass' };
    case 'Escape':
      // Always closes. The hint bar says "Esc 关闭", the rest of the app's
      // overlays close on the first Escape, and the filter has its own ×
      // button, so clearing-first bought nothing and cost a keypress.
      return { type: 'close' };
    default:
      return { type: 'pass' };
  }
}

/** Case-insensitive substring match over the command and its description. */
export function matchesQuery(
  command: { command: string; description: string },
  query: string,
): boolean {
  const needle = query.trim().toLowerCase();
  if (!needle) return true;
  return command.command.toLowerCase().includes(needle)
    || command.description.toLowerCase().includes(needle);
}

export function filterCommands<T extends { command: string; description: string }>(
  items: readonly T[],
  query: string,
): T[] {
  return items.filter((item) => matchesQuery(item, query));
}
