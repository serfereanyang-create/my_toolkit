// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createElement } from 'react';
import { act } from 'react-dom/test-utils';
import { createRoot, type Root } from 'react-dom/client';
import type { SessionMeta } from './types';

/*
 * Silent-failure regression tests for the Rail session actions.
 *
 * Rail fires `onConvoAction(...)` without awaiting it; App's handler is async,
 * so a rejected IPC write used to surface only as an unhandled promise
 * rejection — the click did nothing and said nothing. These tests mount the
 * real App (the project has no DOM test renderer of its own, but jsdom is in
 * node_modules), make one session write reject, and assert the failure is
 * shown as a chat error item — the same channel App already uses for
 * "会话桥接启动失败：…".
 */

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const SESSION: SessionMeta = {
  id: 'sess_1',
  title: '测试会话',
  pinned: false,
  updatedAt: '2026-10-28T00:00:00.000Z',
  messageCount: 1,
};

type Failure = { message: string } | null;
const failures: Record<string, Failure> = {};

const pending = <T,>() => new Promise<T>(() => {});
// Unknown namespaces are inert. A call resolves to undefined (the shape of an
// IPC read, so `.then`/`.catch`/`.finally` work); names that look like an
// event subscription return undefined, which is what a component using them
// as an effect cleanup expects React to call on unmount.
function inertNamespace(): unknown {
  const call = () => Promise.resolve(undefined);
  return new Proxy(call as unknown as object, {
    get: (_target, property) => {
      if (typeof property !== 'string') return undefined;
      if (/^(on|subscribe|watch|listen|add)/.test(property)) return () => undefined;
      return inertNamespace();
    },
    apply: () => Promise.resolve(undefined),
  });
}
const pendingNamespace = inertNamespace();

function maybeFail(branch: string, fallback: unknown) {
  const failure = failures[branch];
  if (failure) return Promise.reject(new Error(failure.message));
  return Promise.resolve(fallback);
}

const bridge: Record<string, unknown> = {
  // Never resolves: the splash stays out of the way of the boot effect and no
  // theme/settings state is needed for the Rail to render.
  settings: { get: () => pending(), onChanged: () => () => {} },
  workspace: {
    restore: async () => ({ root: 'D:/fake-workspace' }),
    getTree: () => pending(),
    open: async () => ({ canceled: true }),
  },
  agent: {
    onEvent: () => () => {},
    start: async (sessionId?: string) => ({ ok: true, sessionId: sessionId ?? SESSION.id, running: false, taskBoard: null }),
    stopSession: async () => ({ ok: true }),
    taskBoardAction: async () => ({ ok: true }),
  },
  sessions: {
    list: async () => [SESSION],
    load: async () => ({ id: SESSION.id, title: SESSION.title, messages: [], updatedAt: SESSION.updatedAt }),
    delete: () => maybeFail('delete', undefined),
    archive: () => maybeFail('archive', undefined),
    rename: () => maybeFail('rename', undefined),
    pin: () => maybeFail('pin', undefined),
    reveal: () => maybeFail('reveal', undefined),
    fork: () => maybeFail('fork', { id: 'sess_fork' }),
  },
  tags: {
    listAll: async () => ({}),
    remove: async () => ({ ok: true }),
    set: async () => ({ ok: true }),
  },
  clipboard: { write: async () => ({ ok: true }) },
  // Overrides map: an object, not undefined — App resolves chords from it.
  keybindings: { get: async () => ({}), onChanged: () => () => {} },
  messageQueue: {
    load: async () => ({ messages: [], pausedSessions: [] }),
    save: async () => ({ ok: true }),
    restore: async () => ({ messages: [], pausedSessions: [] }),
    onChanged: () => () => {},
  },
  composerDraft: {
    load: async () => [],
    save: async () => ({ ok: true }),
    flush: async () => ({ ok: true }),
  },
  history: {
    tracked: async () => [],
    list: async () => [],
  },
};

const desktopStub = new Proxy(bridge, {
  get(target, key) {
    if (key in target) return (target as Record<string | symbol, unknown>)[key];
    return pendingNamespace;
  },
});

(window as unknown as Record<string, unknown>).zcodeDesktop = desktopStub;

// jsdom ships no matchMedia; App reads it for the theme.
if (!window.matchMedia) {
  window.matchMedia = ((query: string) => ({
    matches: false, media: query, onchange: null,
    addListener() {}, removeListener() {}, addEventListener() {}, removeEventListener() {},
    dispatchEvent() { return false; },
  })) as unknown as typeof window.matchMedia;
}

// Layout observers jsdom does not implement (Composer sizes its textarea with
// one). Layout is not what these tests assert, so a no-op is enough.
for (const name of ['ResizeObserver', 'IntersectionObserver'] as const) {
  const host = globalThis as unknown as Record<string, unknown>;
  if (!host[name]) {
    host[name] = class {
      observe() {}
      unobserve() {}
      disconnect() {}
      takeRecords() { return []; }
    };
  }
}

const { default: App } = await import('./App');

let container: HTMLDivElement;
let root: Root | null = null;

async function settle() {
  await act(async () => { await Promise.resolve(); });
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
}

async function renderApp() {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => { root!.render(createElement(App)); });
  await settle();
}

function button(selector: string): HTMLButtonElement {
  const element = container.querySelector<HTMLButtonElement>(selector);
  if (!element) throw new Error(`missing element: ${selector}`);
  return element;
}

async function click(element: HTMLElement) {
  await act(async () => { element.click(); });
  await settle();
}

/** Open one session's context menu and pick the entry with this label. */
async function pickFromMenu(label: string) {
  await click(button('[aria-label="更多操作：测试会话"]'));
  const row = [...container.querySelectorAll<HTMLButtonElement>('.ctx-row')]
    .find((element) => element.textContent?.includes(label));
  if (!row) throw new Error(`missing menu entry: ${label}`);
  await click(row);
}

/** The delete entry opens Rail's own confirm overlay. */
async function confirmDialog(label: string) {
  const confirm = [...document.querySelectorAll<HTMLButtonElement>('.rename-btn-confirm')]
    .find((element) => element.textContent?.includes(label));
  if (!confirm) throw new Error(`missing confirm button: ${label}`);
  await click(confirm);
}

function errorText(): string {
  return [...container.querySelectorAll('.msg-error-text')].map((element) => element.textContent ?? '').join('\n');
}

beforeEach(() => {
  for (const key of Object.keys(failures)) delete failures[key];
});

afterEach(async () => {
  if (root) await act(async () => { root!.unmount(); });
  root = null;
  document.body.innerHTML = '';
});

describe('App session actions surface a failed write', () => {
  it('delete: reports 删除会话失败 instead of swallowing the rejection', async () => {
    failures.delete = { message: "EACCES: permission denied, unlink 'D:/fake/sessions/sess_1.json'" };
    await renderApp();
    await pickFromMenu('永久删除聊天');
    await confirmDialog('永久删除');
    expect(errorText()).toContain('删除会话失败');
    expect(errorText()).toContain('EACCES: permission denied');
    // The row stayed in the list: the write really did fail, it was not a
    // successful delete that merely reported an error.
    expect(container.querySelector('[aria-label="更多操作：测试会话"]')).not.toBeNull();
  });

  it('pin: reports 置顶会话失败', async () => {
    failures.pin = { message: 'sessions_pin: session index is read-only' };
    await renderApp();
    await pickFromMenu('置顶聊天');
    expect(errorText()).toContain('置顶会话失败');
    expect(errorText()).toContain('session index is read-only');
  });

  it('archive: reports 归档会话失败', async () => {
    failures.archive = { message: 'EACCES: rename failed' };
    await renderApp();
    await pickFromMenu('归档聊天');
    expect(errorText()).toContain('归档会话失败');
    expect(errorText()).toContain('EACCES: rename failed');
  });

  it('reveal: reports 显示会话位置失败', async () => {
    failures.reveal = { message: 'showItemInFolder is not supported' };
    await renderApp();
    await pickFromMenu('在资源管理器中打开');
    expect(errorText()).toContain('显示会话位置失败');
    expect(errorText()).toContain('showItemInFolder is not supported');
  });

  it('rename: reports 重命名会话失败 from the inline editor', async () => {
    failures.rename = { message: 'ENOENT: session file vanished' };
    await renderApp();
    const row = button('.rail-convo');
    await act(async () => {
      row.dispatchEvent(new MouseEvent('dblclick', { bubbles: true }));
    });
    await settle();
    const input = container.querySelector<HTMLInputElement>('.rail-rename-input');
    expect(input).not.toBeNull();
    const setValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
    await act(async () => {
      setValue.call(input, '改名后的会话');
      input!.dispatchEvent(new Event('input', { bubbles: true }));
    });
    const commit = container.querySelector<HTMLButtonElement>('button[title="确认"]');
    expect(commit).not.toBeNull();
    await act(async () => {
      commit!.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));
    });
    await settle();
    expect(errorText()).toContain('重命名会话失败');
    expect(errorText()).toContain('ENOENT: session file vanished');
  });
});
