import { act, StrictMode } from 'react';
import { createRequire } from 'node:module';
import { afterAll, afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { Root } from 'react-dom/client';
import { useMarkdownStream } from './useMarkdownStream';
const { JSDOM } = createRequire(import.meta.url)('jsdom');
const dom = new JSDOM('<html><body></body></html>');
vi.stubGlobal('window', dom.window); vi.stubGlobal('document', dom.window.document); vi.stubGlobal('navigator', dom.window.navigator); vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
const { createRoot } = await import('react-dom/client');
let root: Root;
let container: HTMLDivElement;
function Probe({ source, streaming }: { source: string; streaming: boolean }) { return <output>{useMarkdownStream(source, streaming)}</output>; }
const render = async (source: string, streaming = true) => { await act(async () => root.render(<StrictMode><Probe source={source} streaming={streaming} /></StrictMode>)); };
beforeEach(() => { vi.useFakeTimers(); container = document.createElement('div'); document.body.appendChild(container); root = createRoot(container); });
afterEach(async () => { await act(async () => root.unmount()); container.remove(); document.documentElement.removeAttribute('data-reduce-motion'); vi.useRealTimers(); });
afterAll(() => { dom.window.close(); vi.unstubAllGlobals(); });

it('batches complete lines at the tick boundary and keeps the partial tail hidden', async () => {
  await render(''); await render('first\nsecond\npartial');
  expect(container.textContent).toBe('');
  await act(async () => vi.advanceTimersByTime(32)); expect(container.textContent).toBe('first\n');
  await act(async () => vi.advanceTimersByTime(32)); expect(container.textContent).toBe('first\nsecond\n');
  await render('first\nsecond\npartial', false); expect(container.textContent).toBe('first\nsecond\npartial');
});

it('catches up a burst without accumulating display lag', async () => {
  await render(''); const source = '一行\n'.repeat(12); await render(source);
  await act(async () => vi.advanceTimersByTime(32)); expect(container.textContent).toBe(source);
});

it('clears pending callbacks on completion and replacement', async () => {
  await render(''); await render('old\nqueue\n');
  await render('new final without newline', false);
  await act(async () => vi.advanceTimersByTime(2000)); expect(container.textContent).toBe('new final without newline');
  expect(vi.getTimerCount()).toBe(0);
});

it('reduced motion drains available complete lines without exposing partial markdown', async () => {
  document.documentElement.setAttribute('data-reduce-motion', 'on');
  await render(''); await render('a\nb\n**incomplete');
  await act(async () => vi.advanceTimersByTime(32)); expect(container.textContent).toBe('a\nb\n');
});

it('releases its timer on unmount', async () => {
  await render(''); await render('pending\nmore\n');
  await act(async () => root.unmount()); expect(vi.getTimerCount()).toBe(0);
  root = createRoot(container);
});
