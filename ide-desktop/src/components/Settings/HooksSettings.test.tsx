// @vitest-environment jsdom
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { HookConfig } from '../../lib/hooks';

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const mocks = vi.hoisted(() => ({
  get: vi.fn(),
  set: vi.fn(),
  validate: vi.fn(),
}));

vi.mock('../../lib/ipc', () => ({ desktop: { hooks: mocks } }));

const { HooksSettings } = await import('./HooksSettings');

const config: HookConfig = {
  version: 1,
  enabled: false,
  beforeTool: { enabled: true, command: '', timeoutMs: 5000 },
  afterTool: { enabled: true, command: '', timeoutMs: 5000 },
  onError: { enabled: true, command: '', timeoutMs: 5000 },
};

let root: Root | null = null;
let container: HTMLDivElement;

async function settle() {
  await act(async () => { await Promise.resolve(); });
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
}

function button(text: string): HTMLButtonElement {
  const found = [...document.body.querySelectorAll<HTMLButtonElement>('button')]
    .find((candidate) => candidate.textContent?.includes(text) || candidate.getAttribute('aria-label')?.includes(text) || candidate.title.includes(text));
  if (!found) throw new Error(`missing button: ${text}`);
  return found;
}

beforeEach(() => {
  container = document.createElement('div');
  document.body.appendChild(container);
  mocks.get.mockReset().mockResolvedValue(structuredClone(config));
  mocks.set.mockReset().mockResolvedValue(structuredClone(config));
  mocks.validate.mockReset().mockResolvedValue({ ok: true, config: structuredClone(config), errors: [] });
});

afterEach(async () => {
  if (root) await act(async () => { root!.unmount(); });
  root = null;
  document.body.innerHTML = '';
});

describe('HooksSettings reload confirmation', () => {
  it('toggles the master hook switch in the rendered settings page', async () => {
    root = createRoot(container);
    await act(async () => root!.render(createElement(HooksSettings, { workspaceRoot: 'D:/repo' })));
    await settle();
    const toggle = container.querySelector<HTMLButtonElement>('button[aria-label="启用工具生命周期钩子"]');
    expect(toggle?.getAttribute('aria-checked')).toBe('false');
    await act(async () => { toggle?.click(); });
    expect(container.querySelector<HTMLButtonElement>('button[aria-label="启用工具生命周期钩子"]')?.getAttribute('aria-checked')).toBe('true');
  });

  it('does not discard dirty hook edits until the Codex dialog is confirmed', async () => {
    root = createRoot(container);
    await act(async () => root!.render(createElement(HooksSettings, { workspaceRoot: 'D:/repo' })));
    await settle();
    expect(mocks.get).toHaveBeenCalledTimes(1);

    const command = container.querySelector<HTMLInputElement>('input[aria-label="执行工具前执行命令"]');
    if (!command) throw new Error('missing hook command input');
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
    setter?.call(command, 'node check.mjs');
    await act(async () => { command.dispatchEvent(new Event('input', { bubbles: true })); });
    await settle();

    await act(async () => { button('刷新钩子配置').click(); });
    expect(mocks.get).toHaveBeenCalledTimes(1);
    expect(document.querySelector('[role="alertdialog"]')?.textContent).toContain('放弃未保存');

    await act(async () => { button('取消').click(); });
    expect(mocks.get).toHaveBeenCalledTimes(1);
    expect(command.value).toBe('node check.mjs');

    await act(async () => { button('刷新钩子配置').click(); });
    await act(async () => { button('放弃修改并重新读取').click(); });
    await settle();
    expect(mocks.get).toHaveBeenCalledTimes(2);
    expect(container.querySelector<HTMLInputElement>('input[aria-label="执行工具前执行命令"]')?.value).toBe('');
  });
});
