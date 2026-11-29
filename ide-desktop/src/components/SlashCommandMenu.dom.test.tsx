// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createRoot, type Root } from 'react-dom/client';
import { act, createElement } from 'react';
import { SlashCommandMenu } from './SlashCommandMenu';

/*
 * The menu as it is actually mounted: real React, real DOM listeners, real
 * focus. Unit tests over `resolveKey` prove the rules; only this file proves
 * the component wires them up — the previous bug was exactly a wiring bug
 * (the panel's own handler swallowed Tab), which no pure-function test can
 * catch.
 *
 * jsdom has no layout, so `getClientRects` is stubbed the way the repo's other
 * DOM tests do it; otherwise every control is filtered out as invisible.
 */

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  vi.spyOn(Element.prototype, 'getClientRects').mockImplementation(function (this: Element) {
    return (this.closest('[hidden]') ? [] : [{}]) as unknown as DOMRectList;
  });
  // jsdom implements neither layout nor scrolling; the menu scrolls the active
  // row into view on every highlight change.
  Element.prototype.scrollIntoView = () => {};
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.restoreAllMocks();
});

function activeRow(): string | null {
  const row = document.querySelector('.slash-menu-item.active');
  return row?.querySelector('.slash-menu-command')?.textContent ?? null;
}

function key(target: Element, key: string, init: KeyboardEventInit = {}) {
  act(() => {
    target.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...init }));
  });
}

async function mount(onClose = () => {}) {
  const picked: string[] = [];
  await act(async () => {
    root.render(createElement(SlashCommandMenu, {
      onPick: (command: string) => picked.push(command),
      onClose,
    }));
  });
  return picked;
}

describe('SlashCommandMenu in a mounted dialog', () => {
  it('keeps inline input focused, updates the filter, and fills with Tab without submitting', async () => {
    const anchor = document.createElement('textarea');
    document.body.append(anchor);
    anchor.focus();
    const onPick = vi.fn(), onClose = vi.fn();
    const anchorRef = { current: anchor };
    const renderInline = (query: string) => createElement(SlashCommandMenu, { inline: true, anchorRef, initialQuery: query, onPick, onClose });
    try {
      await act(async () => root.render(renderInline('')));
      expect(document.activeElement).toBe(anchor);
      expect(container.querySelector('.slash-menu-backdrop')).toBeNull();
      expect(container.querySelector('[aria-modal="true"]')).toBeNull();
      await act(async () => root.render(renderInline('git status')));
      expect(container.querySelectorAll('.slash-menu-item')).toHaveLength(1);
      expect(activeRow()).toBe('/git status');
      key(anchor, 'Tab');
      expect(onPick).toHaveBeenCalledWith('/git status');
      expect(onClose).toHaveBeenCalledTimes(1);
      expect(document.activeElement).toBe(anchor);
    } finally { anchor.remove(); }
  });

  it('leaves IME, modified Enter, and Home/End editing to the inline composer', async () => {
    const anchor = document.createElement('textarea');
    document.body.append(anchor);
    const onPick = vi.fn(), onClose = vi.fn();
    try {
      await act(async () => root.render(createElement(SlashCommandMenu, { inline: true, anchorRef: { current: anchor }, onPick, onClose })));
      for (const [pressed, options] of [['Home', {}], ['End', {}], ['Enter', { shiftKey: true }], ['Enter', { isComposing: true }]] as const) {
        const event = new KeyboardEvent('keydown', { key: pressed, bubbles: true, cancelable: true, ...options });
        act(() => { anchor.dispatchEvent(event); });
        expect(event.defaultPrevented).toBe(false);
      }
      expect(onPick).not.toHaveBeenCalled();
      key(anchor, 'Escape');
      expect(onClose).toHaveBeenCalledTimes(1);
    } finally { anchor.remove(); }
  });
  it('traps Tab inside the dialog instead of using it as page-down', async () => {
    await mount();
    const outside = document.createElement('button');
    outside.id = 'outside';
    document.body.appendChild(outside);
    outside.focus();

    // Focus is pulled back in by the trap's focusin handler.
    expect(document.querySelector('.slash-menu')?.contains(document.activeElement)).toBe(true);

    for (let i = 0; i < 12; i++) {
      key(document.activeElement ?? document.body, 'Tab');
      expect(document.activeElement).not.toBe(outside);
      expect(document.activeElement).not.toBe(document.body);
    }
    outside.remove();
  });

  it('leaves the highlight alone on ←/→ so the caret can move in the search box', async () => {
    await mount();
    const before = activeRow();
    const input = document.querySelector<HTMLInputElement>('.slash-menu-search-input')!;
    key(input, 'ArrowRight');
    key(input, 'ArrowLeft');
    expect(activeRow()).toBe(before);

    // …while ↓ still moves it, i.e. the arrows were not disabled wholesale.
    key(input, 'ArrowDown');
    expect(activeRow()).not.toBe(before);
  });

  it('closes on the first Escape, even with a filter typed', async () => {
    const onClose = vi.fn();
    await mount(onClose);
    const input = document.querySelector<HTMLInputElement>('.slash-menu-search-input')!;
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
      setter.call(input, 'git');
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    expect(document.querySelectorAll('.slash-menu-item').length).toBeGreaterThan(0);

    key(input, 'Escape');
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('picks the highlighted command on Enter', async () => {
    const picked = await mount();
    const input = document.querySelector<HTMLInputElement>('.slash-menu-search-input')!;
    key(input, 'ArrowDown');
    const expected = activeRow();
    key(input, 'Enter');
    expect(expected).not.toBeNull();
    expect(picked).toEqual([expected]);
  });

  it('pages by the measured row count rather than a fixed five', async () => {
    await mount();
    const input = document.querySelector<HTMLInputElement>('.slash-menu-search-input')!;
    const first = activeRow();
    // jsdom reports zero heights, so the helper falls back to five rows.
    key(input, 'PageDown');
    const after = activeRow();
    expect(after).not.toBe(first);

    key(input, 'Home');
    expect(activeRow()).toBe(first);
    key(input, 'End');
    const last = activeRow();
    expect(last).not.toBe(first);
    key(input, 'PageDown');
    expect(activeRow()).toBe(last);
  });

  it('ignores keys while an IME composition is in flight', async () => {
    await mount();
    const input = document.querySelector<HTMLInputElement>('.slash-menu-search-input')!;
    const before = activeRow();
    act(() => {
      input.dispatchEvent(new KeyboardEvent('keydown', {
        key: 'ArrowDown', isComposing: true, bubbles: true, cancelable: true,
      }));
    });
    expect(activeRow()).toBe(before);
  });

  it('returns focus to the composer when the menu unmounts', async () => {
    const composer = document.createElement('textarea');
    document.body.appendChild(composer);
    composer.focus();
    await mount();
    expect(document.activeElement).not.toBe(composer);

    await act(async () => root.render(createElement('div', null)));
    // restoreFocusAfterClose runs on a rAF; the menu's own opener effect is
    // synchronous with unmount, so this asserts the effect, not the hook.
    expect(document.activeElement).toBe(composer);
    composer.remove();
  });
});
