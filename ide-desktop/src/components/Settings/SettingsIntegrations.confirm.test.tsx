// @vitest-environment jsdom
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const mocks = vi.hoisted(() => ({
  connectionsList: vi.fn(),
  connectionsRemove: vi.fn(),
  environmentsList: vi.fn(),
  environmentsRemove: vi.fn(),
}));

vi.mock('../../lib/ipc', () => ({
  desktop: {
    settingsIntegrations: {
      connections: { list: mocks.connectionsList, remove: mocks.connectionsRemove },
      environments: { list: mocks.environmentsList, remove: mocks.environmentsRemove },
    },
  },
}));

const { ConnectionsSettings } = await import('./ConnectionsSettings');
const { EnvironmentSettings } = await import('./EnvironmentSettings');

let root: Root | null = null;
let container: HTMLDivElement;

async function settle() {
  await act(async () => { await Promise.resolve(); });
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
}

function button(text: string): HTMLButtonElement {
  const found = [...document.body.querySelectorAll<HTMLButtonElement>('button')]
    .find((candidate) => candidate.textContent?.trim() === text || candidate.getAttribute('aria-label') === text);
  if (!found) throw new Error(`missing button: ${text}`);
  return found;
}

beforeEach(() => {
  container = document.createElement('div');
  document.body.appendChild(container);
  mocks.connectionsList.mockReset().mockResolvedValue([
    { id: 'ssh-1', label: '测试服务器', host: '127.0.0.1', user: 'alice', port: 22, identityFile: '', source: 'saved', editable: true },
  ]);
  mocks.connectionsRemove.mockReset().mockResolvedValue({ ok: true, id: 'ssh-1' });
  mocks.environmentsList.mockReset().mockResolvedValue({
    currentPath: 'C:\\repo',
    entries: [{ id: 'env-1', path: 'C:\\repo', name: 'demo', kind: 'node', packageManager: 'npm', scripts: [], exists: true, error: null }],
  });
  mocks.environmentsRemove.mockReset().mockResolvedValue({ ok: true, id: 'env-1' });
});

afterEach(async () => {
  if (root) await act(async () => { root!.unmount(); });
  root = null;
  document.body.innerHTML = '';
});

describe('settings integration destructive actions', () => {
  it('requires confirmation before removing an SSH connection', async () => {
    root = createRoot(container);
    await act(async () => root!.render(createElement(ConnectionsSettings)));
    await settle();

    await act(async () => { button('删除 测试服务器').click(); });
    expect(document.querySelector('[role="alertdialog"]')?.textContent).toContain('测试服务器');
    expect(mocks.connectionsRemove).not.toHaveBeenCalled();
    await act(async () => { button('取消').click(); });
    expect(mocks.connectionsRemove).not.toHaveBeenCalled();

    await act(async () => { button('删除 测试服务器').click(); });
    await act(async () => { button('删除连接').click(); });
    await settle();
    expect(mocks.connectionsRemove).toHaveBeenCalledWith('ssh-1');
  });

  it('requires confirmation before removing a project environment', async () => {
    root = createRoot(container);
    await act(async () => root!.render(createElement(EnvironmentSettings)));
    await settle();

    await act(async () => { button('移除 demo').click(); });
    expect(document.querySelector('[role="alertdialog"]')?.textContent).toContain('不会删除磁盘上的项目文件');
    expect(mocks.environmentsRemove).not.toHaveBeenCalled();
    await act(async () => { button('移除环境').click(); });
    await settle();
    expect(mocks.environmentsRemove).toHaveBeenCalledWith('env-1');
  });
});
