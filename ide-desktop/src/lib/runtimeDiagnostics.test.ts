import { describe, expect, it } from 'vitest';
import { isHiddenAgentError, isRuntimeDiagnostic, isTransientModelFollowupFailure, isTransientPanelFailure, panelFailureText, stripRuntimeDiagnostics, userFacingAgentErrorText } from './runtimeDiagnostics';
import { appReducer, initialState, sessionToChat } from './state';

const warning = '(node:38820) ExperimentalWarning: Importing JSON modules is an experimental feature and might change at any time';
const hints = ['(Use electron --trace-warnings...  to show where the warning was created)', '(Use `node --trace-warnings ...` to show where the warning was created)'];
describe('runtime diagnostics stay outside user-facing failures', () => {
  it('recognizes the transient model follow-up failure shown in the red banner', () => {
    const message = [
      '模型后续请求失败，整体任务尚未确认完成。',
      '已完成的操作和产物仍保留。',
      '结论：工具 read_lines 已成功，但模型总结时连接中断（503 Service temporarily unavailable）。',
      '数据：1176 const frameCol = ...',
    ].join('\n');
    expect(isTransientModelFollowupFailure(message)).toBe(true);
    expect(isTransientModelFollowupFailure('API key missing for provider deepseek')).toBe(false);
    expect(isTransientModelFollowupFailure('API 401 Unauthorized; 模型后续请求失败')).toBe(false);
  });

  it('recognizes the screenshot pair, quoted hints, CRLF and whitespace', () => {
    for (const hint of hints) expect(isRuntimeDiagnostic(` ${warning}\r\n${hint}\r\n`)).toBe(true);
    expect(isRuntimeDiagnostic('API error: ' + warning)).toBe(false);
    expect(isRuntimeDiagnostic(hints[0] + ' API 503')).toBe(false);
  });
  it('removes runtime lines from a mixed failure while preserving the actual cause', () => {
    expect(stripRuntimeDiagnostics(`${warning}\nAPI 401: Unauthorized\n${hints[0]}`)).toBe('API 401: Unauthorized');
  });
  it('does not terminate a running turn when an older bridge emits this as an error', () => {
    const running = appReducer(initialState, { type: 'agent/event', event: { type: 'turn_start' } });
    for (const message of [warning, hints[0], `${warning}\n${hints[1]}`]) {
      expect(appReducer(running, { type: 'agent/event', event: { type: 'error', message } })).toBe(running);
    }
    const error = appReducer(running, { type: 'agent/event', event: { type: 'error', message: `API 401: ${warning}` } });
    expect(error.chat.some(item => item.kind === 'error')).toBe(true);
  });
  it('uses the same hidden-error boundary for side chat and notification consumers', () => {
    const transient = { type: 'error', message: '模型后续请求失败，整体任务尚未确认完成。模型总结时连接中断（503 Service temporarily unavailable）。' };
    expect(isHiddenAgentError(transient)).toBe(true);
    expect(userFacingAgentErrorText(transient)).toBeNull();
    expect(userFacingAgentErrorText({ type: 'error', message: `${warning}\nAPI 403: Forbidden` })).toBe('API 403: Forbidden');
    expect(userFacingAgentErrorText({ type: 'error', message: 'API key missing' })).toBe('API key missing');
    expect(isHiddenAgentError({ type: 'error', suppressUserError: true, message: 'provider follow-up failed' })).toBe(true);
    expect(isHiddenAgentError({ type: 'bridge_warning', message: 'native stderr diagnostic' })).toBe(true);
  });

  it('keeps background refresh diagnostics quiet while retaining actionable failures', () => {
    expect(isTransientPanelFailure("Error invoking remote method 'preview.watchBrowser': Error: renderer crashed")).toBe(true);
    expect(panelFailureText("Error invoking remote method 'memory.global': Error: renderer crashed", '暂时无法读取')).toBe('暂时无法读取');
    expect(panelFailureText('EACCES: permission denied', '暂时无法读取')).toBe('EACCES: permission denied');
  });
  it('cleans previously collected error rows when a conversation is loaded', () => {
    const transient = '模型后续请求失败，整体任务尚未确认完成。模型总结时连接中断（503 Service temporarily unavailable）。';
    const state = appReducer(initialState, { type: 'chat/load', sessionId: 'legacy', chat: [
      { id: 'warning', kind: 'error', text: warning }, { id: 'hint', kind: 'error', text: hints[0] },
      { id: 'mixed', kind: 'error', text: `${warning}\nAPI 403: Forbidden` },
      { id: 'transient', kind: 'error', text: transient },
      { id: 'user', kind: 'user', text: warning },
    ] });
    expect(state.chat).toHaveLength(2);
    expect(state.chat.find(item => item.id === 'mixed')).toMatchObject({ text: 'API 403: Forbidden' });
    expect(state.chat.find(item => item.id === 'transient')).toBeUndefined();
    expect(state.chat.find(item => item.kind === 'user')).toMatchObject({ text: warning });
  });
  it('keeps user quotes while dropping historical diagnostic-only assistant messages', () => {
    const transient = '模型后续请求失败，整体任务尚未确认完成。模型总结时连接中断（503 Service temporarily unavailable）。';
    const chat = sessionToChat({ messages: [
      { role: 'user', content: warning }, { role: 'assistant', content: `${warning}\n${hints[0]}` },
      { role: 'assistant', content: transient },
      { role: 'assistant', content: 'API error: ' + warning },
    ] });
    expect(chat).toHaveLength(2);
    expect(chat[0]).toMatchObject({ kind: 'user', text: warning });
  });

  it('does not append a runtime warning carried by a terminal turn failure', () => {
    const next = appReducer(initialState, { type: 'agent/event', event: {
      type: 'turn_done', status: 'error', reason: warning + '\n' + hints[0],
    } });
    expect(next.chat.some(item => item.kind === 'error')).toBe(false);
  });
});
