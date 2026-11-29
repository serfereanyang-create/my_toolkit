// @vitest-environment jsdom
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { describe, expect, it, vi } from 'vitest';

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const open = vi.fn().mockResolvedValue({ ok: true });
vi.mock('../lib/ipc', () => ({ desktop: { bootAppearance: { platform: 'win32' }, windowMenu: { open: (...args: unknown[]) => open(...args) } } }));
const { WindowToolbar } = await import('./WindowToolbar');

describe('window toolbar', () => {
  it('opens the four real menu IDs and exposes navigation without a brand title', async () => {
    const container = document.createElement('div');
    document.body.append(container);
    const root = createRoot(container);
    const back = vi.fn(), forward = vi.fn(), sidebar = vi.fn(), onError = vi.fn();
    try {
      await act(async () => root.render(createElement(WindowToolbar, { canGoBack: true, canGoForward: false, sidebarOpen: true, onBack: back, onForward: forward, onToggleSidebar: sidebar, onError })));
      expect(container.textContent).toBe('文件编辑视图帮助');
      expect(container.textContent).not.toContain('YOYcode');
      expect(container.querySelector<HTMLButtonElement>('[aria-label="前进"]')?.disabled).toBe(true);
      await act(async () => {
        container.querySelector<HTMLButtonElement>('[aria-label="后退"]')!.click();
        container.querySelector<HTMLButtonElement>('[aria-label="切换侧栏"]')!.click();
      });
      expect(back).toHaveBeenCalledOnce();
      expect(sidebar).toHaveBeenCalledOnce();
      for (const menu of ['file', 'edit', 'view', 'help']) {
        await act(async () => container.querySelector<HTMLButtonElement>(`[data-window-menu="${menu}"]`)!.click());
        expect(open).toHaveBeenLastCalledWith(menu, { x: 0, y: 0 });
      }
      open.mockRejectedValueOnce(new Error('menu failed'));
      await act(async () => container.querySelector<HTMLButtonElement>('[data-window-menu="file"]')!.click());
      expect(onError).toHaveBeenCalledWith(expect.objectContaining({ message: 'menu failed' }));
    } finally { await act(async () => root.unmount()); container.remove(); }
  });
});
