import { createRequire } from 'node:module';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import React, { act } from 'react';
import type { Root } from 'react-dom/client';
import type { PreviewFileDescriptor, PreviewTab } from '../../types';
import { desktop } from '../../lib/ipc';
import { MediaPreview } from './MediaPreview';

vi.mock('../../lib/ipc', () => ({ desktop: { preview: { openExternal: vi.fn() } } }));

const { JSDOM } = createRequire(import.meta.url)('jsdom');
const dom = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost' });
vi.stubGlobal('window', dom.window);
vi.stubGlobal('document', dom.window.document);
vi.stubGlobal('navigator', dom.window.navigator);
vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
const { createRoot } = await import('react-dom/client');

let container: HTMLDivElement;
let root: Root;
let dispatch = vi.fn();
const openExternal = vi.mocked(desktop.preview.openExternal);

function makeTab(kind: 'audio' | 'video' = 'audio', changes: Partial<PreviewTab> = {}): PreviewTab {
  const extension = kind === 'video' ? '.mp4' : '.mp3';
  const descriptor: PreviewFileDescriptor = {
    absolutePath: `C:\\workspace\\音乐 #100%\\clip${extension}`,
    relativePath: `音乐 #100%\\clip${extension}`,
    name: `clip${extension}`,
    ext: extension,
    kind: kind as PreviewTab['kind'],
    size: 3 * 1024 * 1024,
    token: 'file-token',
  };
  return {
    id: 'media-tab', title: descriptor.name, kind: descriptor.kind, descriptor,
    status: 'loading', zoom: 1, fitWidth: true, ...changes,
  };
}

async function render(tab = makeTab()) {
  await act(async () => { root.render(<MediaPreview tab={tab} dispatch={dispatch} />); });
}

function player(): HTMLMediaElement {
  const media = container.querySelector<HTMLMediaElement>('audio, video');
  if (!media) throw new Error('Media player was not rendered');
  return media;
}

function button(label: string): HTMLButtonElement {
  const match = [...container.querySelectorAll<HTMLButtonElement>('button')].find((candidate) => candidate.textContent === label);
  if (!match) throw new Error(`Missing button: ${label}`);
  return match;
}

async function fire(media: HTMLMediaElement, type: string) {
  await act(async () => { media.dispatchEvent(new window.Event(type)); });
}

beforeEach(() => {
  vi.spyOn(window.HTMLMediaElement.prototype, 'pause').mockImplementation(() => {});
  vi.spyOn(window.HTMLMediaElement.prototype, 'load').mockImplementation(() => {});
  vi.spyOn(window.HTMLMediaElement.prototype, 'play').mockResolvedValue(undefined);
  openExternal.mockReset().mockResolvedValue({ ok: true });
  dispatch = vi.fn();
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => { root.unmount(); });
  container.remove();
  vi.restoreAllMocks();
});

afterAll(() => {
  dom.window.close();
  vi.unstubAllGlobals();
});

describe('MediaPreview', () => {
  for (const kind of ['audio', 'video'] as const) {
    it(`renders native ${kind} controls with metadata preload and no autoplay`, async () => {
      await render(makeTab(kind));
      const media = player();
      expect(media.tagName.toLowerCase()).toBe(kind);
      expect(media.controls).toBe(true);
      expect(media.preload).toBe('metadata');
      expect(media.autoplay).toBe(false);
      expect(media.hasAttribute('autoplay')).toBe(false);
      expect(media.play).not.toHaveBeenCalled();
      expect(container.querySelector('[role="status"]')?.getAttribute('aria-label')).toBe('加载媒体…');
      expect(dispatch).toHaveBeenCalledWith({ type: 'preview/update', id: 'media-tab', patch: { status: 'loading', error: undefined } });
    });
  }

  it('encodes each path segment while preserving directory separators', async () => {
    await render();
    const source = player().getAttribute('src')!;
    expect(source).toBe(`yoycode-preview://file-token/${encodeURIComponent('音乐 #100%')}/clip.mp3?revision=0&retry=0`);
    expect(source).not.toContain('%5C');
    expect(source).not.toContain('%2F');
  });

  it('uses basename URLs for picked entries and the absolute path for system-open', async () => {
    const tab = makeTab('video');
    tab.descriptor = {
      ...tab.descriptor,
      relativePath: 'picked #100%.mp4', absolutePath: 'D:\\outside\\picked #100%.mp4',
      source: 'picked',
    } as PreviewFileDescriptor;
    await render(tab);
    expect(player().getAttribute('src')).toBe('yoycode-preview://file-token/picked%20%23100%25.mp4?revision=0&retry=0');
    await act(async () => { button('用系统应用打开').click(); });
    expect(openExternal).toHaveBeenCalledWith('D:\\outside\\picked #100%.mp4');
  });

  it('shows file metadata, duration and video dimensions after metadata loads', async () => {
    await render(makeTab('video'));
    const media = player();
    Object.defineProperties(media, {
      duration: { value: 3661.8, configurable: true },
      videoWidth: { value: 1920, configurable: true },
      videoHeight: { value: 1080, configurable: true },
    });
    await fire(media, 'loadedmetadata');
    expect(container.textContent).toContain('clip.mp4 · 3.0 MB · MP4');
    expect(container.textContent).toContain('1:01:01');
    expect(container.textContent).toContain('1920 × 1080');
    expect(container.querySelector('[role="status"]')).toBeNull();
    expect(dispatch).toHaveBeenLastCalledWith({ type: 'preview/update', id: 'media-tab', patch: { status: 'ready', error: undefined } });
  });

  it('formats audio duration without inventing video dimensions', async () => {
    await render();
    Object.defineProperty(player(), 'duration', { value: 125, configurable: true });
    await fire(player(), 'loadedmetadata');
    expect(container.textContent).toContain('2:05');
    expect(container.textContent).not.toContain('×');
  });

  it('handles unknown duration without displaying NaN or Infinity', async () => {
    await render();
    Object.defineProperty(player(), 'duration', { value: Infinity, configurable: true });
    await fire(player(), 'loadedmetadata');
    expect(container.textContent).toContain('时长未知');
    expect(container.textContent).not.toMatch(/NaN|Infinity/);
  });

  for (const [code, message] of [[2, '无法加载媒体文件'], [3, '无法解码媒体文件'], [4, '浏览器不支持此媒体格式或编码']] as const) {
    it(`reports media error ${code} and offers retry plus system-open`, async () => {
      await render();
      const media = player();
      Object.defineProperty(media, 'error', { value: { code }, configurable: true });
      await fire(media, 'error');
      expect(container.querySelector('[role="alert"]')?.textContent).toContain(message);
      expect(button('重试预览')).toBeDefined();
      expect(button('用系统应用打开')).toBeDefined();
      expect(dispatch).toHaveBeenLastCalledWith(expect.objectContaining({ patch: { status: 'error', error: expect.stringContaining(message) } }));
      expect(container.querySelector('[role="status"]')).toBeNull();
    });
  }

  it('retries with a fresh source, clears the error and unloads the failed player', async () => {
    await render();
    const old = player();
    const source = old.getAttribute('src');
    await fire(old, 'error');
    await act(async () => { button('重试预览').click(); });
    expect(player()).not.toBe(old);
    expect(player().getAttribute('src')).not.toBe(source);
    expect(player().getAttribute('src')).toContain('retry=1');
    expect(old.getAttribute('src')).toBeNull();
    expect(old.pause).toHaveBeenCalled();
    expect(old.load).toHaveBeenCalled();
    expect(container.querySelector('[role="alert"]')).toBeNull();
    expect(container.querySelector('[role="status"]')).not.toBeNull();
    expect(dispatch).toHaveBeenLastCalledWith(expect.objectContaining({ patch: { status: 'loading', error: undefined } }));
    Object.defineProperty(player(), 'duration', { value: 12, configurable: true });
    await fire(player(), 'loadedmetadata');
    expect(container.textContent).toContain('0:12');
  });

  it('reloads on revision changes and clears stale metadata', async () => {
    const tab = makeTab('video');
    await render(tab);
    const old = player();
    Object.defineProperty(old, 'duration', { value: 125, configurable: true });
    await fire(old, 'loadedmetadata');
    await render({ ...tab, revision: 4 });
    expect(player().getAttribute('src')).toContain('revision=4');
    expect(old.getAttribute('src')).toBeNull();
    expect(container.textContent).not.toContain('2:05');
    expect(container.querySelector('[role="status"]')).not.toBeNull();
  });

  it('pauses and unloads playback when the parent hides or closes the pane', async () => {
    await render(makeTab('video'));
    const media = player();
    await act(async () => { root.render(null); });
    expect(media.pause).toHaveBeenCalledTimes(1);
    expect(media.load).toHaveBeenCalledTimes(1);
    expect(media.getAttribute('src')).toBeNull();
    expect(media.play).not.toHaveBeenCalled();
  });

  it('restores the source after StrictMode effect cleanup without starting playback', async () => {
    await act(async () => {
      root.render(<React.StrictMode><MediaPreview tab={makeTab('video')} dispatch={dispatch} /></React.StrictMode>);
    });
    expect(player().getAttribute('src')).toContain('yoycode-preview://file-token/');
    expect(player().pause).toHaveBeenCalledTimes(1);
    expect(player().load).toHaveBeenCalledTimes(1);
    expect(player().play).not.toHaveBeenCalled();
  });

  it('surfaces rejected system-open requests without an unhandled promise', async () => {
    openExternal.mockRejectedValueOnce(new Error('系统应用启动失败'));
    await render();
    await act(async () => { button('用系统应用打开').click(); });
    expect(container.querySelector('[role="alert"]')?.textContent).toBe('系统应用启动失败');
    expect(openExternal).toHaveBeenCalledWith((makeTab().descriptor as PreviewFileDescriptor).absolutePath);
  });

  it('surfaces a failed system-open response', async () => {
    openExternal.mockResolvedValueOnce({ ok: false });
    await render();
    await act(async () => { button('用系统应用打开').click(); });
    expect(container.querySelector('[role="alert"]')?.textContent).toContain('无法使用系统应用打开');
  });
});
