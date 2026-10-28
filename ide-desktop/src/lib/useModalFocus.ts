import { useLayoutEffect, useRef, type RefObject } from 'react';

const modalStack: HTMLElement[] = [];

/**
 * The tab order of a modal. Selections are native-focusable widgets only; the
 * three extra selectors are elements the browser focuses natively but which no
 * `[tabindex]` selector catches:
 *
 * - `[contenteditable]` matches both `contenteditable=""` (bare) and
 *   `contenteditable="true"`, which is why disabling has to be filtered in JS:
 *   `contenteditable="false"` *also* matches the attribute selector.
 * - `<summary>` (a details' disclosure) and `<details>` (only focusable when it
 *   has no summary child) are both in the UA tab order.
 * - `<iframe>`, and `<audio>`/`<video>` only when they carry `controls`
 *   (without controls they are `tabIndex = -1`).
 *
 * `[tabindex="-1"]` stays out through the `tabIndex >= 0` check, and a
 * contenteditable nested inside another one is skipped so the caret is not
 * trapped between two of them.
 *
 * A modal whose only controls were contenteditable / summary / media used to
 * get an empty list, so Tab fell through to `dialog.focus()` and the content
 * could never be reached at all.
 */
const FOCUSABLE_SELECTOR = [
  'button',
  'a[href]',
  'input',
  'textarea',
  'select',
  '[tabindex]',
  '[contenteditable]',
  'summary',
  'details',
  'iframe',
  'audio[controls]',
  'video[controls]',
].join(', ');

function isContentEditable(element: HTMLElement): boolean {
  return (element as HTMLElement & { isContentEditable?: boolean }).isContentEditable === true
    || element.getAttribute('contenteditable') === ''
    || element.getAttribute('contenteditable')?.toLowerCase() === 'true';
}

export function isTabStop(element: HTMLElement): boolean {
  if (element.hidden || element.closest('[hidden]') !== null) return false;
  if (element.getClientRects().length === 0) return false;
  if (element.matches(':disabled')) return false;
  // An explicit tabindex decides, including on the native hosts below (a
  // `tabindex="-1"` on a contenteditable editor is how a custom toolbar takes
  // it out of the cycle).
  const declared = element.getAttribute('tabindex');
  if (declared !== null) {
    const parsed = Number.parseInt(declared, 10);
    if (!Number.isNaN(parsed)) return parsed >= 0;
  }
  if (isContentEditable(element)) {
    const owner = element.parentElement?.closest<HTMLElement>('[contenteditable]');
    return !(owner && isContentEditable(owner));
  }
  // `<details>` is only focusable itself when it has no `<summary>`; jsdom
  // reports tabIndex -1 for all of these hosts, so they are named explicitly
  // instead of trusted to `element.tabIndex`.
  if (element.tagName === 'DETAILS') return element.querySelector(':scope > summary') === null;
  if (element.matches('summary, iframe, audio[controls], video[controls]')) return true;
  return element.tabIndex >= 0;
}

export function focusableControls(dialog: HTMLElement): HTMLElement[] {
  return [...dialog.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR)].filter(isTabStop);
}

/** Next control in the Tab cycle. `index < 0` means focus is not on a control. */
export function nextControlIndex(index: number, length: number, shiftKey: boolean): number {
  if (length === 0) return -1;
  if (index < 0) return shiftKey ? length - 1 : 0;
  return (index + (shiftKey ? -1 : 1) + length) % length;
}

/**
 * The fallback box for focus that has nowhere to return to: the modal was
 * opened from something that has since been unmounted.
 */
const FALLBACK_SELECTOR = 'main, [role="main"]';

/** Last-resort target when both the opener and the fallback box are gone. */
function firstControlInBody(): HTMLElement | null {
  return [...document.body.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR)]
    .find((element) => !element.closest('[aria-modal="true"]') && isTabStop(element)) ?? null;
}

/**
 * Put the caret somewhere stable after a modal closes, without ever leaving it
 * on `<body>` (i.e. Tab starting over at the top of the document).
 *
 * The opener used to be required to still be connected, and the next modal to
 * exist; when neither held — the thing that opened the modal was unmounted
 * (its list row deleted, its sidebar closed) and nothing else is stacked — the
 * function did nothing. Now:
 *
 * - opener alive, nothing stacked over it -> opener
 * - opener alive, a modal is stacked -> only if that modal contains the
 *   opener, otherwise leave focus where the upper modal put it
 * - opener gone -> focus the shell that is left (`<main>`, then the first
 *   live control outside any modal)
 * - nothing focusable left -> focus the app shell itself, targeting the
 *   `tabindex="-1"` anchor so `document.activeElement` is at least not `<body>`.
 *   Handoff (App.tsx is not editable here): App's `<main className="app-shell">`
 *   has no tabIndex yet, so until it gets `tabIndex={-1}` that last step
 *   silently does nothing; the control fallback above it still applies.
 */
export function restoreFocusAfterClose(previousFocus: HTMLElement | null, currentModal: HTMLElement | null): void {
  if (previousFocus?.isConnected && (!currentModal || currentModal.contains(previousFocus))) {
    previousFocus.focus();
    return;
  }
  if (currentModal) {
    if (!currentModal.contains(document.activeElement)) currentModal.focus();
    return;
  }
  const box = document.querySelector<HTMLElement>(FALLBACK_SELECTOR);
  if (box) {
    box.focus();
    if (document.activeElement === box) return;
  }
  firstControlInBody()?.focus();
}

type ModalOptions = {
  identity?: string;
  onEscape: () => void;
  shortcuts?: Record<string, () => void>;
};

export function useModalFocus(active: boolean, initialFocus: RefObject<HTMLElement>, options: ModalOptions) {
  const dialogRef = useRef<HTMLElement | null>(null);
  const optionsRef = useRef(options);
  const restoreTarget = useRef<HTMLElement | null>(null);
  const focusRevision = useRef(0);
  optionsRef.current = options;

  useLayoutEffect(() => {
    const dialog = dialogRef.current;
    if (!active || !dialog) return;
    const activeElement = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const previousFocus = activeElement && dialog.contains(activeElement) ? restoreTarget.current : activeElement;
    restoreTarget.current = previousFocus;
    const revision = ++focusRevision.current;
    modalStack.push(dialog);
    // The stacking level lives on the element itself: `.help-overlay` (90),
    // `.confirm-dialog-backdrop` (1300)… the only dialogs whose *own* element
    // has no z-index are `.approval-modal` / `.tag-dialog` / `.confirm-dialog`,
    // and all three are the sole child of their backdrop, so the element's
    // level is the backdrop's either way — no dialog has a wrapper above its
    // z-index source, and no two dialogs ever share a backdrop.
    // Paint order, read where it is declared. `.help-overlay` carries its own
    // z-index (90); `.approval-modal*`, `.confirm-dialog` and `.tag-dialog` are
    // the sole child of their backdrop, which owns the z-index — so the
    // element's own level wins when it has one, and the wrapper's otherwise.
    // Reading only the parent (the old code) scored every own-z-index dialog 0.
    const level = (element: HTMLElement): number | null => {
      const raw = getComputedStyle(element).zIndex;
      const parsed = Number(raw);
      return raw === '' || Number.isNaN(parsed) ? null : parsed;
    };
    const priority = (element: HTMLElement) =>
      level(element) ?? (element.parentElement ? level(element.parentElement) ?? 0 : 0);
    modalStack.sort((first, second) => priority(first) - priority(second));
    const isTop = () => modalStack.at(-1) === dialog;
    const focusInitial = () => {
      const target = initialFocus.current;
      if (target && !target.matches(':disabled')) target.focus();
      else dialog.focus();
    };
    if (isTop()) focusInitial();
    const onFocus = (event: FocusEvent) => {
      if (isTop() && event.target instanceof Node && !dialog.contains(event.target)) focusInitial();
    };
    const onKey = (event: KeyboardEvent) => {
      if (!isTop()) return;
      if (event.key === 'Tab') {
        const controls = focusableControls(dialog);
        const index = controls.indexOf(document.activeElement as HTMLElement);
        const next = nextControlIndex(index, controls.length, event.shiftKey);
        event.preventDefault();
        event.stopImmediatePropagation();
        (controls[next] ?? dialog).focus();
        return;
      }
      if (event.isComposing || event.keyCode === 229 || event.repeat) return;
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopImmediatePropagation();
        optionsRef.current.onEscape();
        return;
      }
      const target = event.target as HTMLElement | null;
      if (event.ctrlKey || event.altKey || event.metaKey || target?.isContentEditable || target?.matches('input, textarea, select')) return;
      const shortcut = optionsRef.current.shortcuts?.[event.key.toLowerCase()];
      if (shortcut) {
        event.preventDefault();
        event.stopImmediatePropagation();
        shortcut();
      }
    };
    document.addEventListener('keydown', onKey, true);
    document.addEventListener('focusin', onFocus, true);
    return () => {
      const wasTop = isTop();
      document.removeEventListener('keydown', onKey, true);
      document.removeEventListener('focusin', onFocus, true);
      const index = modalStack.lastIndexOf(dialog);
      if (index >= 0) modalStack.splice(index, 1);
      if (!wasTop) return;
      requestAnimationFrame(() => {
        if (revision !== focusRevision.current) return;
        restoreFocusAfterClose(previousFocus, modalStack.at(-1) ?? null);
      });
    };
  }, [active, options.identity]);

  return dialogRef;
}
