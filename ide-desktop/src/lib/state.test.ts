import { describe, expect, it, vi } from 'vitest';
import { appReducer, clampSidebarWidth, initialState, MAX_SIDEBAR_WIDTH, MIN_SIDEBAR_WIDTH, sessionChangeTotals, sessionChangedFiles, activeTurnProgress, sessionToChat } from './state';
import type { PreviewTab } from '../types';

describe('appReducer', () => {
  it('keeps real errors containing pipe keywords visible and ignores classified bridge diagnostics', () => {
    for (const message of ['API failed with status 0xE9', 'TransactNamedPipe permission denied', 'registration_protocol_win unexpected crash']) {
      const result = appReducer(initialState, { type: 'agent/event', event: { type: 'error', message } });
      expect(result.chat.some(item => item.kind === 'error' && item.text === message)).toBe(true);
    }
    const diagnostic = appReducer(initialState, { type: 'agent/event', event: { type: 'bridge_warning', message: 'native teardown diagnostic' } });
    expect(diagnostic.chat).toEqual(initialState.chat);
    expect(diagnostic.workLog).toEqual(initialState.workLog);
  });
  it('clamps and persists the left sidebar width through settings', () => {
    expect(clampSidebarWidth(180)).toBe(MIN_SIDEBAR_WIDTH);
    expect(clampSidebarWidth(999)).toBe(MAX_SIDEBAR_WIDTH);
    expect(clampSidebarWidth('bad')).toBe(initialState.sidebarWidth);

    const resized = appReducer(initialState, { type: 'sidebar/setWidth', width: 388 });
    expect(resized.sidebarWidth).toBe(388);
    const restored = appReducer(resized, {
      type: 'settings/loaded',
      settings: {
        activeProviderId: 'mock',
        approval: 'ask',
        providers: [],
        recentWorkspaces: [],
        preferences: { sidebarWidth: 420 },
      },
    });
    expect(restored.sidebarWidth).toBe(420);
  });

  it('opens a workspace', () => {
    const state = appReducer(initialState, { type: 'workspace/opened', root: 'C:/work/app' });
    expect(state.workspaceRoot).toBe('C:/work/app');
    expect(state.agentStatus).toBe('offline');
  });

  it('appends assistant deltas to the active assistant message', () => {
    const one = appReducer(initialState, { type: 'agent/event', event: { type: 'assistant_delta', text: 'Hel' } });
    const two = appReducer(one, { type: 'agent/event', event: { type: 'assistant_delta', text: 'lo' } });
    expect(two.chat).toEqual([{ id: 'assistant-live', kind: 'assistant', text: 'Hello' }]);
  });

  it('finalizes a streamed reply in place instead of duplicating it', () => {
    // The CLI streams deltas into an `assistant-live` bubble, then emits one
    // complete `assistant_message`. The final event must promote the live
    // bubble in place — not append a second copy of the same text.
    let s = appReducer(initialState, { type: 'agent/event', event: { type: 'assistant_delta', text: 'Hel' } });
    s = appReducer(s, { type: 'agent/event', event: { type: 'assistant_delta', text: 'lo world' } });
    s = appReducer(s, { type: 'agent/event', event: { type: 'assistant_message', text: 'Hello world' } });
    const assistants = s.chat.filter((item) => item.kind === 'assistant');
    expect(assistants).toHaveLength(1);
    expect(assistants[0].text).toBe('Hello world');
    // The finalized bubble must lose the transient live id so it is stable.
    expect(assistants[0].id).not.toBe('assistant-live');
  });

  it('keeps the streamed text when the final message arrives empty', () => {
    let s = appReducer(initialState, { type: 'agent/event', event: { type: 'assistant_delta', text: 'streamed answer' } });
    s = appReducer(s, { type: 'agent/event', event: { type: 'assistant_message', text: '' } });
    const assistants = s.chat.filter((item) => item.kind === 'assistant');
    expect(assistants).toHaveLength(1);
    expect(assistants[0].text).toBe('streamed answer');
  });

  it('appends a non-streamed final message fresh', () => {
    // Non-streaming provider: no live bubble exists, so the message stands alone.
    const s = appReducer(initialState, { type: 'agent/event', event: { type: 'assistant_message', text: 'direct reply' } });
    const assistants = s.chat.filter((item) => item.kind === 'assistant');
    expect(assistants).toHaveLength(1);
    expect(assistants[0].text).toBe('direct reply');
  });

  it('creates approval chat items', () => {
    const state = appReducer(initialState, {
      type: 'agent/event',
      event: { type: 'approval_needed', requestId: 'approval_1', tool: 'shell', message: 'Approve shell?', input: { command: 'npm test' } },
    });
    expect(state.chat[0]).toMatchObject({ kind: 'approval', requestId: 'approval_1', tool: 'shell' });
  });

  it('loads a session into chat and tracks the active session id', () => {
    const chat = [
      { id: 'u1', kind: 'user' as const, text: 'hi' },
      { id: 'a1', kind: 'assistant' as const, text: 'hello' },
    ];
    const state = appReducer(initialState, { type: 'chat/load', sessionId: 'sess_x', chat });
    expect(state.activeSessionId).toBe('sess_x');
    expect(state.chat).toHaveLength(2);
    // Opening a past session must detach the running agent so the next prompt resumes it.
    expect(state.agentStatus).toBe('offline');
  });

  it('clears chat and drops the active session id + agent', () => {
    const loaded = appReducer(initialState, {
      type: 'chat/load',
      sessionId: 'sess_x',
      chat: [{ id: 'u1', kind: 'user', text: 'hi' }],
    });
    const cleared = appReducer(loaded, { type: 'chat/clear' });
    expect(cleared.activeSessionId).toBeNull();
    expect(cleared.chat).toEqual([]);
    expect(cleared.agentStatus).toBe('offline');
  });

  const emit = (state: ReturnType<typeof appReducer>, event: Record<string, unknown>) =>
    appReducer(state, { type: 'agent/event', event: event as never });

  it('groups tool steps into one turn and sums real diff line counts', () => {
    let s = emit(initialState, { type: 'turn_start' });
    expect(s.agentStatus).toBe('running');
    s = emit(s, { type: 'tool_start', tool: 'write_file', input: { path: 'a.ts' } });
    s = emit(s, { type: 'tool_result', tool: 'write_file', ok: true, output: 'Wrote a.ts', data: { added: 10, removed: 2 } });
    s = emit(s, { type: 'tool_start', tool: 'apply_patch', input: { path: 'b.ts' } });
    s = emit(s, { type: 'tool_result', tool: 'apply_patch', ok: true, output: 'Patched b.ts', data: { added: 5, removed: 1 } });
    s = emit(s, { type: 'turn_done' });

    expect(s.agentStatus).toBe('ready');
    const turns = s.chat.filter((item) => item.kind === 'turn');
    expect(turns).toHaveLength(1);
    const turn = turns[0];
    if (turn.kind !== 'turn') throw new Error('expected a turn');
    expect(turn.steps).toHaveLength(2);
    expect(turn.added).toBe(15);
    expect(turn.removed).toBe(3);
    expect(turn.endedAt).toBeGreaterThanOrEqual(turn.startedAt);
    expect(turn.steps.every((step) => step.status === 'done')).toBe(true);
  });

  it('keeps live status messages in the work stream and merges tool start/result rows', () => {
    let s = emit(initialState, { type: 'turn_start' });
    s = emit(s, { type: 'info', message: '运行了命令' });
    s = emit(s, { type: 'tool_start', tool: 'run_command', input: { command: 'npm test' } });
    expect(s.workLog.filter((entry) => entry.type === 'tool')).toHaveLength(1);
    expect(s.workLog.find((entry) => entry.type === 'info')?.title).toBe('运行了命令');
    s = emit(s, { type: 'tool_result', tool: 'run_command', ok: true, output: 'passed', durationMs: 120 });
    const toolEntries = s.workLog.filter((entry) => entry.type === 'tool');
    expect(toolEntries).toHaveLength(1);
    expect(toolEntries[0]).toMatchObject({ phase: 'done', detail: 'passed', durationMs: 120 });
  });

  it('updates the running tool row when an external agent reports progress', () => {
    let s = emit(initialState, { type: 'turn_start' });
    s = emit(s, { type: 'tool_start', tool: 'Bash', input: { command: 'npm test' } });
    s = emit(s, { type: 'tool_progress', tool: 'Bash', detail: 'running tests', elapsedMs: 1500 });
    const turn = s.chat.find((item) => item.kind === 'turn');
    if (!turn || turn.kind !== 'turn') throw new Error('expected a turn');
    expect(turn.steps[0]).toMatchObject({ tool: 'Bash', status: 'running', output: 'running tests', durationMs: 1500 });
    expect(s.workLog.find((entry) => entry.type === 'tool' && entry.tool === 'Bash')).toMatchObject({ phase: 'running', detail: 'running tests' });
  });

  it('keeps structured recovery decisions visible after a tool failure', () => {
    let s = emit(initialState, { type: 'turn_start' });
    s = emit(s, { type: 'tool_start', tool: 'run_command', input: { command: 'npm test' }, toolCallId: 'failed-call' });
    s = emit(s, { type: 'tool_result', tool: 'run_command', toolCallId: 'failed-call', ok: false, output: 'exit code 1' });
    s = emit(s, {
      type: 'tool_recovery',
      tool: 'run_command',
      toolCallId: 'failed-call',
      phase: 'failure',
      action: 'switch_route',
      attempt: 1,
      totalFailures: 1,
      reason: 'exit code 1',
      hint: '改用 read_file',
      stage: 'execute',
    });
    s = emit(s, {
      type: 'tool_recovery',
      tool: 'read_file',
      phase: 'route',
      action: 'switch_route',
      attempt: 1,
      reason: 'exit code 1',
      previousTool: 'run_command',
      nextTool: 'read_file',
      stage: 'discover',
    });
    const recovery = s.workLog.filter((entry) => entry.type === 'recovery');
    expect(recovery).toHaveLength(2);
    expect(recovery[0]).toMatchObject({ title: '工具失败：run_command', phase: 'info', stage: 'execute' });
    expect(recovery[0]?.detail).toContain('改用 read_file');
    expect(recovery[1]).toMatchObject({ title: '恢复：切换到 read_file', stage: 'discover' });
  });

  it('tracks the active workflow stage through progress and clears it when the turn ends', () => {
    let s = emit(initialState, { type: 'turn_start' });
    expect(s.activeWorkStage).toBeNull();
    s = emit(s, { type: 'tool_start', tool: 'discover_application', input: { target: 'word' } });
    expect(s.activeWorkStage).toBe('discover');
    s = emit(s, { type: 'tool_progress', tool: 'discover_application', stage: 'research', detail: '正在读取参考资料' });
    expect(s.activeWorkStage).toBe('research');
    const progressStep = s.chat.find((item) => item.kind === 'turn');
    if (!progressStep || progressStep.kind !== 'turn') throw new Error('expected a turn');
    expect(progressStep.steps[0]).toMatchObject({ stage: 'research', output: '正在读取参考资料' });
    s = emit(s, { type: 'tool_result', tool: 'discover_application', ok: true, output: 'done' });
    expect(s.activeWorkStage).toBe('discover');
    s = emit(s, { type: 'turn_done' });
    expect(s.activeWorkStage).toBeNull();
    expect(s.workPhase).toBe('done');
  });

  it('clears the active workflow stage after a failed or offline turn', () => {
    let s = emit(initialState, { type: 'turn_start' });
    s = emit(s, { type: 'tool_start', tool: 'run_command', input: { command: 'npm test' } });
    expect(s.activeWorkStage).toBe('verify');
    s = emit(s, { type: 'turn_done', status: 'error', reason: 'test failed' });
    expect(s.activeWorkStage).toBeNull();
    expect(s.workPhase).toBe('failed');
    s = emit(s, { type: 'turn_start' });
    expect(s.activeWorkStage).toBeNull();
    s = emit(s, { type: 'tool_start', tool: 'web_search', input: { query: 'x' } });
    expect(s.activeWorkStage).toBe('research');
    s = emit(s, { type: 'agent_offline' });
    expect(s.activeWorkStage).toBeNull();
  });

  it('clears the active workflow stage when the bridge status is set offline directly', () => {
    let s = emit(initialState, { type: 'turn_start' });
    s = emit(s, { type: 'tool_start', tool: 'web_search', input: { query: 'x' } });
    expect(s.activeWorkStage).toBe('research');
    s = appReducer(s, { type: 'agent/status', status: 'offline' });
    expect(s.activeWorkStage).toBeNull();
  });

  it('updates streamed tool input without creating duplicate cards', () => {
    let s = emit(initialState, { type: 'turn_start' });
    s = emit(s, { type: 'tool_start', tool: 'Read', toolCallId: 'call-a', input: {} });
    s = emit(s, { type: 'tool_update', tool: 'Read', toolCallId: 'call-a', input: { file_path: 'a.ts' }, partial: true });
    const turn = s.chat.find((item) => item.kind === 'turn');
    if (!turn || turn.kind !== 'turn') throw new Error('expected a turn');
    expect(turn.steps).toHaveLength(1);
    expect(turn.steps[0]).toMatchObject({ tool: 'Read', toolCallId: 'call-a', status: 'running', input: { file_path: 'a.ts' } });
    expect(s.workLog.find((entry) => entry.type === 'tool' && entry.toolCallId === 'call-a')).toMatchObject({ detail: '{"file_path":"a.ts"}' });
  });

  it('matches same-name tool results by tool-call id', () => {
    let s = emit(initialState, { type: 'turn_start' });
    s = emit(s, { type: 'tool_start', tool: 'Read', toolCallId: 'call-a', input: { path: 'a.ts' } });
    s = emit(s, { type: 'tool_start', tool: 'Read', toolCallId: 'call-b', input: { path: 'b.ts' } });
    s = emit(s, { type: 'tool_result', tool: 'Read', toolCallId: 'call-a', ok: true, output: 'first' });
    s = emit(s, { type: 'tool_result', tool: 'Read', toolCallId: 'call-b', ok: true, output: 'second' });
    const turn = s.chat.find((item) => item.kind === 'turn');
    if (!turn || turn.kind !== 'turn') throw new Error('expected a turn');
    expect(turn.steps.map((step) => [step.toolCallId, step.output])).toEqual([['call-a', 'first'], ['call-b', 'second']]);
  });

  it('shows sub-agent lifecycle in the same work stream', () => {
    let s = emit(initialState, { type: 'turn_start' });
    s = emit(s, { type: 'subagent_started', id: 'gibbs', expert: 'Gibbs', goal: '审计工具调用' });
    expect(s.workLog.at(-1)).toMatchObject({ phase: 'running', title: 'Gibbs开始工作' });
    s = emit(s, { type: 'subagent_done', id: 'gibbs', expert: 'Gibbs', ok: true, answer: '完成', durationMs: 800 });
    expect(s.workLog.filter((entry) => entry.data && typeof entry.data === 'object' && (entry.data as { subagentId?: string }).subagentId === 'gibbs')).toHaveLength(1);
    expect(s.workLog.at(-1)).toMatchObject({ phase: 'done', title: 'Gibbs已完成', durationMs: 800 });
  });

  it('drops an empty turn that ran no tools (pure chat reply)', () => {
    let s = emit(initialState, { type: 'turn_start' });
    s = emit(s, { type: 'assistant_message', text: 'hi there' });
    s = emit(s, { type: 'turn_done' });
    expect(s.chat.some((item) => item.kind === 'turn')).toBe(false);
    expect(s.chat.filter((item) => item.kind === 'assistant')).toHaveLength(1);
  });

  it('records the CLI failure reason when a turn ends in error', () => {
    // The CLI puts WHY a turn failed on turn_done.reason. Nothing used to read
    // it, so a failed turn left the transcript empty — the user saw the turn
    // stop with no explanation and no way to tell a crash from a refusal.
    let s = emit(initialState, { type: 'turn_start' });
    s = emit(s, { type: 'turn_done', status: 'error', reason: 'API key missing for provider deepseek' });
    const errors = s.chat.filter((item) => item.kind === 'error');
    expect(errors).toHaveLength(1);
    expect(errors[0]).toMatchObject({ kind: 'error', text: 'API key missing for provider deepseek' });
    expect(s.agentStatus).toBe('ready');
  });

  it('still explains a failed turn that carries no reason', () => {
    // A silent failure is the worst outcome: the turn stops and the user has
    // nothing to act on. When the CLI gives no reason, say so explicitly rather
    // than closing the turn in silence.
    let s = emit(initialState, { type: 'turn_start' });
    s = emit(s, { type: 'turn_done', status: 'error' });
    const errors = s.chat.filter((item) => item.kind === 'error');
    expect(errors).toHaveLength(1);
    expect(String((errors[0] as { text?: string }).text)).toContain('没有返回原因');
    expect(s.agentStatus).toBe('ready');
  });

  it('adds no error item for a successful turn, even if a reason rides along', () => {
    let s = emit(initialState, { type: 'turn_start' });
    s = emit(s, { type: 'turn_done', status: 'ok', reason: 'not a failure' });
    expect(s.chat.filter((item) => item.kind === 'error')).toHaveLength(0);
    expect(s.agentStatus).toBe('ready');
  });

  it('computer_screenshot results surface the PNG as an inline data URL on the step', () => {
    let s = emit(initialState, { type: 'turn_start' });
    s = emit(s, { type: 'tool_start', tool: 'computer_screenshot', input: {} });
    s = emit(s, {
      type: 'tool_result', tool: 'computer_screenshot', ok: true, output: 'Screenshot saved',
      data: { computerImage: { mediaType: 'image/png', data: 'AAAA', path: '.aicode/computer/shot.png' } },
    });
    const turn = s.chat.find((item) => item.kind === 'turn');
    if (!turn || turn.kind !== 'turn') throw new Error('expected a turn');
    expect(turn.steps[0]?.screenshot).toBe('data:image/png;base64,AAAA');
    // Non-screenshot tools never gain the field.
    s = emit(s, { type: 'tool_start', tool: 'computer_click', input: { x: 1, y: 2 } });
    s = emit(s, { type: 'tool_result', tool: 'computer_click', ok: true, output: 'clicked' });
    const turn2 = s.chat.find((item) => item.kind === 'turn');
    if (!turn2 || turn2.kind !== 'turn') throw new Error('expected a turn');
    expect(turn2.steps[1]?.screenshot).toBeUndefined();
  });

  it('marks an approval card as decided so its buttons disable', () => {
    let s = emit(initialState, { type: 'approval_needed', requestId: 'approval_1', tool: 'write_file', message: 'Approve write?', input: { path: 'note.md' } });
    s = appReducer(s, { type: 'approval/decided', requestId: 'approval_1', decision: 'allow_once' });
    const card = s.chat.find((item) => item.kind === 'approval');
    if (card?.kind !== 'approval') throw new Error('expected approval card');
    expect(card.decided).toBe('allow_once');
  });

  it('sandbox auto-decided approvals arrive already decided with their reason', () => {
    const s = emit(initialState, {
      type: 'approval_needed', requestId: 'auto-1', tool: 'write_file', risk: 'write',
      message: 'allow?', input: { path: 'C:/Windows/x.dll' },
      autoDecision: 'deny', autoReason: '沙箱拦截：写入目标在工作区之外',
      diff: { path: 'C:/Windows/x.dll', originalContent: '', modifiedContent: 'x' },
    });
    const card = s.chat.find((item) => item.kind === 'approval');
    if (card?.kind !== 'approval') throw new Error('expected approval card');
    expect(card.decided).toBe('deny');
    expect(card.autoReason).toBe('沙箱拦截：写入目标在工作区之外');
    expect(card.diff?.status).toBe('rejected');
    expect(s.pendingDiffs.find((d) => d.id === 'auto-1')?.status).toBe('rejected');
  });

  it('sandbox auto-allow folds without a diff and stays decided', () => {
    const s = emit(initialState, {
      type: 'approval_needed', requestId: 'auto-2', tool: 'read_file', risk: 'read',
      message: 'allow?', input: { path: 'a.ts' },
      autoDecision: 'allow_once', autoReason: '沙箱 strict 模式：自动批准只读操作',
    });
    const card = s.chat.find((item) => item.kind === 'approval');
    if (card?.kind !== 'approval') throw new Error('expected approval card');
    expect(card.decided).toBe('allow_once');
    expect(card.diff).toBeUndefined();
  });

  it('compaction started appends a running divider, completed flips it in place', () => {
    let s = emit(initialState, { type: 'context_compaction', phase: 'started', auto: true, before: 42 });
    const rows = s.chat.filter((item) => item.kind === 'compaction');
    expect(rows).toHaveLength(1);
    expect(rows[0].kind === 'compaction' && rows[0].phase).toBe('running');
    s = emit(s, { type: 'context_compaction', phase: 'completed', auto: true, before: 42, after: 3 });
    const after = s.chat.filter((item) => item.kind === 'compaction');
    expect(after).toHaveLength(1);
    expect(after[0].kind === 'compaction' && after[0].phase).toBe('done');
    expect(after[0].kind === 'compaction' && after[0].after).toBe(3);
    // The work log records the outcome for the details panel.
    expect(s.workLog.some((e) => e.title === '上下文已自动压缩')).toBe(true);
  });

  it('manual /compact divider says 已压缩 (not 自动), and failure flips to failed', () => {
    let s = emit(initialState, { type: 'context_compaction', phase: 'started', auto: false, before: 30 });
    s = emit(s, { type: 'context_compaction', phase: 'failed', auto: false, reason: 'provider exploded' });
    const row = s.chat.find((item) => item.kind === 'compaction');
    expect(row?.kind === 'compaction' && row.phase).toBe('failed');
    expect(row?.kind === 'compaction' && row.reason).toBe('provider exploded');
    expect(s.workLog.some((e) => e.title === '上下文压缩失败')).toBe(true);
  });

  it('a completed event without a prior started still appends a done row', () => {
    const s = emit(initialState, { type: 'context_compaction', phase: 'completed', auto: true, before: 40, after: 3 });
    const row = s.chat.find((item) => item.kind === 'compaction');
    expect(row?.kind === 'compaction' && row.phase).toBe('done');
  });

  const statsEvent = (inputTokens: number, cacheRead: number, reported = true) => ({
    type: 'context_stats', provider: 'p', model: 'm',
    inputTokens, outputTokens: 800,
    providerCacheReported: reported, cacheReadTokens: cacheRead, cacheCreationTokens: 0,
    predictedPromptCacheRate: null,
    categories: { messages: 1, systemTools: 1, mcpTools: 0, skills: 0, systemPrompt: 1, other: 0 },
    localCache: { totalHits: 0, totalMisses: 0, totalLookups: 0, hitRate: null, buckets: [] },
  });

  it('stamps per-turn ctx/cache numbers onto the running turn (Codex footer)', () => {
    let s = emit(initialState, { type: 'turn_start' });
    s = emit(s, { type: 'tool_start', tool: 'read_file', input: { path: 'a.ts' } });
    s = emit(s, statsEvent(14200, 13206));
    const turn = s.chat.find((item) => item.kind === 'turn');
    if (!turn || turn.kind !== 'turn') throw new Error('expected a turn');
    // `inputTokens` is net of the cached part, so the prompt the model read is
    // the sum. 13206 / 27406 ≈ 48%, not 13206 / 14200 = 93%.
    expect(turn.ctxTokens).toBe(27406);
    expect(turn.cacheRate).toBe(48);
    expect(s.contextStats?.inputTokens).toBe(14200);
  });

  it('omits cache rate when the provider never reported cache metrics', () => {
    let s = emit(initialState, { type: 'turn_start' });
    s = emit(s, statsEvent(900, 0, false));
    const turn = s.chat.find((item) => item.kind === 'turn');
    if (!turn || turn.kind !== 'turn') throw new Error('expected a turn');
    expect(turn.ctxTokens).toBe(900);
    expect(turn.cacheRate).toBeNull();
  });

  it('never stamps a finished turn with a later snapshot', () => {
    let s = emit(initialState, { type: 'turn_start' });
    s = emit(s, { type: 'tool_start', tool: 'read_file', input: { path: 'a.ts' } });
    s = emit(s, statsEvent(1000, 900));
    s = emit(s, { type: 'turn_done' });
    s = emit(s, statsEvent(9999, 0));
    const turn = s.chat.find((item) => item.kind === 'turn');
    if (!turn || turn.kind !== 'turn') throw new Error('expected a turn');
    expect(turn.ctxTokens).toBe(1900);
    expect(s.contextStats?.inputTokens).toBe(9999);
  });

  it('restores a persisted context snapshot when loading a session', () => {
    const persisted = statsEvent(82000, 64000);
    const s = appReducer(initialState, { type: 'chat/load', sessionId: 'persisted', chat: [], contextStats: persisted as never });
    expect(s.contextStats?.inputTokens).toBe(82000);
    expect(s.contextStats?.cacheReadTokens).toBe(64000);
  });

  it('ignores incomplete context snapshots instead of converting them to zero', () => {
    let s = emit(initialState, statsEvent(82000, 64000));
    s = emit(s, {
      type: 'context_stats', provider: 'p', model: 'm',
      categories: { messages: 1, systemTools: 1, mcpTools: 0, skills: 0, systemPrompt: 1, other: 0 },
      localCache: { totalHits: 0, totalMisses: 0, totalLookups: 0, hitRate: null, buckets: [] },
    });
    expect(s.contextStats?.inputTokens).toBe(82000);
    expect(s.contextStats?.cacheReadTokens).toBe(64000);
  });

  it('sums session-wide change totals across turns for the topbar badge', () => {
    let s = emit(initialState, { type: 'turn_start' });
    s = emit(s, { type: 'tool_start', tool: 'write_file', input: { path: 'a.ts' } });
    s = emit(s, { type: 'tool_result', tool: 'write_file', ok: true, output: 'ok', data: { added: 10, removed: 2 } });
    s = emit(s, { type: 'turn_done' });
    s = emit(s, { type: 'turn_start' });
    s = emit(s, { type: 'tool_start', tool: 'apply_patch', input: { path: 'b.ts' } });
    s = emit(s, { type: 'tool_result', tool: 'apply_patch', ok: true, output: 'ok', data: { added: 5, removed: 3 } });
    s = emit(s, { type: 'turn_done' });
    expect(sessionChangeTotals(s.chat)).toEqual({ added: 15, removed: 5 });
  });

  it('returns null session change totals when nothing was written', () => {
    let s = emit(initialState, { type: 'turn_start' });
    s = emit(s, { type: 'assistant_message', text: 'hi' });
    s = emit(s, { type: 'turn_done' });
    expect(sessionChangeTotals(s.chat)).toBeNull();
  });

  it('groups this conversation\'s changes per file', () => {
    let s = emit(initialState, { type: 'turn_start' });
    s = emit(s, { type: 'tool_start', tool: 'write_file', input: { path: 'a.ts' } });
    s = emit(s, { type: 'tool_result', tool: 'write_file', ok: true, output: 'ok', data: { path: 'a.ts', added: 10, removed: 2 } });
    s = emit(s, { type: 'turn_done' });
    // Same file touched again in a later turn: one row, summed.
    s = emit(s, { type: 'turn_start' });
    s = emit(s, { type: 'tool_start', tool: 'apply_patch', input: { path: 'a.ts' } });
    s = emit(s, { type: 'tool_result', tool: 'apply_patch', ok: true, output: 'ok', data: { path: 'a.ts', added: 3, removed: 1 } });
    s = emit(s, { type: 'tool_start', tool: 'write_file', input: { path: 'b.ts' } });
    s = emit(s, { type: 'tool_result', tool: 'write_file', ok: true, output: 'ok', data: { path: 'b.ts', added: 20, removed: 0 } });
    s = emit(s, { type: 'turn_done' });
    const files = sessionChangedFiles(s.chat);
    // Largest change first, and one row per path.
    expect(files).toEqual([
      { path: 'b.ts', added: 20, removed: 0 },
      { path: 'a.ts', added: 13, removed: 3 },
    ]);
  });

  it('reports no changed files for a conversation that only talked', () => {
    let s = emit(initialState, { type: 'turn_start' });
    s = emit(s, { type: 'assistant_message', text: 'hi' });
    s = emit(s, { type: 'turn_done' });
    expect(sessionChangedFiles(s.chat)).toEqual([]);
  });

  it('matches a tool_result to its running step without diff data', () => {
    let s = emit(initialState, { type: 'turn_start' });
    s = emit(s, { type: 'tool_start', tool: 'shell', input: { command: 'ls' } });
    s = emit(s, { type: 'tool_result', tool: 'shell', ok: true, output: 'files' });
    s = emit(s, { type: 'turn_done' });
    const turn = s.chat.find((item) => item.kind === 'turn');
    if (turn?.kind !== 'turn') throw new Error('expected a turn');
    expect(turn.added).toBe(0);
    expect(turn.removed).toBe(0);
    expect(turn.steps[0]).toMatchObject({ tool: 'shell', status: 'done', output: 'files' });
  });

  it('does not report a read-only tool as a changed file', () => {
    // read_file returns data.path but never touches the file. Treating that as
    // a change made a pure read turn claim "1 个文件已更改".
    let s = emit(initialState, { type: 'turn_start' });
    s = emit(s, { type: 'tool_start', tool: 'read_file', input: { path: 'package.json' } });
    s = emit(s, { type: 'tool_result', tool: 'read_file', ok: true, output: '{}', data: { path: 'package.json', bytesRead: 120 } });
    s = emit(s, { type: 'turn_done' });
    const turn = s.chat.find((item) => item.kind === 'turn');
    if (turn?.kind !== 'turn') throw new Error('expected a turn');
    expect(turn.files).toEqual([]);
    expect(turn.steps[0]).toMatchObject({ tool: 'read_file', status: 'done' });
  });

  it('collects distinct changed files with checkpoint ids, merging repeat writes', () => {
    let s = emit(initialState, { type: 'turn_start' });
    // Two writes to the same file plus one to another: the summary shows 2
    // distinct files, and the repeated file merges its line counts + ids.
    s = emit(s, { type: 'tool_start', tool: 'write_file', input: { path: 'a.ts' } });
    s = emit(s, { type: 'tool_result', tool: 'write_file', ok: true, data: { path: 'a.ts', added: 10, removed: 2, checkpointId: 'cp_a1' } });
    s = emit(s, { type: 'tool_start', tool: 'write_file', input: { path: 'a.ts' } });
    s = emit(s, { type: 'tool_result', tool: 'write_file', ok: true, data: { path: 'a.ts', added: 3, removed: 1, checkpointId: 'cp_a2' } });
    s = emit(s, { type: 'tool_start', tool: 'write_file', input: { path: 'b.ts' } });
    s = emit(s, { type: 'tool_result', tool: 'write_file', ok: true, data: { path: 'b.ts', added: 5, removed: 0, checkpointId: 'cp_b1' } });
    s = emit(s, { type: 'turn_done' });
    const turn = s.chat.find((item) => item.kind === 'turn');
    if (turn?.kind !== 'turn') throw new Error('expected a turn');
    expect(turn.files).toHaveLength(2);
    const a = turn.files.find((f) => f.path === 'a.ts')!;
    expect(a.added).toBe(13);
    expect(a.removed).toBe(3);
    expect(a.checkpointIds).toEqual(['cp_a1', 'cp_a2']);
    expect(turn.added).toBe(18);
    expect(turn.removed).toBe(3);
  });

  it('reflects the undo lifecycle on the matching turn', () => {
    let s = emit(initialState, { type: 'turn_start' });
    s = emit(s, { type: 'tool_start', tool: 'write_file', input: { path: 'a.ts' } });
    s = emit(s, { type: 'tool_result', tool: 'write_file', ok: true, data: { path: 'a.ts', added: 4, removed: 0, checkpointId: 'cp_1' } });
    s = emit(s, { type: 'turn_done' });
    const turnId = s.chat.find((item) => item.kind === 'turn')!.id;

    s = appReducer(s, { type: 'turn/undo-state', turnId, undo: 'undoing' });
    let turn = s.chat.find((item) => item.id === turnId);
    if (turn?.kind !== 'turn') throw new Error('expected a turn');
    expect(turn.undo).toBe('undoing');

    s = appReducer(s, { type: 'turn/undo-state', turnId, undo: 'undone' });
    turn = s.chat.find((item) => item.id === turnId);
    if (turn?.kind !== 'turn') throw new Error('expected a turn');
    expect(turn.undo).toBe('undone');
  });
});

describe('activeTurnProgress', () => {
  it('returns null when agent is ready but not running', () => {
    const state = { ...initialState, agentStatus: 'ready' as const };
    expect(activeTurnProgress(state)).toBeNull();
  });

  it('returns null when agent is running but no active turn', () => {
    const state = { ...initialState, agentStatus: 'running' as const };
    expect(activeTurnProgress(state)).toBeNull();
  });

  it('returns progress data when agent is running with an active turn', () => {
    let s = appReducer(initialState, { type: 'agent/event', event: { type: 'turn_start' } });
    s = { ...s, agentStatus: 'running' as const };
    s = appReducer(s, { type: 'agent/event', event: { type: 'tool_start', tool: 'write_file', input: { path: 'a.ts' } } });
    s = { ...s, agentStatus: 'running' as const };
    s = appReducer(s, { type: 'agent/event', event: { type: 'tool_result', tool: 'write_file', ok: true, data: { added: 10, removed: 2 } } });
    s = { ...s, agentStatus: 'running' as const };
    
    const progress = activeTurnProgress(s);
    expect(progress).not.toBeNull();
    expect(progress?.stepCount).toBe(1);
    expect(progress?.added).toBe(10);
    expect(progress?.removed).toBe(2);
    expect(progress?.lastTool).toBe('write_file');
    expect(progress?.elapsedMs).toBeGreaterThanOrEqual(0);
  });

  it('tracks cumulative changes across multiple tools', () => {
    let s = appReducer(initialState, { type: 'agent/event', event: { type: 'turn_start' } });
    s = { ...s, agentStatus: 'running' as const };
    s = appReducer(s, { type: 'agent/event', event: { type: 'tool_start', tool: 'write_file', input: { path: 'a.ts' } } });
    s = { ...s, agentStatus: 'running' as const };
    s = appReducer(s, { type: 'agent/event', event: { type: 'tool_result', tool: 'write_file', ok: true, data: { added: 5, removed: 1 } } });
    s = { ...s, agentStatus: 'running' as const };
    s = appReducer(s, { type: 'agent/event', event: { type: 'tool_start', tool: 'edit_file', input: { path: 'b.ts' } } });
    s = { ...s, agentStatus: 'running' as const };
    s = appReducer(s, { type: 'agent/event', event: { type: 'tool_result', tool: 'edit_file', ok: true, data: { added: 3, removed: 2 } } });
    s = { ...s, agentStatus: 'running' as const };
    
    const progress = activeTurnProgress(s);
    expect(progress?.stepCount).toBe(2);
    expect(progress?.added).toBe(8);
    expect(progress?.removed).toBe(3);
    expect(progress?.lastTool).toBe('edit_file');
  });
});

// ─── P0 execution-overhaul: lifecycle reducer guarantees ─────────────────────

describe('agent event lifecycle (P0)', () => {
  it('duplicate turn_start for an open turn keeps the workLog', () => {
    let s = appReducer(initialState, { type: 'agent/event', event: { type: 'turn_start' } });
    s = appReducer(s, { type: 'agent/event', event: { type: 'info', message: 'step one happened' } });
    const logLen = s.workLog.length;
    expect(logLen).toBeGreaterThan(0);

    // The CLI emits a second turn_start from inside runAgentTurn for the same
    // bridge turn; it must not wipe the log the first one started filling.
    s = appReducer(s, { type: 'agent/event', event: { type: 'turn_start' } });
    expect(s.workLog.length).toBe(logLen);
    expect(s.chat.filter((item) => item.kind === 'turn')).toHaveLength(1);
  });

  it('agent_offline closes the open turn, denies undecided approvals and clears pendingDiffs', () => {
    let s = appReducer(initialState, { type: 'agent/event', event: { type: 'turn_start' } });
    s = appReducer(s, { type: 'agent/event', event: { type: 'tool_start', tool: 'write_file', input: { path: 'a.ts' } } });
    s = appReducer(s, {
      type: 'agent/event',
      event: { type: 'approval_needed', requestId: 'req-1', tool: 'write_file', message: 'allow?', diff: { path: 'a.ts', originalContent: '', modifiedContent: 'new' } },
    });
    expect(s.pendingDiffs).toHaveLength(1);

    s = appReducer(s, { type: 'agent/event', event: { type: 'agent_offline', code: 1 } });
    // The dead bridge can never answer approvals; undecided ones are denied.
    const approvals = s.chat.filter((item) => item.kind === 'approval');
    expect(approvals).toHaveLength(1);
    expect(approvals[0].decided).toBe('deny');
    expect(approvals[0].diff?.status).toBe('rejected');
    expect(s.pendingDiffs).toHaveLength(0);
    // Zombie turn closed, status offline.
    expect(s.chat.filter((item) => item.kind === 'turn' && item.endedAt === undefined)).toHaveLength(0);
    expect(s.agentStatus).toBe('offline');
  });

  it('leaves the native pipe diagnostic classified by the bridge out of the conversation', () => {
    const before = appReducer(initialState, { type: 'agent/event', event: { type: 'bridge_warning', message: '[1115/220454.373:ERROR:registration_protocol_win.cc(136)] TransactNamedPipe: 管道的另一端上无任何进程。 (0xE9)' } });
    expect(before.chat).toHaveLength(0);
  });

  it('undo_done flips the requesting turn card by undoId', () => {
    let s = appReducer(initialState, { type: 'agent/event', event: { type: 'turn_start' } });
    s = appReducer(s, { type: 'agent/event', event: { type: 'tool_result', tool: 'write_file', ok: true, data: { path: 'a.ts', added: 3, removed: 0, checkpointId: 'cp-1' } } });
    s = appReducer(s, { type: 'agent/event', event: { type: 'turn_done', status: 'ok' } });
    const turn = s.chat.find((item) => item.kind === 'turn');
    expect(turn).toBeDefined();

    s = appReducer(s, { type: 'turn/undo-state', turnId: turn!.id, undo: 'undoing' });
    // IPC ack already said ok — but the authoritative undo_done says failed.
    s = appReducer(s, { type: 'agent/event', event: { type: 'undo_done', undoId: turn!.id, ok: false, reverted: 0 } });
    expect(s.chat.find((item) => item.kind === 'turn')?.undo).toBe('failed');

    s = appReducer(s, { type: 'agent/event', event: { type: 'undo_done', undoId: 'does-not-match', ok: true } });
    expect(s.chat.find((item) => item.kind === 'turn')?.undo).toBe('failed');
  });

  it('bridge_ready transitions a starting bridge to ready and records its session', () => {
    let s = appReducer(initialState, { type: 'agent/status', status: 'starting' });
    s = appReducer(s, { type: 'agent/event', event: { type: 'bridge_ready', sessionId: 'sess-1', provider: 'mock', model: 'm' } });
    expect(s.agentStatus).toBe('ready');
    expect(s.activeSessionId).toBe('sess-1');
  });

  describe('background conversation attribution', () => {
    it('does not fold a session that is running elsewhere into the visible chat', () => {
      // The chat is on sess-1; sess-2 is still working from a conversation the
      // user switched away from. Its output must not land in this transcript.
      let s = appReducer(initialState, { type: 'agent/event', event: { type: 'bridge_ready', sessionId: 'sess-1' } });
      s = appReducer(s, { type: 'agent/event', event: { type: 'turn_start', sessionId: 'sess-2' } });
      expect(s.runningSessions).toContain('sess-2');

      s = appReducer(s, { type: 'agent/event', event: { type: 'assistant_delta', sessionId: 'sess-2', text: '后台会话的输出' } });
      expect(s.chat.some((item) => item.kind === 'assistant' && item.text.includes('后台会话的输出'))).toBe(false);
    });

    it('does not adopt an idle background session into an empty chat', () => {
      // No session on screen and sess-2 is not mid-turn, so it is not "ours" by
      // virtue of being the only id in flight — a new chat must stay empty.
      let s = appReducer(initialState, { type: 'agent/event', event: { type: 'bridge_ready', sessionId: 'sess-1' } });
      s = appReducer(s, { type: 'agent/event', event: { type: 'turn_start', sessionId: 'sess-2' } });
      s = appReducer(s, { type: 'chat/clear' });
      expect(s.activeSessionId).toBeNull();

      s = appReducer(s, { type: 'agent/event', event: { type: 'assistant_delta', sessionId: 'sess-2', text: '不该出现' } });
      expect(s.chat.some((item) => item.kind === 'assistant')).toBe(false);
      expect(s.activeSessionId).toBeNull();
    });

    it('adopts the starting bridge into a fresh chat', () => {
      // The converse: nothing on screen and nothing else running, so the
      // bridge_ready the user just triggered belongs here.
      const s = appReducer(initialState, { type: 'agent/event', event: { type: 'bridge_ready', sessionId: 'sess-new' } });
      expect(s.activeSessionId).toBe('sess-new');
      expect(s.agentStatus).toBe('ready');
    });

    it('never adopts an event explicitly marked background', () => {
      let s = appReducer(initialState, { type: 'agent/event', event: { type: 'bridge_ready', sessionId: 'sess-1' } });
      s = appReducer(s, { type: 'agent/event', event: { type: 'assistant_delta', sessionId: 'sess-1', text: '不该出现', background: true } });
      expect(s.chat.some((item) => item.kind === 'assistant')).toBe(false);
    });
  });

  it('error events do not force agentStatus back to ready', () => {
    let s = appReducer(initialState, { type: 'agent/status', status: 'running' });
    s = appReducer(s, { type: 'agent/event', event: { type: 'error', message: 'provider exploded' } });
    // A mid-turn error must not claim the bridge is ready; the turn lifecycle
    // (turn_done / agent_offline) owns the status transitions.
    expect(s.agentStatus).toBe('running');
  });

  describe('task board updates', () => {
    const update = (overrides: Record<string, unknown> = {}) => ({
      type: 'task_board_updated' as const,
      sessionId: 'sess-1',
      id: 'board_1',
      boardId: 'board_1',
      title: '任务板规划落地',
      goal: '把规划权交给模型',
      status: 'draft',
      runtimeMode: 'awaiting_confirm',
      tasks: [],
      ...overrides,
    });

    it('keeps startedAt across updates of the same board', () => {
      // The bridge used to send only `boardId` while the renderer read `board.id`,
      // so the ids never matched and the goal elapsed timer restarted on every
      // task change. Time is pinned: two updates in the same millisecond would
      // make the assertion pass even if the timer had restarted.
      const now = vi.spyOn(Date, 'now').mockReturnValue(1_000);
      try {
        let s = appReducer(initialState, { type: 'agent/event', event: update() });
        expect(s.taskBoard?.startedAt).toBe(1_000);
        now.mockReturnValue(9_000);
        s = appReducer(s, { type: 'agent/event', event: update({ runtimeMode: 'executing' }) });
        expect(s.taskBoard?.startedAt).toBe(1_000);
        expect(s.taskBoard?.runtimeMode).toBe('executing');
      } finally {
        now.mockRestore();
      }
    });

    it('keeps startedAt when only boardId is sent', () => {
      // Tolerate the older payload shape rather than resetting the timer.
      const now = vi.spyOn(Date, 'now').mockReturnValue(1_000);
      try {
        let s = appReducer(initialState, { type: 'agent/event', event: update() });
        now.mockReturnValue(9_000);
        s = appReducer(s, { type: 'agent/event', event: { ...update(), id: undefined } });
        expect(s.taskBoard?.startedAt).toBe(1_000);
      } finally {
        now.mockRestore();
      }
    });

    it('normalizes a corrupt task list before other panels read it', () => {
      const next = appReducer(initialState, { type: 'agent/event', event: {
        type: 'task_board_updated',
        id: 'board_bad',
        title: '坏任务板',
        goal: '恢复',
        status: 'active',
        runtimeMode: 'paused',
        tasks: null,
      } as any });
      expect(next.taskBoard?.tasks).toEqual([]);
      expect(next.taskBoard?.error).toContain('任务列表格式无效');
    });

    it('restarts the timer for a different board', () => {
      const now = vi.spyOn(Date, 'now').mockReturnValue(1_000);
      try {
        let s = appReducer(initialState, { type: 'agent/event', event: update() });
        expect(s.taskBoard?.startedAt).toBe(1_000);
        now.mockReturnValue(9_000);
        s = appReducer(s, { type: 'agent/event', event: update({ id: 'board_2', boardId: 'board_2' }) });
        expect(s.taskBoard?.id).toBe('board_2');
        expect(s.taskBoard?.startedAt).toBe(9_000);
      } finally {
        now.mockRestore();
      }
    });

    it('carries the plan document through to state', () => {
      const s = appReducer(initialState, { type: 'agent/event', event: update({ planMarkdown: '## 目标\n计划正文' }) });
      expect(s.taskBoard?.planMarkdown).toBe('## 目标\n计划正文');
    });
  });

  describe('supervisor updates', () => {
    const unit = (overrides: Record<string, unknown> = {}) => ({
      id: 'worker',
      kind: 'subagent' as const,
      label: '重构 tasks',
      status: 'running' as const,
      steps: 3,
      startedAt: 1_000,
      updatedAt: 2_000,
      ...overrides,
    });

    it('stores the aggregate snapshot', () => {
      const s = appReducer(initialState, {
        type: 'agent/event',
        event: { type: 'supervisor_updated', units: [unit()], running: 1, done: 0, failed: 0, steps: 3 },
      });
      expect(s.supervisor?.running).toBe(1);
      expect(s.supervisor?.units).toHaveLength(1);
      expect(s.supervisor?.units[0].label).toBe('重构 tasks');
    });

    it('replaces the snapshot instead of merging it', () => {
      // A unit that finished must leave the running list; merging would leave a
      // stale "running" row behind forever.
      let s = appReducer(initialState, {
        type: 'agent/event',
        event: { type: 'supervisor_updated', units: [unit()], running: 1, done: 0, failed: 0, steps: 3 },
      });
      s = appReducer(s, {
        type: 'agent/event',
        event: {
          type: 'supervisor_updated',
          units: [unit({ status: 'done', finishedAt: 5_000 })],
          running: 0,
          done: 1,
          failed: 0,
          steps: 3,
        },
      });
      expect(s.supervisor?.running).toBe(0);
      expect(s.supervisor?.units[0].status).toBe('done');
    });

    it('tolerates a snapshot with no units array', () => {
      const s = appReducer(initialState, { type: 'agent/event', event: { type: 'supervisor_updated' } });
      expect(s.supervisor?.units).toEqual([]);
    });
  });

  describe('error display', () => {
    const errorEvent = (message: string) => appReducer(initialState, { type: 'agent/event', event: { type: 'error', message } });

    it('does not add a red error row for a transient model follow-up failure', () => {
      const message = '模型后续请求失败，整体任务尚未确认完成。模型总结时连接中断（503 Service temporarily unavailable）。';
      const state = errorEvent(message);
      expect(state.chat.some((item) => item.kind === 'error')).toBe(false);
    });

    it('shows the error message when the CLI provides one', () => {
      const errors = errorEvent('API key missing for provider deepseek').chat.filter((item) => item.kind === 'error');
      expect(errors).toHaveLength(1);
      expect(String((errors[0] as { text?: string }).text)).toBe('API key missing for provider deepseek');
    });

    it('says the cause is missing rather than showing a generic label', () => {
      // "Agent error" reads like an explanation and tells the user nothing.
      const errors = errorEvent('').chat.filter((item) => item.kind === 'error');
      expect(errors).toHaveLength(1);
      const text = String((errors[0] as { text?: string }).text);
      expect(text).not.toBe('Agent error');
      expect(text).toContain('没有提供原因');
    });

    it('treats a whitespace-only message as missing', () => {
      const errors = errorEvent('   ').chat.filter((item) => item.kind === 'error');
      expect(String((errors[0] as { text?: string }).text)).toContain('没有提供原因');
    });

    it('does not append a red row when turn_done only reports the transient follow-up failure', () => {
      let state = appReducer(initialState, { type: 'agent/event', event: { type: 'turn_start' } });
      state = appReducer(state, { type: 'agent/event', event: {
        type: 'turn_done', status: 'error',
        reason: '模型后续请求失败，整体任务尚未确认完成。模型总结时连接中断（503 Service temporarily unavailable）。',
      } });
      expect(state.chat.some((item) => item.kind === 'error')).toBe(false);
      expect(state.agentStatus).toBe('ready');
    });

    it('does not append a red row when the CLI marks a recoverable failure as internal', () => {
      let state = appReducer(initialState, { type: 'agent/event', event: { type: 'turn_start' } });
      state = appReducer(state, { type: 'agent/event', event: {
        type: 'turn_done', status: 'error', suppressUserError: true,
        reason: 'Completion fixture rejected the follow-up request',
      } });
      expect(state.chat.some((item) => item.kind === 'error')).toBe(false);
      expect(state.agentStatus).toBe('ready');
    });
  });

  describe('preview panes', () => {
    const tab = (over: Partial<PreviewTab> & { id: string }) => ({
      title: over.id,
      kind: 'docx' as const,
      descriptor: { absolutePath: 'C:/w/a.docx', relativePath: 'a.docx', name: 'a.docx', ext: '.docx', kind: 'docx' as const, size: 1, token: 't' },
      status: 'ready' as const,
      zoom: 1,
      fitWidth: true,
      ...over,
    });

    it('starts in single layout and switches to grid', () => {
      expect(initialState.preview.layout).toBe('single');
      const s = appReducer(initialState, { type: 'preview/setLayout', layout: 'grid' });
      expect(s.preview.layout).toBe('grid');
    });

    it('bumps only the revision of the tab showing the changed file', () => {
      // This is what makes an agent's write to an open document redraw its
      // pane. Only the matching tab may change, or one file's edit would blank
      // every other pane.
      let s = appReducer(initialState, { type: 'preview/open', tab: tab({ id: 'a' }) });
      s = appReducer(s, { type: 'preview/open', tab: tab({
        id: 'b',
        descriptor: { absolutePath: 'C:/w/b.xlsx', relativePath: 'b.xlsx', name: 'b.xlsx', ext: '.xlsx', kind: 'xlsx', size: 1, token: 't2' },
      }) });

      const before = s.preview.tabs.map((t) => t.revision ?? 0);
      s = appReducer(s, { type: 'preview/changed', absolutePath: 'C:/w/a.docx' });

      const byId = Object.fromEntries(s.preview.tabs.map((t) => [t.id, t.revision ?? 0]));
      expect(byId.a).toBe(before[0] + 1);
      expect(byId.b).toBe(before[1]);
    });

    it('clears session result tabs when starting a fresh conversation', () => {
      const result = tab({ id: 'app-frame-old', sessionId: 'old-session' });
      let s = appReducer({ ...initialState, activeSessionId: 'old-session' }, { type: 'preview/open', tab: result });
      s = appReducer(s, { type: 'chat/clear' });
      expect(s.activeSessionId).toBeNull();
      expect(s.preview.tabs).toEqual([]);
      expect(s.preview.activeTabId).toBeNull();
      expect(s.preview.open).toBe(false);
    });

    it('matches the path regardless of separators and case', () => {
      // The watcher reports a Windows path; the descriptor may carry either
      // form. A missed match means the pane silently never refreshes.
      let s = appReducer(initialState, { type: 'preview/open', tab: tab({ id: 'a' }) });
      s = appReducer(s, { type: 'preview/changed', absolutePath: 'c:\\W\\A.DOCX' });
      expect(s.preview.tabs[0].revision).toBe(1);
    });

    it('returns the same state object when nothing matches', () => {
      // Identity matters: a new object re-renders every pane on every unrelated
      // file write in the workspace.
      let s = appReducer(initialState, { type: 'preview/open', tab: tab({ id: 'a' }) });
      const after = appReducer(s, { type: 'preview/changed', absolutePath: 'C:/w/other.ts' });
      expect(after).toBe(s);
    });

    it('does not force a reload on a web pane', () => {
      // A dev server owns its own reload; re-reading on every workspace write
      // would fight it.
      let s = appReducer(initialState, { type: 'preview/open', tab: {
        ...tab({ id: 'web' }),
        kind: 'web',
        descriptor: { absolutePath: 'C:/w/app', relativePath: 'app', name: 'app', framework: 'vite', pkgManager: 'npm', lockfile: null, hasNodeModules: true, scripts: {}, recommendedScript: 'dev', staticEntry: null, needsInstall: false, token: 't3' },
      } });
      const after = appReducer(s, { type: 'preview/changed', absolutePath: 'C:/w/app' });
      expect(after).toBe(s);
    });
  });
});

describe('sessionToChat', () => {
  const toolMessage = (name: string, content: string, createdAt = '2026-10-17T16:56:35.000Z') =>
    ({ role: 'tool', name, content, createdAt });

  it('restores the tool input from toolCalls so the step summary survives a reload', () => {
    // messages[] persist the tool name and output only. The live row showed
    // the path; without the input a restored row degraded to the raw tool id.
    const chat = sessionToChat({
      messages: [toolMessage('read_file', 'ok')],
      toolCalls: [{ tool: 'read_file', input: { path: 'src/agent/agent.ts' }, ok: true, output: 'ok' }],
    });
    const turn = chat.find((item) => item.kind === 'turn');
    if (turn?.kind !== 'turn') throw new Error('expected a turn');
    expect(turn.steps[0]).toMatchObject({ tool: 'read_file', input: { path: 'src/agent/agent.ts' } });
  });

  it('pairs each tool message with its own call, not the previous one', () => {
    const chat = sessionToChat({
      messages: [toolMessage('list_files', 'a'), toolMessage('read_file', 'b')],
      toolCalls: [
        { tool: 'list_files', input: { path: '.' }, ok: true, output: 'a' },
        { tool: 'read_file', input: { path: 'README.md' }, ok: true, output: 'b' },
      ],
    });
    const turn = chat.find((item) => item.kind === 'turn');
    if (turn?.kind !== 'turn') throw new Error('expected a turn');
    expect(turn.steps.map((step) => step.input)).toEqual([{ path: '.' }, { path: 'README.md' }]);
  });

  it('leaves input undefined when the record has no matching call', () => {
    // Older records (and forked ones) may lack toolCalls entirely; the row then
    // falls back to the tool name exactly as before.
    const chat = sessionToChat({ messages: [toolMessage('read_file', 'ok')] });
    const turn = chat.find((item) => item.kind === 'turn');
    if (turn?.kind !== 'turn') throw new Error('expected a turn');
    expect(turn.steps[0].input).toBeUndefined();
    expect(turn.steps[0].tool).toBe('read_file');
  });

  it('does not reuse a call for a tool name that does not match', () => {
    const chat = sessionToChat({
      messages: [toolMessage('list_files', 'a')],
      toolCalls: [{ tool: 'read_file', input: { path: 'x.ts' }, ok: true, output: 'a' }],
    });
    const turn = chat.find((item) => item.kind === 'turn');
    if (turn?.kind !== 'turn') throw new Error('expected a turn');
    expect(turn.steps[0].input).toBeUndefined();
  });
});

describe('sessionToChat: changed files', () => {
  it('restores the changed-file bar and checkpoint ids from toolCalls[].data', () => {
    // The live turn shows "1 个文件已更改" with an Undo button; the data to
    // rebuild both is in the persisted call record, not in messages[].
    const chat = sessionToChat({
      messages: [
        { role: 'user', content: '写文件', createdAt: '2026-10-17T16:56:35.000Z' },
        { role: 'tool', name: 'write_file', content: 'wrote', createdAt: '2026-10-17T16:56:35.100Z' },
      ],
      toolCalls: [{
        tool: 'write_file',
        input: { path: '.smoke/a.txt', content: 'hello' },
        ok: true,
        output: 'wrote',
        data: { path: '.smoke/a.txt', added: 5, removed: 0, checkpointId: 'cp_1' },
      }],
    });
    const turn = chat.find((item) => item.kind === 'turn');
    if (turn?.kind !== 'turn') throw new Error('expected a turn');
    expect(turn.files).toEqual([{ path: '.smoke/a.txt', added: 5, removed: 0, checkpointIds: ['cp_1'] }]);
    expect(turn.added).toBe(5);
    expect(turn.removed).toBe(0);
  });

  it('does not count a read-only call that merely reports a path', () => {
    const chat = sessionToChat({
      messages: [{ role: 'tool', name: 'read_file', content: 'ok', createdAt: '2026-10-17T16:56:35.000Z' }],
      toolCalls: [{ tool: 'read_file', input: { path: 'a.ts' }, ok: true, output: 'ok', data: { path: 'a.ts', bytesRead: 120 } }],
    });
    const turn = chat.find((item) => item.kind === 'turn');
    if (turn?.kind !== 'turn') throw new Error('expected a turn');
    expect(turn.files).toEqual([]);
  });

  it('merges a file written twice in one round', () => {
    const chat = sessionToChat({
      messages: [
        { role: 'tool', name: 'write_file', content: 'a', createdAt: '2026-10-17T16:56:35.000Z' },
        { role: 'tool', name: 'write_file', content: 'b', createdAt: '2026-10-17T16:56:36.000Z' },
      ],
      toolCalls: [
        { tool: 'write_file', input: { path: 'a.txt' }, ok: true, output: 'a', data: { path: 'a.txt', added: 2, removed: 0, checkpointId: 'cp_1' } },
        { tool: 'write_file', input: { path: 'a.txt' }, ok: true, output: 'b', data: { path: 'a.txt', added: 3, removed: 1, checkpointId: 'cp_2' } },
      ],
    });
    const turn = chat.find((item) => item.kind === 'turn');
    if (turn?.kind !== 'turn') throw new Error('expected a turn');
    expect(turn.files).toEqual([{ path: 'a.txt', added: 5, removed: 1, checkpointIds: ['cp_1', 'cp_2'] }]);
  });

  it('marks restored turns as having no recorded duration', () => {
    const chat = sessionToChat({
      messages: [{ role: 'tool', name: 'list_files', content: '.', createdAt: '2026-10-17T16:56:35.000Z' }],
    });
    const turn = chat.find((item) => item.kind === 'turn');
    if (turn?.kind !== 'turn') throw new Error('expected a turn');
    expect(turn.elapsedUnknown).toBe(true);
  });
});
