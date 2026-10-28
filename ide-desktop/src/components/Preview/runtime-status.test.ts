import { describe, expect, it, vi } from 'vitest';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { PreviewTab, ProjectDescriptor } from '../../types';
import { runtimeFailureMessage, runtimeRetryMode } from '../../lib/runtimePreview';

vi.mock('../../lib/ipc', () => ({
  desktop: {
    preview: {
      onLog: () => () => {},
    },
  },
}));

import { RuntimeStatus } from './RuntimeStatus';

const descriptor = (recommendedScript: string | null): ProjectDescriptor => ({
  absolutePath: 'C:/workspace/site',
  relativePath: 'site',
  name: 'site',
  framework: recommendedScript ? 'vite' : 'static',
  pkgManager: 'npm',
  lockfile: null,
  hasNodeModules: true,
  scripts: recommendedScript ? { dev: recommendedScript } : {},
  recommendedScript,
  staticEntry: recommendedScript ? null : 'index.html',
  needsInstall: false,
  token: 'preview-token',
});

const errorTab = (recommendedScript: string | null): PreviewTab => ({
  id: 'preview-web',
  title: 'site',
  kind: 'web',
  descriptor: descriptor(recommendedScript),
  status: 'error',
  error: '启动失败',
  zoom: 1,
  fitWidth: true,
});

describe('runtime preview retry mode', () => {
  it('retries a project without a script through the static server', () => {
    expect(runtimeRetryMode({ recommendedScript: null })).toBe('static');
  });

  it('retries a project with a recommended script through its dev server', () => {
    expect(runtimeRetryMode({ recommendedScript: 'dev' })).toBe('dev');
  });

  it('turns thrown IPC failures into readable retry text', () => {
    expect(runtimeFailureMessage(new Error('连接被拒绝'))).toBe('连接被拒绝');
    expect(runtimeFailureMessage({})).toBe('预览启动失败');
  });

  it('labels the visible retry action according to the project type', () => {
    const staticHtml = renderToStaticMarkup(createElement(RuntimeStatus, {
      tab: errorTab(null),
      dispatch: () => {},
      workspaceRoot: 'C:/workspace',
    }));
    const devHtml = renderToStaticMarkup(createElement(RuntimeStatus, {
      tab: errorTab('dev'),
      dispatch: () => {},
      workspaceRoot: 'C:/workspace',
    }));
    expect(staticHtml).toContain('重试静态预览');
    expect(devHtml).toContain('重试开发服务器');
  });
});
