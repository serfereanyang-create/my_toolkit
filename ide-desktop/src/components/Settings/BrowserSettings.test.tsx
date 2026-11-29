import { act, StrictMode } from 'react';
import type { Root } from 'react-dom/client';
import { createRequire } from 'node:module';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { BrowserSettings } from './BrowserSettings';

const mocks = vi.hoisted(() => ({ detect: vi.fn(), openExternal: vi.fn() }));

vi.mock('../../lib/ipc', () => ({
  desktop: {
    computer: { detectBrowserExtension: mocks.detect },
    preview: { openExternal: mocks.openExternal },
  },
}));

const { JSDOM } = createRequire(import.meta.url)('jsdom');
const dom = new JSDOM('<html><body></body></html>', { url: 'http://localhost' });
vi.stubGlobal('window', dom.window);
vi.stubGlobal('document', dom.window.document);
vi.stubGlobal('navigator', dom.window.navigator);
vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
const { createRoot } = await import('react-dom/client');

function deferred<Result>() {
  let resolve!: (result: Result) => void;
  const promise = new Promise<Result>((accept) => { resolve = accept; });
  return { promise, resolve };
}

let root: Root;
let container: HTMLDivElement;

function button(label: string): HTMLButtonElement {
  const found = [...container.querySelectorAll<HTMLButtonElement>('button')]
    .find((element) => element.getAttribute('aria-label') === label || element.textContent?.trim() === label);
  if (!found) throw new Error(`Missing button: ${label}`);
  return found;
}

async function render() {
  await act(async () => root.render(<BrowserSettings />));
}

beforeEach(() => {
  mocks.detect.mockReset();
  mocks.openExternal.mockReset().mockResolvedValue({ ok: true });
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
});

afterAll(() => {
  dom.window.close();
  vi.unstubAllGlobals();
});

describe('browser settings audit fixes', () => {
  it('loads the real extension probe and removes unsupported shell controls', async () => {
    const pending = deferred<{ installed: boolean; extensions: Array<{ browser: string; extensionId: string; name: string }> }>();
    mocks.detect.mockReturnValue(pending.promise);
    await render();
    expect(container.textContent).toContain('正在检测浏览器扩展');
    expect(button('刷新浏览器扩展状态').disabled).toBe(true);
    expect(container.textContent).not.toContain('启用内置浏览器');
    expect(container.textContent).not.toContain('浏览引擎');
    expect(container.textContent).not.toContain('阻止弹出窗口');
    expect(container.textContent).not.toContain('默认主页');
    await act(async () => pending.resolve({ installed: false, extensions: [] }));
    expect(container.textContent).toContain('未安装浏览器扩展程序');
    expect(button('安装 Google Chrome 扩展').disabled).toBe(false);
    expect(button('安装 Microsoft Edge 扩展').disabled).toBe(false);
  });

  it('opens the matching extension store and reports a rejected external open', async () => {
    mocks.detect.mockResolvedValue({ installed: false, extensions: [] });
    mocks.openExternal.mockResolvedValueOnce({ ok: false, error: '系统浏览器不可用' });
    await render();
    await act(async () => button('安装 Google Chrome 扩展').click());
    expect(mocks.openExternal).toHaveBeenCalledTimes(1);
    expect(mocks.openExternal).toHaveBeenLastCalledWith('https://chromewebstore.google.com/search/yoycode');
    expect(container.querySelector('[role="alert"]')?.textContent).toContain('系统浏览器不可用');
    expect(button('安装 Google Chrome 扩展').disabled).toBe(false);
  });

  it('shows installed state and keeps the installed action inert', async () => {
    mocks.detect.mockResolvedValue({ installed: true, extensions: [{ browser: 'chrome', extensionId: 'id', name: 'YOYcode' }] });
    await render();
    expect(container.textContent).toContain('扩展已安装');
    expect(button('Google Chrome 扩展已安装').disabled).toBe(true);
    expect(button('安装 Microsoft Edge 扩展').disabled).toBe(false);
    expect(mocks.openExternal).not.toHaveBeenCalled();
  });

  it('keeps a readable detection error and retries the actual probe', async () => {
    mocks.detect.mockRejectedValueOnce(new Error('profile locked')).mockResolvedValueOnce({ installed: false, extensions: [] });
    await render();
    expect(container.querySelector('[role="alert"]')?.textContent).toContain('profile locked');
    await act(async () => button('重试').click());
    expect(mocks.detect).toHaveBeenCalledTimes(2);
    expect(container.textContent).toContain('未安装浏览器扩展程序');
    expect(container.querySelector('[role="alert"]')).toBeNull();
  });

  it('ignores a stale probe result after a newer refresh starts', async () => {
    const first = deferred<{ installed: boolean; extensions: Array<{ browser: string; extensionId: string; name: string }> }>();
    const second = deferred<{ installed: boolean; extensions: Array<{ browser: string; extensionId: string; name: string }> }>();
    mocks.detect.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
    await act(async () => root.render(<StrictMode><BrowserSettings /></StrictMode>));
    expect(mocks.detect).toHaveBeenCalledTimes(2);
    await act(async () => first.resolve({ installed: true, extensions: [{ browser: 'chrome', extensionId: 'old', name: 'old' }] }));
    expect(container.textContent).toContain('正在检测浏览器扩展');
    await act(async () => second.resolve({ installed: false, extensions: [] }));
    expect(container.textContent).toContain('未安装浏览器扩展程序');
    expect(container.textContent).not.toContain('扩展已安装');
  });
});
