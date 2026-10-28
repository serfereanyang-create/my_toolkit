// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createElement } from 'react';
import { act } from 'react-dom/test-utils';
import { createRoot, type Root } from 'react-dom/client';

/*
 * Silent-failure regression tests for the save-history panel.
 *
 * Both row buttons call their handler with `void`: a rejected
 * history.remove/clear used to leave the snapshot listed and say nothing. The
 * panel already renders `error` in a .hist-error banner (refresh / restore use
 * it), so these assert that a failed remove/clear lands there.
 */

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

type Result = { ok: boolean; error?: string };
const failures: Record<'remove' | 'clear', string | null> = { remove: null, clear: null };

const file = { path: 'D:/ws/src/a.ts', count: 2, lastTs: Date.now(), totalBytes: 2048 };
const entry = { id: 'snap_1', ts: Date.now(), size: 1024 };

const history = {
  tracked: async () => [file],
  list: async () => [entry],
  read: async () => ({ ok: true, content: 'x' }),
  restore: async (): Promise<Result> => ({ ok: true }),
  remove: async (): Promise<Result> => {
    if (failures.remove) throw new Error(failures.remove);
    return { ok: true };
  },
  clear: async (): Promise<Result> => {
    if (failures.clear) throw new Error(failures.clear);
    return { ok: true };
  },
};

(window as unknown as Record<string, unknown>).zcodeDesktop = { history };

const { FileHistoryPanel } = await import('./FileHistoryPanel');

let container: HTMLDivElement;
let root: Root | null = null;

async function settle() {
  await act(async () => { await Promise.resolve(); });
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
}

async function renderPanel() {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => { root!.render(createElement(FileHistoryPanel, { onOpenFile: () => {} })); });
  await settle();
}

async function click(element: HTMLElement) {
  await act(async () => { element.click(); });
  await settle();
}

function button(selector: string): HTMLButtonElement {
  const element = container.querySelector<HTMLButtonElement>(selector);
  if (!element) throw new Error(`missing element: ${selector}`);
  return element;
}

function errorText(): string {
  return container.querySelector('.hist-error')?.textContent ?? '';
}

beforeEach(() => { failures.remove = null; failures.clear = null; });

afterEach(async () => {
  if (root) await act(async () => { root!.unmount(); });
  root = null;
  document.body.innerHTML = '';
});

describe('FileHistoryPanel write failures', () => {
  it('remove: shows 删除快照失败 and keeps the snapshot listed', async () => {
    failures.remove = 'EACCES: permission denied, unlink snap_1';
    await renderPanel();
    await click(button('.hist-file-head'));
    expect(container.querySelectorAll('.hist-snap').length).toBe(1);
    const removeButton = container.querySelector<HTMLButtonElement>('button[title="删除此快照"]')!;
    await click(removeButton);
    expect(errorText()).toContain('删除快照失败');
    expect(errorText()).toContain('EACCES: permission denied');
    expect(container.querySelectorAll('.hist-snap').length).toBe(1);
  });

  it('clear: shows 清除历史失败 when the confirmed clear rejects', async () => {
    failures.clear = 'EBUSY: history file is locked';
    await renderPanel();
    const clearButton = container.querySelector<HTMLButtonElement>('button[title="清除该文件历史"]')!;
    await click(clearButton);
    const confirm = [...document.querySelectorAll<HTMLButtonElement>('.confirm-dialog-confirm')]
      .find((element) => element.textContent?.includes('清除历史'));
    expect(confirm).toBeTruthy();
    await click(confirm!);
    expect(errorText()).toContain('清除历史失败');
    expect(errorText()).toContain('EBUSY: history file is locked');
  });

  it('a successful remove reports nothing', async () => {
    await renderPanel();
    await click(button('.hist-file-head'));
    await click(container.querySelector<HTMLButtonElement>('button[title="删除此快照"]')!);
    expect(errorText()).toBe('');
  });
});
