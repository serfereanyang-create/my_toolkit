import { act } from 'react';
import { beforeEach, afterEach, afterAll, it, expect, vi } from 'vitest';
import { createRequire } from 'node:module';
import type { Root } from 'react-dom/client';
import { browserPreviewTab } from '../../lib/sidebarApps';

const bridge = vi.hoisted(() => ({ show: vi.fn(), bounds: vi.fn(), hide: vi.fn() }));
vi.mock('../../lib/nativePaneBridge', () => ({ nativePaneId: () => 'sidebar-test', nativePaneBridge: bridge }));
vi.mock('../../lib/ipc', () => ({ desktop: { preview: { onState: () => () => {}, showPane: vi.fn() } } }));
const { NativePreviewPane } = await import('./NativePreviewPane');
const { JSDOM } = createRequire(import.meta.url)('jsdom');
const dom = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost' });
vi.stubGlobal('window', dom.window);
vi.stubGlobal('document', dom.window.document);
vi.stubGlobal('navigator', dom.window.navigator);
vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
const { createRoot } = await import('react-dom/client');
let root: Root;
let container: HTMLDivElement;
let frames: Map<number, FrameRequestCallback>;
let frameId: number;
let resize: ResizeObserverCallback;
let rect = { x: 800, y: 100, left: 800, top: 100, right: 1200, bottom: 600, width: 400, height: 500, toJSON: () => ({}) };
const dispatch = vi.fn();
async function flush() {
  await act(async () => {
    const callbacks = [...frames.values()]; frames.clear();
    for (const callback of callbacks) callback(0);
    await Promise.resolve();
  });
}
async function render() {
  await act(async () => root.render(<NativePreviewPane tab={browserPreviewTab('http://localhost:3100', 'test')} dispatch={dispatch}>内容</NativePreviewPane>));
  await flush(); await flush();
}
beforeEach(() => {
  vi.clearAllMocks(); frames = new Map(); frameId = 0;
  rect = { ...rect, left: 800, right: 1200, width: 400, top: 100, bottom: 600, height: 500 };
  bridge.bounds.mockResolvedValue({ ok: true }); bridge.show.mockResolvedValue({ ok: true }); bridge.hide.mockResolvedValue({ ok: true });
  window.innerWidth = 1280; window.innerHeight = 800;
  window.requestAnimationFrame = callback => { const id = ++frameId; frames.set(id, callback); return id; };
  window.cancelAnimationFrame = id => { frames.delete(id); };
  vi.stubGlobal('ResizeObserver', class { constructor(callback: ResizeObserverCallback) { resize = callback; } observe() {} disconnect() {} });
  vi.spyOn(window.HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(() => rect);
  container = document.createElement('div'); document.body.appendChild(container); root = createRoot(container);
});
afterEach(async () => { await act(async () => root.unmount()); container.remove(); vi.restoreAllMocks(); });
afterAll(() => { dom.window.close(); vi.unstubAllGlobals(); });

it('scroll and ResizeObserver storms with unchanged geometry send no extra layout or show IPC', async () => {
  await render();
  for (let i = 0; i < 60; i++) { window.dispatchEvent(new window.Event('scroll')); resize([], {} as ResizeObserver); await flush(); }
  expect(bridge.bounds).toHaveBeenCalledTimes(1);
  expect(bridge.show).toHaveBeenCalledTimes(1);
});
it('the viewport can resize while a slow page is still loading', async () => {
  let finish!: (value: {ok: boolean}) => void;
  bridge.show.mockReturnValue(new Promise(resolve => { finish = resolve; }));
  await render();
  rect = { ...rect, left: 750, width: 450 };
  resize([], {} as ResizeObserver); await flush();
  expect(bridge.bounds).toHaveBeenLastCalledWith('sidebar-test', { x: 750, y: 100, width: 450, height: 500 });
  expect(bridge.show).toHaveBeenCalledTimes(1);
  finish({ ok: true });
});
it('restores a pane after it becomes clipped without reusing stale geometry', async () => {
  await render();
  rect = { ...rect, right: 800, width: 0 }; resize([], {} as ResizeObserver); await flush();
  expect(bridge.hide).toHaveBeenCalledTimes(1);
  rect = { ...rect, right: 1200, width: 400 }; resize([], {} as ResizeObserver); await flush();
  expect(bridge.bounds).toHaveBeenCalledTimes(2);
  expect(bridge.show).toHaveBeenCalledTimes(2);
});
it('unmount cancels queued geometry work and never reveals a retired pane', async () => {
  await act(async () => root.render(<NativePreviewPane tab={browserPreviewTab('http://localhost:3100', 'test')} dispatch={dispatch}>内容</NativePreviewPane>));
  await act(async () => root.render(null)); await flush();
  expect(bridge.bounds).not.toHaveBeenCalled(); expect(bridge.show).not.toHaveBeenCalled(); expect(bridge.hide).toHaveBeenCalledTimes(1);
});
