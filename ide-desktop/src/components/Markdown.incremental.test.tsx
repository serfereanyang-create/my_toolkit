// @vitest-environment jsdom
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { Markdown } from './Markdown';

let container: HTMLDivElement;
let root: Root;
beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  container = document.createElement('div'); document.body.appendChild(container);
  root = createRoot(container);
});
afterEach(() => { act(() => root.unmount()); container.remove(); vi.unstubAllGlobals(); });

it('reuses completed blocks while appending text, and refreshes changed code and callbacks', () => {
  const renderCode = vi.fn(({ text, index }: { text: string; index: number }) => <pre data-index={index}>{text}</pre>);
  const prefix = '# 相同\n\n```ts\none\n```\n\n> ## 相同\n>\n> ~~~ts\n> two\n> ~~~\n\n';
  const render = (text: string, callback = renderCode) => act(() => root.render(createElement(Markdown, { text, anchorPrefix: 'reply', renderCode: callback })));
  render(prefix + '尾部');
  expect(renderCode.mock.calls.map(([block]) => block.index)).toEqual([0, 1]);
  const heading = container.querySelector('#reply--相同');
  const code = container.querySelector('pre');
  renderCode.mockClear();
  render(prefix + '尾部继续');
  expect(renderCode).not.toHaveBeenCalled();
  expect(container.querySelector('#reply--相同')).toBe(heading);
  expect(container.querySelector('pre')).toBe(code);
  expect(container.querySelector('#reply--相同-1')).not.toBeNull();
  expect(container.textContent).toContain('尾部继续');
  render((prefix + '尾部继续').replace('\none\n', '\nchanged\n'));
  expect(renderCode).toHaveBeenCalledTimes(1);
  expect(container.querySelector('pre')?.textContent).toBe('changed');
  const replacement = vi.fn(({ text, index }: { text: string; index: number }) => <button data-index={index}>{text}</button>);
  render(prefix + '尾部继续', replacement);
  expect(replacement).toHaveBeenCalledTimes(2);
  expect(container.querySelectorAll('button')).toHaveLength(2);
});

it('refreshes reused heading anchors and tables after edits in the same message', () => {
  const render = (text: string) => act(() => root.render(<Markdown text={text} anchorPrefix="edit" />));
  render('# 同名\n\n# 同名\n\n| A | B |\n| --- | --- |\n| old | value |');
  expect(container.querySelector('#edit--同名-1')).not.toBeNull();
  render('# 新标题\n\n# 同名\n\n| A | B |\n| --- | --- |\n| new | value |');
  expect(container.querySelector('#edit--同名-1')).toBeNull();
  expect(container.querySelector('#edit--同名')).not.toBeNull();
  expect(container.querySelector('td')?.textContent).toBe('new');
});
