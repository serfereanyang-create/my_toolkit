import { describe, expect, it, vi } from 'vitest';
import { createElement } from 'react';
import type { ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

/*
 * The four "still reading" surfaces shipped without a live region: a screen
 * reader met them as ordinary text and only announced them if the user
 * happened to navigate onto them. These tests pin the fix at both ends:
 *
 *   - the shared `EmptyState` must carry `role="status"` on its loading branch
 *     and must NOT carry it on the empty / error branches, because it draws all
 *     three and a live region on a settled panel re-announces every render;
 *   - each of the three page-local wait messages (plugins catalog, usage
 *     records, extension check) carries it on the node that holds the text.
 *
 * Static markup is the repo's component-test idiom (`ContextSidebar.test.tsx`,
 * `RuntimeStatus`): effects do not run, so every page below renders in its
 * initial state, which is exactly the loading state being tested.
 */

vi.mock('../../lib/ipc', () => ({
  desktop: {
    sessions: {
      listArchived: () => new Promise(() => {}),
      archive: async () => ({ ok: true }),
      delete: async () => ({ ok: true }),
    },
    sessionCleanup: {
      analyze: () => new Promise(() => {}),
      deleteFiles: async () => ({ deleted: [], skipped: [] }),
    },
    usage: {
      summary: () => new Promise(() => {}),
      hourly: () => new Promise(() => {}),
      cachePrediction: () => new Promise(() => {}),
      records: () => new Promise(() => {}),
    },
    plugins: {
      catalog: () => new Promise(() => {}),
      status: () => new Promise(() => {}),
      workspace: () => new Promise(() => {}),
    },
    // The extension probe never settles, so the page stays on 检测中…
    computer: { detectBrowserExtension: () => new Promise(() => {}) },
    backgroundApp: { close: async () => ({ ok: true }) },
  },
}));

import { EmptyState } from './controls';
import { ArchivedSettings } from './ArchivedSettings';
import { UsageSettings } from './UsageSettings';
import { PluginsSettings } from './PluginsSettings';
import { ComputerSettings } from './ComputerSettings';

const render = (element: ReactNode) => renderToStaticMarkup(createElement('div', null, element));

/** Every node in the static markup that is announced as a live region. */
function liveRegions(html: string): string[] {
  return [...html.matchAll(/<[^>]*role="status"[^>]*>/g)].map((match) => match[0]);
}

const prefs = { pluginsEnabled: [], computerExecutionMode: 'background' as const };
const savePref = () => {};

describe('EmptyState live region', () => {
  it('announces the loading branch politely', () => {
    const html = render(createElement(EmptyState, { title: '正在加载已归档的聊天...', loading: true }));
    const regions = liveRegions(html);
    expect(regions).toHaveLength(1);
    expect(regions[0]).toContain('aria-live="polite"');
    // The text must live inside the region, not beside it.
    expect(html.indexOf('正在加载已归档的聊天')).toBeGreaterThan(html.indexOf('role="status"'));
  });

  it('is silent on the empty branch', () => {
    const html = render(createElement(EmptyState, {
      title: '没有已归档的聊天',
      description: '从会话右键菜单归档的聊天会显示在此处',
    }));
    expect(html).toContain('没有已归档的聊天');
    expect(html).not.toContain('role="status"');
    expect(html).not.toContain('aria-live');
  });

  it('is silent on the icon empty branch (usage page)', () => {
    const html = render(createElement(EmptyState, {
      icon: createElement('svg'),
      title: '暂无真实用量数据',
      description: '发起对话后在这里查看每日用量',
    }));
    expect(html).not.toContain('role="status"');
  });
});

describe('settings pages announce their loading states', () => {
  it('archived page: the 正在加载 EmptyState is a live region', () => {
    const html = render(createElement(ArchivedSettings));
    const regions = liveRegions(html);
    expect(regions).toHaveLength(1);
    expect(regions[0]).toContain('aria-live="polite"');
    expect(html).toContain('正在加载已归档的聊天...');
    // The settled branches share the class but not the role.
    expect(html).not.toContain('没有已归档的聊天');
  });

  it('usage page: the summary loading EmptyState is a live region', () => {
    const html = render(createElement(UsageSettings));
    expect(liveRegions(html)).toHaveLength(1);
    expect(html).toContain('正在加载用量数据…');
  });

  it('plugins page: the catalog placeholder is a live region', () => {
    const html = render(createElement(PluginsSettings, { prefs, savePref }));
    const regions = liveRegions(html);
    expect(regions).toHaveLength(1);
    expect(regions[0]).toContain('aria-live="polite"');
    expect(html).toContain('插件目录加载中…');
    // 插件目录为空 renders the same class and must stay out of the live region.
    expect(html).not.toContain('插件目录为空');
  });

  it('computer page: both extension rows announce 检测中', () => {
    const html = render(createElement(ComputerSettings, { prefs, savePref }));
    // Background app/browser workbenches are agent-internal capabilities. They
    // must not be mounted in the user-facing settings page.
    expect(html).not.toContain('后台应用工作台');
    expect(html).not.toContain('后台网页工作台');
    expect(html).not.toContain('background-browser-panel');
    const waiting = [...html.matchAll(/<span role="status" aria-live="polite">[\s\S]{0,200}?检测中…/g)];
    // Chrome + Edge, one each; the settled rows (任意应用, Excel) stay plain.
    expect(waiting).toHaveLength(2);
    expect(html.match(/检测中…/g)).toHaveLength(2);
    expect(html).not.toContain('未安装浏览器扩展程序');
  });
});
