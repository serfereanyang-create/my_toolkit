import { act } from 'react';
import type { Root } from 'react-dom/client';
import { createRequire } from 'node:module';
import { afterAll, afterEach, beforeEach, expect, it, vi } from 'vitest';
import { LivePreviewPane, releaseLiveFrame } from './LivePreviewPane';
import { desktop, type WorkAreaFrame } from '../../lib/ipc';
import type { PreviewTab } from '../../types';

vi.mock('../../lib/ipc', () => ({ desktop: { preview: { onLiveFrame: vi.fn(), watchBrowser: vi.fn(), unwatchBrowser: vi.fn() } } }));
const { JSDOM } = createRequire(import.meta.url)('jsdom');
const dom = new JSDOM('<html><body></body></html>', { url: 'http://localhost' });
vi.stubGlobal('window', dom.window);
vi.stubGlobal('document', dom.window.document);
vi.stubGlobal('navigator', dom.window.navigator);
vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
const { createRoot } = await import('react-dom/client');
const target = { workspaceRoot: 'C:/project', sessionId: 'session', browserId: 'browser' };
const tab: PreviewTab = {
  id: 'live', title: '页面', kind: 'live', liveBrowser: target,
  descriptor: { absolutePath: '', relativePath: '', name: '页面', ext: '', kind: 'live', size: 0, token: '' },
  status: 'ready', zoom: 1, fitWidth: true,
};
let root: Root;
let container: HTMLDivElement;
let listener: (frame: WorkAreaFrame) => void;

async function emit(frame: Partial<WorkAreaFrame>) {
  const request = vi.mocked(desktop.preview.watchBrowser).mock.calls.at(-1)![0];
  await act(async () => listener({ ...target, requestId: request.requestId, sequence: 1, data: '', mediaType: 'image/png', ...frame }));
}

beforeEach(async () => {
  releaseLiveFrame(target);
  vi.mocked(desktop.preview.onLiveFrame).mockImplementation(callback => { listener = callback; return vi.fn(); });
  vi.mocked(desktop.preview.watchBrowser).mockResolvedValue({ ok: true });
  vi.mocked(desktop.preview.unwatchBrowser).mockResolvedValue({ ok: true });
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => root.render(<LivePreviewPane tab={tab} />));
});
afterEach(async () => { await act(async () => root.unmount()); container.remove(); releaseLiveFrame(target); vi.clearAllMocks(); });
afterAll(() => { dom.window.close(); vi.unstubAllGlobals(); });

it('shows a renderer crash as a recoverable error and reconnects the same browser', async () => {
  await emit({ closed: true, error: 'renderer crashed' });
  expect(container.querySelector('[role=alert]')).toBeNull();
  expect(container.querySelector('.work-area-live-recovery')?.textContent).toContain('画面暂时无法显示');
  expect(container.textContent).not.toContain('操作已结束');
  await act(async () => container.querySelector<HTMLButtonElement>('.work-area-live-recovery button')!.click());
  expect(desktop.preview.watchBrowser).toHaveBeenCalledTimes(2);
  expect(vi.mocked(desktop.preview.watchBrowser).mock.calls[1][0]).toMatchObject(target);
  await emit({ data: 'cG5n', sequence: 2 });
  expect(container.querySelector('[role=alert]')).toBeNull();
  expect(container.querySelector('.work-area-live-recovery')).toBeNull();
  expect(container.querySelector('img')?.getAttribute('src')).toBe('data:image/png;base64,cG5n');
});

it('reopens a crashed page without keeping a terminal closed cache entry', async () => {
  await emit({ data: 'cG5n' });
  await emit({ closed: true, error: 'renderer crashed', sequence: 2 });
  await act(async () => root.render(null));
  await act(async () => root.render(<LivePreviewPane tab={tab} />));
  expect(desktop.preview.watchBrowser).toHaveBeenCalledTimes(2);
  expect(container.textContent).not.toContain('操作已结束');
  expect(container.querySelector('img')).not.toBeNull();
});

it('retains a real close marker across hiding and reopening without reconnecting', async () => {
  await emit({ data: 'cG5n' });
  await emit({ closed: true, sequence: 2 });
  await act(async () => root.render(null));
  await act(async () => root.render(<LivePreviewPane tab={tab} />));
  expect(desktop.preview.watchBrowser).toHaveBeenCalledTimes(1);
  expect(container.textContent).toContain('操作已结束');
  expect(container.querySelector('[role=alert]')).toBeNull();
});

it('honors an authoritative application close after a recoverable frame error', async () => {
  await emit({ closed: true, error: 'renderer crashed' });
  await act(async () => root.render(<LivePreviewPane tab={{ ...tab, liveClosed: true }} />));
  expect(desktop.preview.watchBrowser).toHaveBeenCalledTimes(1);
  expect(container.textContent).toContain('操作已结束');
  expect(container.querySelector('[role=alert]')).toBeNull();
});

it('shows an ended application after restart without subscribing to the old browser', async () => {
  await act(async () => root.render(null));
  vi.clearAllMocks();
  await act(async () => root.render(<LivePreviewPane tab={{ ...tab, liveClosed: true }} />));
  expect(desktop.preview.watchBrowser).not.toHaveBeenCalled();
  expect(container.textContent).toContain('操作已结束');
  expect(container.textContent).toContain('让智能体重新打开');
  expect(container.querySelector('.work-area-live-loading svg')).toBeNull();
});
