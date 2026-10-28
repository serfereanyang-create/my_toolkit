/**
 * Harness for scripts/bg-panel-smoke.cjs: renders BackgroundBrowserPanel with a
 * recording stand-in for the desktop bridge.
 *
 * `desktop` in src/lib/ipc.ts is captured from window.zcodeDesktop at module
 * evaluation time, so the stub is installed first and the component imported
 * dynamically afterwards. Calls are recorded on window.__calls so the smoke
 * script can assert which tool was invoked with which arguments.
 */
import React from 'react';
import { createRoot } from 'react-dom/client';
import '../src/styles.css';
import '../src/workspace-shell.css';
import '../src/background-browser.css';

type Call = { tool: string; input: Record<string, unknown> };

const calls: Call[] = [];
const revealed: string[] = [];
const openedIds: string[] = [];
let browserId: string | undefined;

function reply(tool: string, input: Record<string, unknown>) {
  if (tool === 'background_browser_open') {
    const id = openedIds.length === 0 ? 'browser_test' : `browser_test_${openedIds.length + 1}`;
    openedIds.push(id);
    return { ok: true, output: `已在隐藏浏览器中打开 ${String(input.url ?? input.path)}。`, data: { browserId: id, url: String(input.url ?? ''), hidden: true } };
  }
  if (tool === 'background_browser_navigate') {
    return { ok: true, output: `已导航到 ${String(input.url)}。`, data: { browserId, url: String(input.url), hidden: true } };
  }
  if (tool === 'background_browser_inspect') {
    return {
      ok: true,
      output: ['页面：https://example.com/start', '标题：Library', '', '可见文本：', 'Library', 'Paper'].join('\n'),
      data: {
        browserId,
        links: [
          { href: 'https://example.com/paper.pdf', text: 'Download the paper' },
          { href: 'https://example.com/next', text: 'Next chapter' },
        ],
      },
    };
  }
  if (tool === 'background_browser_download') {
    return { ok: true, output: '已下载 paper.pdf（598 字节）到 downloads/paper.pdf。', data: { browserId, path: 'downloads/paper.pdf', armed: !input.url } };
  }
  if (tool === 'background_browser_screenshot') {
    return { ok: true, output: '截图已生成', data: { browserId, computerImage: { mediaType: 'image/png', data: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8AABAAA//8DAAf+Av0AAAAASUVORK5CYII=' } } };
  }
  return { ok: true, output: `${tool} ok`, data: { browserId } };
}

(window as unknown as { zcodeDesktop: unknown }).zcodeDesktop = {
  backgroundBrowser: {
    execute: async (tool: string, input: Record<string, unknown>) => {
      calls.push({ tool, input });
      if ((window as unknown as { __failNext?: boolean }).__failNext) {
        (window as unknown as { __failNext?: boolean }).__failNext = false;
        return { ok: false, output: '后台浏览器下载被策略拒绝：目标主机不在网络白名单内。' };
      }
      const result = reply(tool, input);
      if (result.data?.browserId && tool !== 'background_browser_close') browserId = result.data.browserId;
      if (tool === 'background_browser_close' && input.browserId === browserId) browserId = undefined;
      const pending = window as unknown as { __deferNext?: boolean; __releasePending?: () => void };
      if (pending.__deferNext) {
        pending.__deferNext = false;
        await new Promise<void>(resolve => { pending.__releasePending = resolve; });
      }
      return result;
    },
    close: async () => ({ ok: true }),
    status: async () => ({ sessions: browserId ? [{ sessionId: 'manual-background', browserId }] : [] }),
  },
  workspace: {
    reveal: async (relativePath: string) => {
      if ((window as unknown as { __rejectReveal?: boolean }).__rejectReveal) throw new Error('文件夹显示暂时失败');
      revealed.push(relativePath);
      return { ok: true };
    },
  },
  preview: { openExternal: async () => ({ ok: true }) },
};

(window as unknown as { __calls: Call[] }).__calls = calls;
(window as unknown as { __revealed: string[] }).__revealed = revealed;
(window as unknown as { __openedBrowserIds: string[] }).__openedBrowserIds = openedIds;

async function mount() {
  const { BackgroundBrowserPanel } = await import('../src/components/BackgroundBrowserPanel');
  const panel = createRoot(document.getElementById('root')!);
  (window as unknown as { __unmountBrowser: () => void }).__unmountBrowser = () => panel.render(null);
  panel.render(<BackgroundBrowserPanel />);
}

void mount();
