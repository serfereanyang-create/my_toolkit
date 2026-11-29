// @vitest-environment jsdom
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const mocks = vi.hoisted(() => ({
  catalog: vi.fn(),
  status: vi.fn(),
  workspace: vi.fn(),
}));

vi.mock('../../lib/ipc', () => ({ desktop: { plugins: mocks } }));

const { PluginsSettings } = await import('./PluginsSettings');

let root: Root | null = null;
let container: HTMLDivElement;

beforeEach(() => {
  container = document.createElement('div');
  document.body.appendChild(container);
  mocks.catalog.mockResolvedValue([]);
  mocks.status.mockResolvedValue({ plugins: [], workspaceRoot: 'C:/repo', hasGit: true, platform: 'win32' });
  mocks.workspace.mockResolvedValue([{ name: 'plugin_lint', description: 'Run project lint', risk: 'shell' }]);
});

afterEach(async () => {
  if (root) await act(async () => { root!.unmount(); });
  root = null;
  document.body.innerHTML = '';
});

describe('workspace plugin settings', () => {
  it('loads a real workspace plugin and persists disabling it', async () => {
    const savePref = vi.fn();
    root = createRoot(container);
    await act(async () => root!.render(createElement(PluginsSettings, { prefs: {}, savePref })));
    await act(async () => { await Promise.resolve(); });

    expect(container.textContent).toContain('plugin_lint');
    const toggle = container.querySelector<HTMLButtonElement>('[role="switch"][aria-label="plugin_lint"]');
    expect(toggle?.getAttribute('aria-checked')).toBe('true');
    await act(async () => { toggle?.click(); });
    expect(savePref).toHaveBeenCalledWith({ workspacePluginTools: [] });
  });
});
