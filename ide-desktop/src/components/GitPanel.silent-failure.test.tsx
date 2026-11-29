// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createElement } from 'react';
import { act } from 'react-dom/test-utils';
import { createRoot, type Root } from 'react-dom/client';
import { initialState } from '../lib/state';
import type { AppState, TaskBoard } from '../types';

/*
 * Silent-failure regression tests for the Git panel's task-board buttons.
 *
 * boardAction used to call `void desktop.agent.taskBoardAction(action, taskId)`
 * with no session id: with one agent bridge alive the main process falls back
 * to it, but with two conversations open `bridgeFor(undefined)` returns
 * undefined, the main process throws "Agent is not started", and the click did
 * nothing at all. These tests pin both halves: the call addresses the active
 * session, and a rejection is shown in the board card.
 */

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const board: TaskBoard = {
  id: 'board_1',
  title: '计划',
  goal: '修静默失败',
  status: 'draft',
  runtimeMode: 'awaiting_confirm',
  tasks: [{ id: 't1', title: '改 App', status: 'pending', dependsOn: [] }],
};

const calls: Array<{ action: string; taskId?: string; sessionId?: string }> = [];
const prCalls: Array<{ draft?: boolean }> = [];
const mergeCalls: Array<{ target: string | number; method: string }> = [];
let rejectWith: string | null = null;

(window as unknown as Record<string, unknown>).zcodeDesktop = {
  agent: {
    taskBoardAction: async (action: string, taskId?: string, sessionId?: string) => {
      calls.push({ action, taskId, sessionId });
      if (rejectWith) throw new Error(rejectWith);
      return { ok: true };
    },
  },
  git: {
    status: async () => ({ ok: true, branch: 'main' }),
    branches: async () => ({ ok: true, current: 'main', sync: { remotes: ['origin'], tracking: { remote: 'origin', branch: 'main' }, pushDefault: 'origin' } }),
    diffStats: async () => ({ ok: true }),
    prReadiness: async () => ({ ok: true }),
    createPr: async (input: { draft?: boolean }) => { prCalls.push(input); return { ok: true, url: 'https://example.test/pr/1' }; },
    mergePr: async (target: string | number, method: 'merge' | 'squash' | 'rebase') => { mergeCalls.push({ target, method }); return { ok: true, target: String(target), method }; },
  },
};

// Layout APIs jsdom lacks; the panel only uses them for measurement.
(globalThis as unknown as Record<string, unknown>).ResizeObserver ??= class {
  observe() {}
  unobserve() {}
  disconnect() {}
  takeRecords() { return []; }
};

const { GitPanel } = await import('./GitPanel');

let container: HTMLDivElement;
let root: Root | null = null;

async function settle() {
  await act(async () => { await Promise.resolve(); });
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
}

async function renderPanel(activeSessionId: string | null, draftPr = true) {
  const state = { ...initialState, workspaceRoot: 'D:/fake-workspace', taskBoard: board, activeSessionId } as AppState;
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => { root!.render(createElement(GitPanel, { state, draftPr })); });
  await settle();
}

async function click(element: HTMLElement) {
  await act(async () => { element.click(); });
  await settle();
}

function button(text: string): HTMLButtonElement {
  const element = [...document.body.querySelectorAll<HTMLButtonElement>('button')]
    .find((candidate) => candidate.textContent?.includes(text));
  if (!element) throw new Error(`missing button: ${text}`);
  return element;
}

beforeEach(() => { calls.length = 0; prCalls.length = 0; mergeCalls.length = 0; rejectWith = null; });

afterEach(async () => {
  if (root) await act(async () => { root!.unmount(); });
  root = null;
  document.body.innerHTML = '';
});

describe('GitPanel task-board actions', () => {
  it('addresses the active session instead of relying on the single-bridge fallback', async () => {
    await renderPanel('sess_active');
    await click(button('确认执行计划'));
    expect(calls).toEqual([{ action: 'confirm', taskId: undefined, sessionId: 'sess_active' }]);
  });

  it('reports a rejected task-board write in the board card', async () => {
    rejectWith = 'Agent is not started';
    await renderPanel('sess_active');
    await click(button('确认执行计划'));
    const alert = container.querySelector('.gtx-card .gtx-error[role="alert"]');
    expect(alert?.textContent).toContain('任务计划操作失败');
    expect(alert?.textContent).toContain('Agent is not started');
  });

  it('passes no session id when none is bound (fresh chat)', async () => {
    await renderPanel(null);
    await click(button('确认执行计划'));
    expect(calls).toEqual([{ action: 'confirm', taskId: undefined, sessionId: undefined }]);
  });
});

describe('GitPanel Git preferences', () => {
  it.each([true, false])('uses the persisted draft PR preference as the form default: %s', async (draftPr) => {
    await renderPanel('sess_active', draftPr);
    await click(button('发起 PR'));
    const checkbox = container.querySelector<HTMLInputElement>('.gtx-pr-draft input');
    expect(checkbox?.checked).toBe(draftPr);
  });

  it('requires explicit confirmation before merging a created PR', async () => {
    await renderPanel('sess_active', false);
    await click(button('发起 PR'));
    const title = container.querySelector<HTMLInputElement>('.gtx-pr-input');
    if (!title) throw new Error('missing PR title input');
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
    setter?.call(title, '修复测试 PR');
    title.dispatchEvent(new Event('input', { bubbles: true }));
    await click(button('创建 PR'));
    expect(mergeCalls).toEqual([]);
    await click(button('按设置合并'));
    expect(mergeCalls).toEqual([]);
    await click(button('确认合并'));
    expect(mergeCalls).toEqual([{ target: 'https://example.test/pr/1', method: 'merge' }]);
    expect(container.textContent).toContain('PR 已合并');
  });
});
