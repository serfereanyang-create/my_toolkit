import { describe, expect, it, vi } from 'vitest';
import type { GuardConfirmation } from '../types';
import { submitGuardResponse } from './guardResponse';
import { appReducer, initialState } from './state';

const request: GuardConfirmation = { requestId: 'same-request', sessionId: 'session-a', title: 'Confirm', question: 'Proceed?', options: [{ label: '继续' }] };

describe('guard response acknowledgement', () => {
  it.each([
    { ok: false, resolved: false, reason: '请求已失效' },
    { ok: true, resolved: false, reason: '智能体没有确认' },
    { ok: false, resolved: true, reason: '发送失败' },
  ])('keeps the request when acknowledgement is negative: $reason', async response => {
    const decide = vi.fn();
    await expect(submitGuardResponse(request, '继续', { respond: async () => response, decide })).rejects.toThrow(response.reason);
    expect(decide).not.toHaveBeenCalled();
  });
  it('requires an explicit resolution instead of accepting a generic success', async () => {
    const decide = vi.fn();
    await expect(submitGuardResponse(request, '继续', { respond: async () => ({ ok: true }), decide })).rejects.toThrow('确认没有被智能体接收');
    expect(decide).not.toHaveBeenCalled();
  });
  it('passes the original session and retires only after the reply', async () => {
    let resolveReply!: (result: { ok: boolean; resolved: boolean }) => void;
    const respond = vi.fn(() => new Promise<{ ok: boolean; resolved: boolean }>(resolve => { resolveReply = resolve; }));
    const decide = vi.fn();
    const result = submitGuardResponse(request, '继续', { respond, decide });
    expect(respond).toHaveBeenCalledWith('same-request', '继续', 'session-a');
    expect(decide).not.toHaveBeenCalled();
    resolveReply({ ok: true, resolved: true });
    await result;
    expect(decide).toHaveBeenCalledTimes(1);
    expect(decide).toHaveBeenCalledWith('same-request');
  });
  it('retiring one session request preserves a same-id request owned by another session', () => {
    const other = { ...request, sessionId: 'session-b' };
    const state = appReducer({ ...initialState, guardRequests: [request, other] }, { type: 'guard/decided', requestId: request.requestId, sessionId: request.sessionId });
    expect(state.guardRequests).toEqual([other]);
  });
});
