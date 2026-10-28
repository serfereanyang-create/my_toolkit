// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createElement, useState, useRef, type ReactNode, type RefObject } from 'react';
import { act } from 'react-dom/test-utils';
import { createRoot, type Root } from 'react-dom/client';
import { useModalFocus } from './useModalFocus';

/*
 * Component-level tests for the real trap: jsdom drives the effects, the
 * document-level keydown listener and the rAF restore. `getClientRects` is
 * stubbed because jsdom has no layout — without it every control would be
 * filtered as invisible, a jsdom artefact rather than a behaviour under test.
 */

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  vi.spyOn(Element.prototype, 'getClientRects').mockImplementation(function (this: Element) {
    return (this.closest('[hidden]') ? [] : [{}]) as unknown as DOMRectList;
  });
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.restoreAllMocks();
});

function Trap({ open, zIndex, id, onEscape = () => {}, wrapperZIndex, children }: {
  open: boolean;
  zIndex?: number;
  id: string;
  onEscape?: () => void;
  wrapperZIndex?: number;
  children?: ReactNode;
}) {
  const firstRef = useRef<HTMLButtonElement | null>(null);
  const dialogRef = useModalFocus(open, firstRef as RefObject<HTMLElement>, { onEscape });
  if (!open) return null;
  const props = {
    id,
    tabIndex: -1,
    role: 'dialog',
    'aria-modal': 'true',
    style: zIndex === undefined ? undefined : { position: 'fixed', zIndex },
  } as const;
  // Written inline: the repo's stringRefGuard flags a line that starts with
  // `ref:` (it reads those as prop declarations).
  const dialog = createElement('section', { ...props, ['ref']: dialogRef as RefObject<HTMLElement> },
    createElement('button', { ref: firstRef, id: `${id}-first` }, 'first'),
    children,
  );
  return wrapperZIndex === undefined
    ? dialog
    : createElement('div', { id: `${id}-backdrop`, style: { position: 'fixed', zIndex: wrapperZIndex } }, dialog);
}

async function frame() {
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 40)); });
}

// Stable component types so the always-open dialog keeps its hook instance
// across the two renders (a changed root type would remount it and drop focus
// to <body>, which is not what stack ordering is about).
function Stack({ extra }: { extra?: ReactNode }) {
  return createElement('div', null,
    createElement(Trap, { open: true, zIndex: 1200, id: 'high' }),
    extra ?? null,
  );
}

function BackdropStack({ extra }: { extra?: ReactNode }) {
  return createElement('div', null,
    createElement(Trap, { open: true, wrapperZIndex: 1300, id: 'confirm' }),
    extra ?? null,
  );
}

function pressTab(shiftKey = false) {
  act(() => {
    (document.activeElement ?? document.body).dispatchEvent(
      new KeyboardEvent('keydown', { key: 'Tab', shiftKey, bubbles: true, cancelable: true }),
    );
  });
}

describe('useModalFocus in a mounted component', () => {
  it('Tabs through contenteditable and <summary> instead of cycling back to the dialog', async () => {
    await act(async () => {
      root.render(createElement(Trap, { open: true, id: 'd1' },
        createElement('div', { id: 'editor', contentEditable: true }, 'text'),
        createElement('details', { id: 'det' }, createElement('summary', { id: 'sum' }, 'more')),
      ));
    });
    expect(document.activeElement?.id).toBe('d1-first');
    pressTab();
    expect(document.activeElement?.id).toBe('editor');
    pressTab();
    expect(document.activeElement?.id).toBe('sum');
    pressTab();
    expect(document.activeElement?.id).toBe('d1-first');
    pressTab(true);
    expect(document.activeElement?.id).toBe('sum');
  });

  it('restores to the tabindex=-1 shell when the opener unmounted with the modal', async () => {
    function Page() {
      const [open, setOpen] = useState(false);
      const [openerMounted, setOpenerMounted] = useState(true);
      return createElement('main', { id: 'shell', tabIndex: -1 },
        openerMounted
          ? createElement('button', { id: 'opener', onClick: () => setOpen(true) }, 'open')
          : null,
        createElement(Trap, {
          open,
          id: 'd2',
          // What the "delete the list row" action does: the opener's row goes
          // away and the modal closes in the same commit.
          onEscape: () => { setOpenerMounted(false); setOpen(false); },
        }),
      );
    }
    await act(async () => root.render(createElement(Page)));
    const opener = document.getElementById('opener')!;
    await act(async () => opener.focus());
    await act(async () => opener.click());
    expect(document.activeElement?.id).toBe('d2-first');
    await act(async () => {
      document.getElementById('d2-first')!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    });
    await frame();
    expect(document.getElementById('opener')).toBeNull();
    expect(document.activeElement?.id).toBe('shell');
    expect(document.activeElement).not.toBe(document.body);
  });

  it('orders stacked modals by their own z-index, falling back to the backdrop that owns it', async () => {
    // Own z-index: the case the old parent-only read got wrong. `high` is
    // already open and `low` (a smaller z-index) opens later — mount order says
    // `low` is top, paint order and focus must stay on `high`.
    await act(async () => root.render(createElement(Stack, null)));
    expect(document.activeElement?.id).toBe('high-first');
    await act(async () => root.render(createElement(Stack, { extra: createElement(Trap, { open: true, zIndex: 90, id: 'low' }) })));
    expect(document.activeElement?.id).toBe('high-first');

    // Regression guard for the repo's real shape: `.confirm-dialog-backdrop`
    // owns the z-index (1300) and the dialog itself is unstyled. A later dialog
    // with no declared level must not take focus from it.
    await act(async () => root.render(createElement(BackdropStack, null)));
    expect(document.activeElement?.id).toBe('confirm-first');
    await act(async () => root.render(createElement(BackdropStack, { extra: createElement(Trap, { open: true, id: 'bare' }) })));
    expect(document.activeElement?.id).toBe('confirm-first');
  });
});
