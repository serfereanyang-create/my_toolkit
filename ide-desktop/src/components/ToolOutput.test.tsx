// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { readFileSync } from 'node:fs';
import { copyText } from '../lib/clipboard';
import type { ChatItem, ToolChatItem, WorkLogEntry } from '../types';
import { ToolOutput } from './ToolOutput';
import { ToolCard } from './ToolCard';
import { TurnSummary } from './TurnSummary';

vi.mock('../lib/clipboard', () => ({ copyText: vi.fn() }));

let container: HTMLDivElement;
let root: Root;
const onApprove = vi.fn();
const logs = Array.from({ length: 40 }, (_, index) => `log ${index + 1}: ${'x'.repeat(180)}`).join('\r\n') + '\r\n';

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(copyText).mockResolvedValue(true);
  (globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

function render(node: React.ReactNode) { act(() => root.render(node)); }
function button(label: string) {
  const found = Array.from(container.querySelectorAll('button')).find((node) => node.textContent === label || node.getAttribute('aria-label') === label);
  expect(found, `button ${label}`).toBeDefined();
  return found!;
}
function click(label: string) { act(() => button(label).click()); }
function output() { return container.querySelector('.tool-output-text')?.textContent; }
function deferredCopy() {
  let resolve!: (ok: boolean) => void;
  const promise = new Promise<boolean>((done) => { resolve = done; });
  return { promise, resolve };
}
function step(overrides: Partial<ToolChatItem> = {}): ToolChatItem {
  return { id: 'step', kind: 'tool', tool: 'run_command', status: 'done', output: 'done', ...overrides };
}
function turn(steps: ToolChatItem[]): Extract<ChatItem, { kind: 'turn' }> {
  return { id: 'turn', kind: 'turn', startedAt: 1000, endedAt: 3000, steps, files: [], added: 0, removed: 0 };
}
function renderTurn(steps: ToolChatItem[], activity: WorkLogEntry[] = [], running = false) {
  const item = turn(steps);
  if (running) delete item.endedAt;
  render(<TurnSummary item={item} now={4000} onApprove={onApprove} onUndo={() => {}} activity={activity} />);
}

describe('ToolOutput DOM', () => {
  it('shows the tail beyond 4000 characters, expands the exact original and collapses again', () => {
    render(<ToolCard item={step({ output: logs })} onApprove={onApprove} />);
    expect(logs.length).toBeGreaterThan(4000);
    expect(output()).toContain('log 1:');
    expect(output()).toContain('省略 30 行');
    expect(output()).toContain('log 40:');
    expect(output()).not.toContain('log 6:');
    expect(button('查看完整原文').getAttribute('aria-expanded')).toBe('false');
    click('查看完整原文');
    expect(output()).toBe(logs);
    expect(button('收起原文').getAttribute('aria-expanded')).toBe('true');
    click('收起原文');
    expect(output()).toContain('省略 30 行');
    expect(output()).not.toContain('log 6:');
  });

  it('copies the full untouched output while collapsed, including CRLF and terminal newline', async () => {
    render(<ToolOutput text={logs} />);
    await act(async () => button('复制完整原文').click());
    expect(copyText).toHaveBeenCalledTimes(1);
    expect(copyText).toHaveBeenCalledWith(logs);
    expect(container.querySelector('[role="status"]')?.textContent).toBe('已复制');
  });

  it('does not claim success when copying fails', async () => {
    vi.mocked(copyText).mockResolvedValue(false);
    render(<ToolOutput text="result" />);
    await act(async () => button('复制完整原文').click());
    expect(container.querySelector('[role="status"]')?.textContent).toBe('复制失败');
    expect(container.textContent).not.toContain('已复制');
  });

  it.each([true, false])('ignores a stale copy result (%s) after streaming appends output', async (ok) => {
    const pending = deferredCopy();
    vi.mocked(copyText).mockReturnValueOnce(pending.promise);
    render(<ToolOutput text={logs} />);
    click('复制完整原文');
    const updated = `${logs}FINAL RESULT\r\n`;
    render(<ToolOutput text={updated} />);
    await act(async () => pending.resolve(ok));
    expect(container.querySelector('[role="status"]')).toBeNull();
    expect(copyText).toHaveBeenNthCalledWith(1, logs);
    expect(output()).toContain('FINAL RESULT');

    await act(async () => button('复制完整原文').click());
    expect(copyText).toHaveBeenNthCalledWith(2, updated);
    expect(container.querySelector('[role="status"]')?.textContent).toBe('已复制');
  });

  it.each([true, false])('keeps the latest copy feedback when an older request resolves to %s', async (olderResult) => {
    const pending = deferredCopy();
    vi.mocked(copyText).mockReturnValueOnce(pending.promise).mockResolvedValueOnce(!olderResult);
    render(<ToolOutput text={logs} />);
    click('复制完整原文');
    await act(async () => button('复制完整原文').click());
    const latestStatus = olderResult ? '复制失败' : '已复制';
    expect(container.querySelector('[role="status"]')?.textContent).toBe(latestStatus);

    await act(async () => pending.resolve(olderResult));
    expect(container.querySelector('[role="status"]')?.textContent).toBe(latestStatus);
    expect(copyText).toHaveBeenCalledTimes(2);
    expect(copyText).toHaveBeenNthCalledWith(1, logs);
    expect(copyText).toHaveBeenNthCalledWith(2, logs);
  });

  it('bounds a huge single line and expands/copies it without inserted newlines', async () => {
    const raw = `start${'x'.repeat(20_000)}tail`;
    render(<ToolOutput text={raw} />);
    expect(output()!.length).toBeLessThan(600);
    expect(output()).toContain('tail');
    click('查看完整原文');
    expect(output()).toBe(raw);
    expect(output()).not.toContain('\n');
    await act(async () => button('复制完整原文').click());
    expect(copyText).toHaveBeenCalledTimes(1);
    expect(copyText).toHaveBeenCalledWith(raw);
  });

  it('keeps full output scrollable without wrapping despite legacy card styles', () => {
    const style = document.createElement('style');
    const outputStyles = readFileSync('src/components/tool-output.css', 'utf8');
    style.textContent = `.tool-card pre { white-space: pre-wrap; word-break: break-word; }\n${outputStyles}`;
    document.head.appendChild(style);
    try {
      render(<ToolCard item={step({ output: 'x'.repeat(10_000) })} onApprove={onApprove} />);
      click('查看完整原文');
      const pre = container.querySelector<HTMLPreElement>('.tool-output-text')!;
      const computed = window.getComputedStyle(pre);
      expect(computed.whiteSpace).toBe('pre');
      expect(computed.wordBreak).toBe('normal');
      expect(computed.overflow).toBe('auto');
      expect(pre.tabIndex).toBe(0);
    } finally {
      style.remove();
    }
  });

  it('parses long JSON from the complete source, preserves its tail and offers the raw source', async () => {
    const raw = JSON.stringify({ large: 'a'.repeat(6000), nested: { tail: 'JSON_TAIL', count: 7 } }, null, 2);
    render(<ToolCard item={step({ output: raw })} onApprove={onApprove} />);
    click('JSON 视图');
    expect(container.querySelector('.jsonv')?.textContent).toContain('JSON_TAIL');
    expect(container.querySelector('.jsonv')?.textContent).toContain('count');
    await act(async () => button('复制完整原文').click());
    expect(copyText).toHaveBeenCalledTimes(1);
    expect(copyText).toHaveBeenCalledWith(raw);
    click('查看完整原文');
    expect(output()).toBe(raw);
    click('收起原文');
    expect(output()!.length).toBeLessThan(raw.length);
  });

  it('falls back to literal text for malformed JSON and markup', () => {
    render(<ToolOutput text={'{"bad":\n<script>window.injected = true</script>'} />);
    expect(output()).toContain('<script>');
    expect(container.querySelector('script')).toBeNull();
    expect(container.textContent).not.toContain('JSON 视图');
  });

  it('keeps appended tail logs and the full-copy source current during streaming', async () => {
    render(<ToolOutput text={logs} />);
    render(<ToolOutput text={`${logs}FINAL RESULT`} />);
    expect(output()).toContain('FINAL RESULT');
    expect(output()).toContain('省略 31 行');
    await act(async () => button('复制完整原文').click());
    expect(copyText).toHaveBeenCalledTimes(1);
    expect(copyText).toHaveBeenCalledWith(`${logs}FINAL RESULT`);
    render(<ToolOutput text={`${logs}NEXT`} />);
    expect(container.querySelector('[role="status"]')).toBeNull();
  });

  it('renders nothing for empty output', () => {
    render(<ToolOutput text="" />);
    expect(container.childElementCount).toBe(0);
  });
});

describe('TurnSummary tool output', () => {
  it('does not label an unfinished terminal step as successful', () => {
    renderTurn([step({ status: 'done', incomplete: true, ok: undefined, output: '轮次已结束，未收到此步骤的完成结果。' })]);
    expect(container.querySelector('.step-state')?.textContent).toBe('未返回结果');
    expect(container.querySelector('.step-row.incomplete')).not.toBeNull();
    expect(container.querySelector('.step-icon.ok,.step-icon.blink,.turn-spin')).toBeNull();
    expect(container.textContent).not.toContain('已执行');
  });
  it('uses the shared paused elapsed time instead of counting approval waits', () => {
    const item = { ...turn([step({ status: 'running' })]), endedAt: undefined, pausedAt: 5000, pausedMs: 1000 };
    render(<TurnSummary item={item} now={9000} onApprove={onApprove} onUndo={() => {}} />);
    expect(container.querySelector('.turn-elapsed')?.textContent).toBe('3 秒');
    render(<TurnSummary item={item} now={19000} onApprove={onApprove} onUndo={() => {}} />);
    expect(container.querySelector('.turn-elapsed')?.textContent).toBe('3 秒');
  });

  it('shows short results outside the collapsed step details and names read/execution states', () => {
    renderTurn([step({ id: 'read', tool: 'read_file', output: 'read result' }), step({ output: 'command result' })]);
    expect(container.querySelectorAll('.step-detail')).toHaveLength(0);
    expect(container.textContent).toContain('read result');
    expect(container.textContent).toContain('command result');
    expect(Array.from(container.querySelectorAll('.step-state')).map((node) => node.textContent)).toEqual(['已查看', '已执行']);
  });

  it('shows running summaries/output without requiring a detail toggle', () => {
    renderTurn([
      step({ id: 'waiting', status: 'running', input: { command: 'npm test' }, output: undefined }),
      step({ id: 'streaming', status: 'running', output: 'live output' }),
    ], [], true);
    expect(container.textContent).toContain('npm test');
    expect(container.textContent).toContain('正在运行，等待输出');
    expect(container.textContent).toContain('live output');
    expect(Array.from(container.querySelectorAll('.step-state')).map((node) => node.textContent)).toEqual(['运行中', '运行中']);
  });

  it('distinguishes failure and cancellation while retaining the original result and failure tag', () => {
    const failed = Object.freeze(step({ id: 'failed', status: 'failed', output: 'schema validation failed: original error' }));
    const stopped = Object.freeze(step({ id: 'cancelled', cancelled: true, status: 'done', ok: false, output: 'cancelled original log' }));
    renderTurn([failed, stopped]);
    expect(Array.from(container.querySelectorAll('.step-state')).map((node) => node.textContent)).toEqual(['失败', '停止']);
    expect(container.textContent).toContain('original error');
    expect(container.textContent).toContain('cancelled original log');
    act(() => container.querySelector<HTMLButtonElement>('.step-row.failed .step-row-head')!.click());
    expect(container.querySelector('[data-tool-failure-kind]')?.textContent).toBe('参数校验失败');
    expect(failed.output).toBe('schema validation failed: original error');
    expect(stopped.cancelled).toBe(true);
  });

  it('updates a running row to stopped without a failure tag or leftover running animation', () => {
    renderTurn([step({ status: 'running', output: 'partial log' })], [], true);
    renderTurn([step({ cancelled: true, status: 'failed', output: 'partial log' })]);
    expect(container.querySelector('.step-state')?.textContent).toBe('停止');
    expect(container.querySelector('.step-icon.blink')).toBeNull();
    act(() => container.querySelector<HTMLButtonElement>('.step-row-head')!.click());
    expect(container.querySelector('.tool-card.cancelled')).not.toBeNull();
    expect(container.querySelector('[data-tool-failure-kind]')).toBeNull();
    expect(output()).toBe('partial log');
  });

  it.each(['running', 'done'] as const)('keeps %s thinking text out of summaries and available only in details', (status) => {
    const raw = 'PRIVATE_RECORDED_THINKING '.repeat(100);
    renderTurn([step({ tool: 'think', status, output: raw })]);
    expect(container.textContent).not.toContain('PRIVATE_RECORDED_THINKING');
    expect(container.querySelector('.think-live')).toBeNull();
    act(() => container.querySelector<HTMLButtonElement>('.step-row-head')!.click());
    click('查看完整原文');
    expect(output()).toBe(raw);
    act(() => container.querySelector<HTMLButtonElement>('.step-row-head')!.click());
    expect(container.textContent).not.toContain('PRIVATE_RECORDED_THINKING');
  });

  it('keeps an approval activity whose title mentions context visible', () => {
    renderTurn([], [{ id: 'approval', type: 'approval', phase: 'running', title: '上下文恢复需要审批', ts: 1500 }]);
    expect(container.querySelector('.activity-row')?.textContent).toContain('上下文恢复需要审批');
  });
});

describe('ToolCard approvals', () => {
  it.each([
    ['允许一次 y', 'allow_once'], ['本次会话都允许 a', 'allow_session'], ['拒绝并说明要怎么改 n', 'deny'],
  ] as const)('retains the pending approval action %s', (label, decision) => {
    render(<ToolCard item={{ id: 'approval', kind: 'approval', requestId: 'req', tool: 'write_file', message: 'approval', input: { path: 'file.txt', content: 'new' }, diff: { id: 'req', status: 'pending', path: 'file.txt', originalContent: 'old', modifiedContent: 'new' } }} onApprove={onApprove} />);
    expect(container.querySelector('.approval-diff-preview')?.textContent).toContain('old');
    click(label);
    expect(onApprove).toHaveBeenCalledTimes(1);
    expect(onApprove).toHaveBeenCalledWith('req', decision);
  });

  it('retains keyboard approval and the reason for a decided denial', () => {
    const item = { id: 'approval', kind: 'approval' as const, requestId: 'req', tool: 'run_command', message: 'approval', risk: 'shell' as const };
    render(<ToolCard item={item} onApprove={onApprove} />);
    act(() => window.dispatchEvent(new KeyboardEvent('keydown', { key: 'y', cancelable: true })));
    expect(onApprove).toHaveBeenCalledTimes(1);
    expect(onApprove).toHaveBeenCalledWith('req', 'allow_once');
    render(<ToolCard item={{ ...item, decided: 'deny', autoReason: 'blocked by policy' }} onApprove={onApprove} />);
    expect(container.textContent).toContain('已拒绝');
    expect(container.textContent).toContain('blocked by policy');
    expect(container.querySelector('.approval-actions')).toBeNull();
  });
});
