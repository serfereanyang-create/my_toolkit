import { describe, expect, it } from 'vitest';
import { initialState, appReducer, sessionToChat } from './state';
import { currentTaskFiles } from './taskFiles';

const request = (text = '整理当前文件') => appReducer({ ...initialState, workspaceRoot: 'C:/project', activeSessionId: 'one' }, { type: 'chat/user', text });
const event = (state: typeof initialState, event: Record<string, unknown>) => appReducer(state, { type: 'agent/event', event: event as import('../types').AgentEvent });
describe('current task file cards', () => {
  it('preserves the real request when resumed board messages use a display label', () => {
    const chat = sessionToChat({ messages: [
      { role: 'user', content: '整理文件' },
      { role: 'tool', name: 'read_file', content: 'source' },
      { role: 'assistant', content: 'done' },
      { role: 'user', content: 'You are executing one task from an approved project board.\nBoard goal: 整理文件\nCurrent task: task_2', displayText: '执行任务：实现' },
      { role: 'tool', name: 'write_file', content: 'written' },
      { role: 'assistant', content: 'done' },
      { role: 'user', content: 'You are executing one task from an approved project board.\nBoard goal: 整理文件\nCurrent task: task_3', displayText: '执行任务：验证' },
    ], toolCalls: [
      { tool: 'read_file', ok: true, input: { path: 'source.ts' } },
      { tool: 'write_file', ok: true, input: { path: 'result.txt' }, data: { path: 'result.txt', added: 1, checkpointId: 'real' } },
    ] });
    const task = currentTaskFiles({ ...initialState, workspaceRoot: 'C:/project', chat });
    expect(task?.title).toBe('整理文件');
    expect(task?.files).toHaveLength(2);
  });
  it('appears after a request and never invents files from prompt prose', () => {
    expect(currentTaskFiles(initialState)).toBeNull();
    const result = currentTaskFiles(request('帮我写 report.docx'));
    expect(result?.title).toBe('帮我写 report.docx');
    expect(result?.files).toEqual([]);
  });
  it('tracks successful reads separately from actual writes', () => {
    let state = event(request(), { type: 'turn_start' });
    state = event(state, { type: 'tool_start', tool: 'read_file', input: { path: 'src/a.ts' } });
    state = event(state, { type: 'tool_result', tool: 'read_file', ok: true, data: { path: 'src/a.ts' } });
    expect(currentTaskFiles(state)?.files[0]).toMatchObject({ path: 'src/a.ts', source: 'read', added: 0 });
    state = event(state, { type: 'tool_start', tool: 'write_file', input: { path: 'src/a.ts' } });
    state = event(state, { type: 'tool_result', tool: 'write_file', ok: true, data: { path: 'C:/project/src/a.ts', added: 3, removed: 1, checkpointId: 'real' } });
    expect(currentTaskFiles(state)?.files).toHaveLength(1);
    expect(currentTaskFiles(state)?.files[0]).toMatchObject({ source: 'changed', added: 3, removed: 1 });
  });
  it('does not expose failed or cancelled operations as successful files', () => {
    let state = event(request(), { type: 'turn_start' });
    state = event(state, { type: 'tool_start', tool: 'write_file', input: { path: 'failed.txt' } });
    state = event(state, { type: 'tool_result', tool: 'write_file', ok: false, data: { path: 'failed.txt' } });
    expect(currentTaskFiles(state)?.files).toEqual([]);
  });
  it('resets the ledger for a new request and restores it from the existing chat state', () => {
    let state = event(request(), { type: 'turn_start' });
    state = event(state, { type: 'tool_start', tool: 'create_docx', input: { path: 'report.docx' } });
    state = event(state, { type: 'tool_result', tool: 'create_docx', ok: true });
    expect(currentTaskFiles(state)?.files[0]?.source).toBe('output');
    const recovered = appReducer(state, { type: 'chat/load', sessionId: 'one', chat: state.chat });
    expect(currentTaskFiles(recovered)?.files).toEqual(currentTaskFiles(state)?.files);
    const boardStep = appReducer(recovered, { type: 'chat/user', text: 'You are executing one task from an approved project board.\nBoard goal: 整理当前文件\nCurrent task: task_2' });
    expect(currentTaskFiles(boardStep)?.files).toEqual(currentTaskFiles(state)?.files);
    state = appReducer(state, { type: 'chat/user', text: '新的任务' });
    expect(currentTaskFiles(state)?.files).toEqual([]);
  });
});
