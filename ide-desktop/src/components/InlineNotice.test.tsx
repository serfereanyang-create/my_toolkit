// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
vi.mock('../lib/ipc', () => ({ desktop: {} }));
vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
import { InlineNotice } from './InlineNotice';
import { appNotice } from './ToastLayer';

it('keeps actionable failures in the page without task completion popups', async () => {
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  try {
    await act(async () => root.render(<InlineNotice />));
    await act(async () => appNotice('任务完成', 'ok', 'success'));
    expect(host.textContent).toBe('');
    await act(async () => appNotice('运行提示', '(node:38820) ExperimentalWarning: Importing JSON modules is an experimental feature and might change at any time', 'error'));
    expect(host.textContent).toBe('');
    await act(async () => appNotice('文件保存失败', '磁盘只读', 'error'));
    expect(host.querySelector('[role="status"]')?.textContent).toContain('磁盘只读');
    expect(host.querySelector('.toast-layer')).toBeNull();
    await act(async () => host.querySelector('button')!.click());
    expect(host.textContent).toBe('');
  } finally {
    await act(async () => root.unmount());
    host.remove();
  }
});
