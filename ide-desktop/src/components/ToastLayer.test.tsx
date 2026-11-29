import { act } from 'react';
import type { Root } from 'react-dom/client';
import { createRequire } from 'node:module';
import { afterAll, afterEach, beforeEach, expect, it, vi } from 'vitest';
import { ToastLayer } from './ToastLayer';

const mocks = vi.hoisted(() => ({ handlers: [] as Array<(event: Record<string, unknown>) => void> }));

vi.mock('../lib/ipc', () => ({
  desktop: {
    agent: {
      onEvent: (handler: (event: Record<string, unknown>) => void) => {
        mocks.handlers.push(handler);
        return () => {
          mocks.handlers = mocks.handlers.filter((item) => item !== handler);
        };
      },
    },
  },
}));

const { JSDOM } = createRequire(import.meta.url)('jsdom');
const dom = new JSDOM('<html><body></body></html>', { url: 'http://localhost' });
vi.stubGlobal('window', dom.window);
vi.stubGlobal('document', dom.window.document);
vi.stubGlobal('navigator', dom.window.navigator);
vi.stubGlobal('CustomEvent', dom.window.CustomEvent);
vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
const { createRoot } = await import('react-dom/client');

let root: Root;
let container: HTMLDivElement;

async function render(onFocusChat = vi.fn(), onRetry = vi.fn()) {
  await act(async () => root.render(<ToastLayer onFocusChat={onFocusChat} onRetry={onRetry} />));
  return { onFocusChat, onRetry };
}

async function emit(event: Record<string, unknown>) {
  await act(async () => {
    for (const handler of [...mocks.handlers]) handler(event);
  });
}

beforeEach(() => {
  mocks.handlers = [];
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.useRealTimers();
});

afterAll(() => {
  dom.window.close();
  vi.unstubAllGlobals();
});

it('passes the failing turn session to focus and retry actions', async () => {
  const { onFocusChat, onRetry } = await render();
  await emit({ type: 'turn_done', status: 'error', reason: '失败', sessionId: 'session-b' });

  await act(async () => container.querySelector<HTMLButtonElement>('.toast-retry')!.click());
  expect(onRetry).toHaveBeenCalledWith('session-b');

  await emit({ type: 'turn_done', status: 'error', reason: '再次失败', sessionId: 'session-c' });
  await act(async () => container.querySelector<HTMLButtonElement>('.toast-main')!.click());
  expect(onFocusChat).toHaveBeenCalledWith('session-c');
});

it('does not show a toast for the transient model follow-up failure', async () => {
  await render();
  await emit({
    type: 'turn_done',
    status: 'error',
    reason: '模型后续请求失败，整体任务尚未确认完成。模型总结时连接中断（503 Service temporarily unavailable）。',
    sessionId: 'session-transient',
  });
  expect(container.querySelector('.toast')).toBeNull();
});

it('does not show a toast when the CLI marks a recoverable failure as internal', async () => {
  await render();
  await emit({ type: 'turn_done', status: 'error', suppressUserError: true, reason: 'provider follow-up failed', sessionId: 'session-internal' });
  expect(container.querySelector('.toast')).toBeNull();
});

it('merges repeated completion notices from the same session', async () => {
  await render();
  await act(async () => {
    for (const handler of [...mocks.handlers]) {
      handler({ type: 'turn_done', status: 'ok', producedActivity: true, sessionId: 'session-a' });
      handler({ type: 'turn_done', status: 'ok', producedActivity: true, sessionId: 'session-a' });
    }
  });
  expect(container.querySelectorAll('.toast')).toHaveLength(1);
});

it('keeps completion notices from different sessions separate', async () => {
  await render();
  await emit({ type: 'turn_done', status: 'ok', producedActivity: true, sessionId: 'session-a' });
  await emit({ type: 'turn_done', status: 'ok', producedActivity: true, sessionId: 'session-b' });
  expect(container.querySelectorAll('.toast')).toHaveLength(2);
});

it('does not offer retry when a failure has no session identity', async () => {
  await render();
  await emit({ type: 'turn_done', status: 'error', reason: '没有归属' });
  expect(container.querySelector('.toast-retry')).toBeNull();
});

it('waits for retry acceptance and blocks repeated clicks while it is pending', async () => {
  let finish!: (accepted: boolean) => void;
  const onRetry = vi.fn(() => new Promise<boolean>((resolve) => { finish = resolve; }));
  await render(vi.fn(), onRetry);
  await emit({ type: 'turn_done', status: 'error', sessionId: 'session-b' });
  const button = container.querySelector<HTMLButtonElement>('.toast-retry')!;
  await act(async () => { button.click(); button.click(); });
  expect(onRetry).toHaveBeenCalledTimes(1);
  expect(button.disabled).toBe(true);
  expect(container.querySelector('.toast')).not.toBeNull();
  await act(async () => finish(true));
  expect(container.querySelector('.toast')).toBeNull();
});

it.each(['focus', 'retry'] as const)('retains a notice after %s declines it', async action => {
  const callback = vi.fn().mockResolvedValue(false);
  await render(callback, callback);
  await emit({ type: 'turn_done', status: 'error', sessionId: 'session-b' });
  const selector = action === 'focus' ? '.toast-main' : '.toast-retry';
  await act(async () => container.querySelector<HTMLButtonElement>(selector)!.click());
  expect(container.querySelector('.toast')).not.toBeNull();
  expect(container.querySelector<HTMLButtonElement>(selector)!.disabled).toBe(false);
  callback.mockResolvedValue(true);
  await act(async () => container.querySelector<HTMLButtonElement>(selector)!.click());
  expect(container.querySelector('.toast')).toBeNull();
});

it('retains a failed action and reports the rejected promise without an unhandled rejection', async () => {
  await render(vi.fn(), vi.fn().mockRejectedValue(new Error('bridge failed')));
  await emit({ type: 'turn_done', status: 'error', sessionId: 'session-b' });
  await act(async () => container.querySelector<HTMLButtonElement>('.toast-retry')!.click());
  expect(container.querySelector('.toast-retry')).not.toBeNull();
  expect(container.textContent).toContain('bridge failed');
});

it('pauses dismissal during a pending action and restarts it after a declined action', async () => {
  vi.useFakeTimers();
  let finish!: (accepted: boolean) => void;
  await render(vi.fn(), vi.fn(() => new Promise<boolean>((resolve) => { finish = resolve; })));
  await emit({ type: 'turn_done', status: 'error', sessionId: 'session-b' });
  await act(async () => container.querySelector<HTMLButtonElement>('.toast-retry')!.click());
  await act(async () => vi.advanceTimersByTime(16000));
  expect(container.querySelector('.toast-retry')).not.toBeNull();
  await act(async () => finish(false));
  await act(async () => vi.advanceTimersByTime(7999));
  expect(container.querySelector('.toast-retry')).not.toBeNull();
  await act(async () => vi.advanceTimersByTime(1));
  expect(container.querySelector('.toast')).toBeNull();
});
