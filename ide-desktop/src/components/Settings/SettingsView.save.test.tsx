// @vitest-environment jsdom
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DesktopSettings } from '../../types';

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

vi.mock('./GeneralSettings', () => ({
  GeneralSettings: (props: { savePref: (patch: Record<string, unknown>) => void }) => createElement('div', null,
    createElement('button', {
      type: 'button',
      onClick: () => props.savePref({ 'gen.plugins': false }),
    }, '触发设置保存'),
    createElement('button', {
      type: 'button',
      onClick: () => props.savePref({ 'gen.sounds': false }),
    }, '触发第二个设置保存'),
  ),
}));
vi.mock('./AppearanceSettings', () => ({ AppearanceSettings: () => null }));
vi.mock('./PersonalizeSettings', () => ({ PersonalizeSettings: () => null }));
vi.mock('./ShortcutsSettings', () => ({ ShortcutsSettings: () => null }));
vi.mock('./PluginsSettings', () => ({ PluginsSettings: () => null }));
vi.mock('./BrowserSettings', () => ({ BrowserSettings: () => null }));
vi.mock('./ComputerSettings', () => ({ ComputerSettings: () => null }));
vi.mock('./HooksSettings', () => ({ HooksSettings: () => null }));
vi.mock('./ConnectionsSettings', () => ({ ConnectionsSettings: () => null }));
vi.mock('./GitSettings', () => ({ GitSettings: () => null }));
vi.mock('./EnvironmentSettings', () => ({ EnvironmentSettings: () => null }));
vi.mock('./WorktreesSettings', () => ({ WorktreesSettings: () => null }));
vi.mock('./ArchivedSettings', () => ({ ArchivedSettings: () => null }));
vi.mock('./ModelSettings', () => ({ ModelSettings: () => null }));
vi.mock('./UsageSettings', () => ({ UsageSettings: () => null }));

const { SettingsView } = await import('./SettingsView');

const baseSettings: DesktopSettings = {
  activeProviderId: 'mock',
  approval: 'ask',
  providers: [],
  recentWorkspaces: [],
  preferences: {},
};

let root: Root | null = null;
let container: HTMLDivElement;

async function settle() {
  await act(async () => { await Promise.resolve(); });
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
}

beforeEach(() => {
  container = document.createElement('div');
  document.body.appendChild(container);
});

afterEach(async () => {
  if (root) await act(async () => { root!.unmount(); });
  root = null;
  document.body.innerHTML = '';
});

describe('SettingsView save pipeline', () => {
  it('shows a rejected settings write and retries the same snapshot', async () => {
    const onSave = vi.fn()
      .mockRejectedValueOnce(new Error('设置文件只读'))
      .mockResolvedValueOnce(undefined);
    root = createRoot(container);
    await act(async () => {
      root!.render(createElement(SettingsView, {
        settings: baseSettings,
        onBack: vi.fn(),
        onSave,
        onSaveKey: vi.fn(),
        initialPage: 'general',
      }));
    });

    const trigger = [...container.querySelectorAll<HTMLButtonElement>('button')]
      .find((button) => button.textContent === '触发设置保存');
    if (!trigger) throw new Error('missing save trigger');
    await act(async () => { trigger.click(); });
    await settle();

    expect(container.querySelector('[role="alert"]')?.textContent).toContain('设置文件只读');
    const retry = [...container.querySelectorAll<HTMLButtonElement>('button')]
      .find((button) => button.textContent === '重试');
    if (!retry) throw new Error('missing retry button');
    await act(async () => { retry.click(); });
    await settle();

    expect(onSave).toHaveBeenCalledTimes(2);
    expect(onSave.mock.calls[0][0]).toEqual(onSave.mock.calls[1][0]);
    expect(container.querySelector('[role="alert"]')).toBeNull();
    expect(container.querySelector('[role="status"]')?.textContent).toContain('设置已保存');
  });

  it('merges rapid preference changes from the latest local snapshot', async () => {
    const onSave = vi.fn().mockImplementation((_next: DesktopSettings) => new Promise<undefined>(() => undefined));
    root = createRoot(container);
    await act(async () => {
      root!.render(createElement(SettingsView, {
        settings: baseSettings,
        onBack: vi.fn(),
        onSave,
        onSaveKey: vi.fn(),
        initialPage: 'general',
      }));
    });

    const buttons = [...container.querySelectorAll<HTMLButtonElement>('button')];
    const first = buttons.find((button) => button.textContent === '触发设置保存');
    const second = buttons.find((button) => button.textContent === '触发第二个设置保存');
    if (!first || !second) throw new Error('missing rapid save triggers');
    await act(async () => {
      first.click();
      second.click();
    });

    expect(onSave).toHaveBeenCalledTimes(2);
    expect(onSave.mock.calls[1][0]).toMatchObject({
      preferences: { 'gen.plugins': false, 'gen.sounds': false },
    });
  });
});
