// @vitest-environment jsdom
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DesktopSettings } from '../../types';

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

vi.mock('../../lib/ipc', () => ({
  desktop: { connectivity: { test: vi.fn() } },
}));

const { ModelSettings } = await import('./ModelSettings');

const settings: DesktopSettings = {
  activeProviderId: 'custom_a',
  approval: 'ask',
  recentWorkspaces: [],
  providers: [
    { id: 'custom_a', type: 'custom', label: '主供应商', model: 'a', baseUrl: 'https://a.example/v1', apiFormat: 'openai-chat', models: [{ id: 'a' }] },
    { id: 'custom_b', type: 'custom', label: '备用供应商', model: 'b', baseUrl: 'https://b.example/v1', apiFormat: 'openai-chat', models: [{ id: 'b' }] },
  ],
};

let root: Root | null = null;
let container: HTMLDivElement;

function button(label: string): HTMLButtonElement {
  const found = [...document.body.querySelectorAll<HTMLButtonElement>('button')]
    .find((candidate) => candidate.getAttribute('aria-label') === label || candidate.textContent?.trim() === label);
  if (!found) throw new Error(`missing button: ${label}`);
  return found;
}

function dialogButton(label: string): HTMLButtonElement {
  const dialog = document.querySelector('[role="alertdialog"]');
  const found = [...(dialog?.querySelectorAll<HTMLButtonElement>('button') ?? [])]
    .find((candidate) => candidate.textContent?.trim() === label);
  if (!found) throw new Error(`missing dialog button: ${label}`);
  return found;
}

async function setInput(placeholder: string, value: string) {
  const input = document.querySelector<HTMLInputElement>(`input[placeholder="${placeholder}"]`);
  expect(input).not.toBeNull();
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set?.call(input, value);
    input!.dispatchEvent(new Event('input', { bubbles: true }));
  });
}

beforeEach(() => {
  container = document.createElement('div');
  document.body.appendChild(container);
});

describe('ModelSettings model identity and context', () => {
  const catalogSettings = (): DesktopSettings => ({
    ...settings,
    providers: [{
      ...settings.providers[0],
      models: [
        { id: 'a', contextWindow: 128000, inputPricePerM: 0.1, callMode: 'non-streaming', maxOutputTokens: 8192 },
        { id: 'other', contextWindow: 64000 },
      ],
    }],
  });

  it('edits the context of one model without displaying prices or losing saved metadata', async () => {
    const onSave = vi.fn();
    root = createRoot(container);
    await act(async () => root!.render(createElement(ModelSettings, { settings: catalogSettings(), onSave, onSaveKey: vi.fn() })));
    expect(document.querySelector('.model-price-badge')).toBeNull();
    await act(async () => { button('编辑').click(); });
    expect(document.querySelectorAll('.model-edit-grid-simple input')).toHaveLength(2);
    expect(document.querySelector('input[placeholder*="$/1M"]')).toBeNull();
    await setInput('上下文 (如 128000)', '272000');
    await act(async () => { button('确认').click(); });
    const saved = onSave.mock.calls.at(-1)?.[0] as DesktopSettings;
    expect(saved.providers[0].models).toEqual([
      { id: 'a', contextWindow: 272000, inputPricePerM: 0.1, callMode: 'non-streaming', maxOutputTokens: 8192 },
      { id: 'other', contextWindow: 64000 },
    ]);
  });

  it('adds a model ID and its context without price configuration', async () => {
    const onSave = vi.fn();
    root = createRoot(container);
    await act(async () => root!.render(createElement(ModelSettings, { settings: catalogSettings(), onSave, onSaveKey: vi.fn() })));
    await act(async () => { button('添加模型').click(); });
    expect(document.querySelectorAll('.model-edit-grid-simple input')).toHaveLength(2);
    expect(document.querySelector('input[placeholder*="$/1M"]')).toBeNull();
    await setInput('模型 ID (如 gpt-4o)', 'deepseek-v4.1-flash');
    await setInput('上下文 (如 128000)', '272000');
    await act(async () => { button('确认').click(); });
    const saved = onSave.mock.calls.at(-1)?.[0] as DesktopSettings;
    expect(saved.providers[0].models?.at(-1)).toEqual({ id: 'deepseek-v4.1-flash', contextWindow: 272000 });
  });

  it.each(['0', '-1', '1.5', '9007199254740992'])('rejects invalid context %s and preserves the edit form', async (value) => {
    const onSave = vi.fn();
    root = createRoot(container);
    await act(async () => root!.render(createElement(ModelSettings, { settings: catalogSettings(), onSave, onSaveKey: vi.fn() })));
    await act(async () => { button('编辑').click(); });
    await setInput('上下文 (如 128000)', value);
    await act(async () => { button('确认').click(); });
    expect(document.querySelector('[role="alert"]')?.textContent).toContain('上下文长度必须为正整数');
    expect(document.querySelector('.model-row.editing')).not.toBeNull();
    expect(onSave).not.toHaveBeenCalled();
  });

  it('allows clearing a context override', async () => {
    const onSave = vi.fn();
    root = createRoot(container);
    await act(async () => root!.render(createElement(ModelSettings, { settings: catalogSettings(), onSave, onSaveKey: vi.fn() })));
    await act(async () => { button('编辑').click(); });
    await setInput('上下文 (如 128000)', '');
    await act(async () => { button('确认').click(); });
    const saved = onSave.mock.calls.at(-1)?.[0] as DesktopSettings;
    expect(saved.providers[0].models?.[0].contextWindow).toBeUndefined();
    expect(saved.providers[0].models?.[1].contextWindow).toBe(64000);
  });
});

afterEach(async () => {
  if (root) await act(async () => { root!.unmount(); });
  root = null;
  document.body.innerHTML = '';
});

describe('ModelSettings provider removal', () => {
  it('requires confirmation and keeps the provider when cancelled', async () => {
    const onSave = vi.fn();
    root = createRoot(container);
    await act(async () => root!.render(createElement(ModelSettings, { settings, onSave, onSaveKey: vi.fn() })));

    await act(async () => { button('删除供应商').click(); });
    expect(document.querySelector('[role="alertdialog"]')?.textContent).toContain('删除供应商“主供应商”');
    expect(onSave).not.toHaveBeenCalled();

    await act(async () => { button('取消').click(); });
    expect(document.querySelector('[role="alertdialog"]')).toBeNull();
    expect(container.textContent).toContain('主供应商');
    expect(onSave).not.toHaveBeenCalled();
  });

  it('removes the provider only after confirmation and falls back activeProviderId', async () => {
    const onSave = vi.fn();
    root = createRoot(container);
    await act(async () => root!.render(createElement(ModelSettings, { settings, onSave, onSaveKey: vi.fn() })));

    await act(async () => { button('删除供应商').click(); });
    await act(async () => { dialogButton('删除供应商').click(); });

    expect(onSave).toHaveBeenCalledTimes(1);
    expect(onSave.mock.calls[0][0]).toMatchObject({
      activeProviderId: 'custom_b',
      providers: [settings.providers[1]],
    });
    expect(document.querySelector('[role="alertdialog"]')).toBeNull();
  });

  it('persists the model advanced configuration from the edit form', async () => {
    const onSave = vi.fn();
    root = createRoot(container);
    await act(async () => root!.render(createElement(ModelSettings, { settings, onSave, onSaveKey: vi.fn() })));

    await act(async () => { button('编辑').click(); });
    const maxOutput = document.querySelector<HTMLInputElement>('input[placeholder="未限制"]');
    expect(maxOutput).not.toBeNull();
    await act(async () => {
      const setValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
      setValue?.call(maxOutput, '12100');
      maxOutput!.dispatchEvent(new Event('input', { bubbles: true }));
      maxOutput!.dispatchEvent(new Event('change', { bubbles: true }));
      button('图片').click();
      button('确认').click();
    });

    expect(onSave).toHaveBeenCalled();
    const saved = onSave.mock.calls.at(-1)?.[0] as DesktopSettings;
    const model = saved.providers.find((provider) => provider.id === 'custom_a')?.models?.[0];
    expect(model?.maxOutputTokens).toBe(12100);
  });
});
