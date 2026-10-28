// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { focusableControls, isTabStop, nextControlIndex, restoreFocusAfterClose } from './useModalFocus';

// jsdom does no layout: getClientRects() is [] for every element, while the
// real hook drops controls with no box (hidden panels, display:none). Give the
// simulated page one box per element so the filter's DOM half is neutral and
// each test only exercises what it declares. Elements marked [hidden] are made
// zero-box to keep the display:none case honest.
beforeEach(() => {
  vi.spyOn(Element.prototype, 'getClientRects').mockImplementation(function (this: Element) {
    return (this.closest('[hidden]') ? [] : [{}]) as unknown as DOMRectList;
  });
});

afterEach(() => {
  vi.restoreAllMocks();
  document.body.innerHTML = '';
});

function html(markup: string): HTMLElement {
  document.body.innerHTML = markup;
  return document.body;
}

describe('Tab cycle', () => {
  it('wraps forward and backward, and enters at the ends when nothing is focused', () => {
    expect(nextControlIndex(0, 3, false)).toBe(1);
    expect(nextControlIndex(2, 3, false)).toBe(0);
    expect(nextControlIndex(0, 3, true)).toBe(2);
    expect(nextControlIndex(-1, 3, false)).toBe(0);
    expect(nextControlIndex(-1, 3, true)).toBe(2);
  });

  it('returns -1 for an empty control list (caller then falls back to the dialog)', () => {
    expect(nextControlIndex(-1, 0, false)).toBe(-1);
  });
});

describe('focusableControls selector coverage', () => {
  it('collects contenteditable in both spellings, summary, details, iframe and media with controls', () => {
    html(`
      <div id="dialog">
        <div id="ce-bare" contenteditable></div>
        <div id="ce-true" contenteditable="true"></div>
        <details id="details"><summary id="summary">more</summary></details>
        <iframe id="frame"></iframe>
        <audio id="audio" controls></audio>
        <video id="video" controls></video>
        <button id="plain">ok</button>
      </div>`);
    const ids = focusableControls(document.getElementById('dialog')!).map((element) => element.id);
    expect(ids).toEqual(['ce-bare', 'ce-true', 'summary', 'frame', 'audio', 'video', 'plain']);
  });

  it('still excludes disabled, tabindex=-1, hidden and bare media', () => {
    html(`
      <div id="dialog">
        <button id="disabled" disabled>no</button>
        <div id="minus" tabindex="-1"></div>
        <button id="hidden" hidden>no</button>
        <audio id="bare-audio"></audio>
        <video id="bare-video"></video>
        <div id="ce-false" contenteditable="false"></div>
        <button id="ok">yes</button>
      </div>`);
    const ids = focusableControls(document.getElementById('dialog')!).map((element) => element.id);
    expect(ids).toEqual(['ok']);
  });

  it('skips a contenteditable nested inside another one, keeps a contenteditable=false island out', () => {
    const root = html(`
      <div id="dialog">
        <div id="outer" contenteditable>
          <div id="inner" contenteditable></div>
          <div id="island" contenteditable="false"></div>
        </div>
      </div>`);
    const ids = focusableControls(document.getElementById('dialog')!).map((element) => element.id);
    expect(ids).toEqual(['outer']);
    expect(isTabStop(root.querySelector<HTMLElement>('#inner')!)).toBe(false);
    expect(isTabStop(root.querySelector<HTMLElement>('#island')!)).toBe(false);
  });

  it('a modal holding only these controls yields a non-empty cycle (the old selector yielded [])', () => {
    html(`
      <div id="dialog">
        <div id="editor" contenteditable="true">body</div>
        <details><summary id="disclosure">item</summary></details>
      </div>`);
    const controls = focusableControls(document.getElementById('dialog')!);
    expect(controls).toHaveLength(2);
    expect(nextControlIndex(controls.indexOf(controls[1]!), controls.length, false)).toBe(0);
  });
});

describe('restoreFocusAfterClose', () => {
  it('returns focus to a connected opener when nothing is stacked above', () => {
    html('<button id="opener">open</button><div id="dialog"></div>');
    const opener = document.getElementById('opener')!;
    opener.focus();
    restoreFocusAfterClose(opener, null);
    expect(document.activeElement).toBe(opener);
  });

  it('leaves focus alone when a modal opened above the opener does not contain it', () => {
    html('<button id="opener">open</button><div id="lower"></div><div id="upper"><button id="in-upper">x</button></div>');
    const opener = document.getElementById('opener')!;
    const upper = document.getElementById('upper')!;
    const inUpper = document.getElementById('in-upper')!;
    inUpper.focus();
    restoreFocusAfterClose(opener, upper);
    expect(document.activeElement).toBe(inUpper);
  });

  it('moves to the surviving shell when the opener was unmounted (previously: focus stayed on <body>)', () => {
    html('<main id="shell" tabindex="-1"></main><div id="dialog"></div>');
    const opener = document.createElement('button');
    document.body.appendChild(opener);
    opener.focus();
    opener.remove();
    document.getElementById('dialog')!.focus();
    restoreFocusAfterClose(opener, null);
    expect(document.activeElement).toBe(document.getElementById('shell'));
    expect(document.activeElement).not.toBe(document.body);
  });

  it('falls back to the first live control outside any modal when no shell is focusable', () => {
    html('<main id="shell"></main><button id="rail">rail</button><div id="dialog"><button id="inside">in</button></div>');
    const opener = document.createElement('button');
    document.body.appendChild(opener);
    opener.focus();
    opener.remove();
    document.getElementById('dialog')!.focus();
    restoreFocusAfterClose(opener, null);
    expect(document.activeElement?.id).toBe('rail');
  });

  it('does not leave focus on <body> when the only opener is gone and a modal is stacked', () => {
    html('<div id="upper" tabindex="-1"></div>');
    const upper = document.getElementById('upper')!;
    restoreFocusAfterClose(null, upper);
    expect(document.activeElement).toBe(upper);
  });
});
