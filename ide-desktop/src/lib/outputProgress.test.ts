import { describe, expect, it, vi } from 'vitest';
import type { AppState, ChatItem } from '../types';
import { initialState } from './state';
import { finalReplySeparators, formatCompactDuration, taskOutputStatus } from './outputProgress';

const turn = (patch: Partial<Extract<ChatItem, { kind: 'turn' }>> = {}): Extract<ChatItem, { kind: 'turn' }> => ({ id: 'turn', kind: 'turn', startedAt: 1000, steps: [], files: [], added: 0, removed: 0, ...patch });
const state = (chat: ChatItem[], patch: Partial<AppState> = {}): AppState => ({ ...initialState, activeSessionId: 'A', agentStatus: 'running', chat, ...patch });

describe('output status', () => {
  it('uses compact elapsed labels with padded lower units', () => {
    expect(formatCompactDuration(62000)).toBe('1分02秒');
    expect(formatCompactDuration(3602000)).toBe('1时00分02秒');
    expect(formatCompactDuration(-1)).toBe('0秒');
    expect(formatCompactDuration(NaN)).toBe('0秒');
  });
  it('limits active details to three tools and does not expose thinking text', () => {
    const steps = Array.from({ length: 4 }, (_, i) => ({ id: `t${i}`, kind: 'tool' as const, tool: 'read_file', status: 'running' as const, input: { path: `file-${i}.ts` } }));
    const status = taskOutputStatus(state([turn({ steps })], { workPhase: 'exploring' }));
    expect(status?.title).toBe('正在查阅'); expect(status?.details).toHaveLength(3);
    expect(status?.details.at(-1)).toContain('file-3.ts');
  });
  it('reports a real wait and uses the paused working clock', () => {
    const now = vi.spyOn(Date, 'now').mockReturnValue(63000);
    try {
      const status = taskOutputStatus(state([turn({ pausedAt: 3000 })], { guardRequests: [{ sessionId: 'A', requestId: 'q', title: '确认', question: '选择部署方式', options: [] }] }));
      expect(status?.title).toBe('等待回复'); expect(status?.paused).toBe(true); expect(status?.elapsedMs).toBe(2000);
    } finally { now.mockRestore(); }
  });
  it('disappears on a genuine completed turn', () => {
    expect(taskOutputStatus(state([turn({ endedAt: 4000 })], { agentStatus: 'ready' }))).toBeNull();
  });
});

describe('final message boundary', () => {
  it('places one separator before the last reply in each completed turn', () => {
    const separators = finalReplySeparators([turn({ endedAt: 125000, pausedMs: 60000 }), { id: 'note', kind: 'assistant', text: '过程说明' }, { id: 'answer', kind: 'assistant', text: '最后回复' }]);
    expect([...separators]).toEqual([['answer', '已工作 1分04秒']]);
  });
  it('uses a quiet line for short or restored turns and none for active ones', () => {
    const reply: ChatItem = { id: 'a', kind: 'assistant', text: '完成' };
    expect(finalReplySeparators([turn({ endedAt: 2000 }), reply]).get('a')).toBe('');
    expect(finalReplySeparators([turn({ endedAt: 200000, elapsedUnknown: true }), reply]).get('a')).toBe('');
    expect(finalReplySeparators([turn(), reply]).size).toBe(0);
  });
});
