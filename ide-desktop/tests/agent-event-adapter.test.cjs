const assert = require('node:assert/strict');
const { test } = require('node:test');
const { AgentEventAdapter } = require('../electron/agent-event-adapter.cjs');
const { AgentBridge } = require('../electron/agent-bridge.cjs');
const { EventEmitter } = require('node:events');

function stream(sessionId, event) {
  return { type: 'stream_event', session_id: sessionId, event };
}

function fakeChild() {
  const child = new EventEmitter();
  child.stdin = { writable: true, write() {} };
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  child.kill = () => {};
  return child;
}

test('native YOYcode assistant events still pass through the adapter unchanged', () => {
  const adapter = new AgentEventAdapter();
  assert.deepEqual(adapter.adapt({ type: 'assistant', content: 'native answer' }), [{
    type: 'assistant_message',
    text: 'native answer',
  }]);
});

test('Claude init and text stream become native lifecycle events', () => {
  const adapter = new AgentEventAdapter();
  const init = adapter.adapt({
    type: 'system',
    subtype: 'init',
    session_id: 'claude-session',
    model: 'claude-sonnet-test',
    cwd: 'C:/workspace',
  });
  assert.deepEqual(init, [{
    type: 'bridge_ready',
    sessionId: 'claude-session',
    provider: 'anthropic',
    model: 'claude-sonnet-test',
    workspaceRoot: 'C:/workspace',
    source: 'claude-cli',
  }]);

  assert.deepEqual(adapter.adapt(stream('claude-session', {
    type: 'message_start',
    message: { model: 'claude-sonnet-test' },
  })).map((event) => event.type), ['turn_start', 'model_start']);
  assert.deepEqual(adapter.adapt(stream('claude-session', {
    type: 'content_block_delta',
    index: 0,
    delta: { type: 'text_delta', text: '你好' },
  })), [{
    type: 'assistant_delta',
    text: '你好',
    sessionId: 'claude-session',
    source: 'claude-cli',
  }]);
  assert.deepEqual(adapter.adapt({
    type: 'result',
    session_id: 'claude-session',
    result: '你好',
    subtype: 'success',
    usage: { input_tokens: 120, output_tokens: 8, cache_read_input_tokens: 80 },
  }).map((event) => event.type), ['assistant_message', 'context_stats', 'turn_done']);
});

test('OpenAI-compatible cached prompt usage is normalized for the desktop cache panel', () => {
  const adapter = new AgentEventAdapter({ sessionId: 's', provider: 'openai', model: 'deepseek-v4.1-flash' });
  const events = adapter.adapt({
    type: 'result',
    session_id: 's',
    result: 'ok',
    subtype: 'success',
    usage: {
      prompt_tokens: 100000,
      completion_tokens: 80,
      prompt_cache_hit_tokens: 90000,
    },
  });
  const stats = events.find((event) => event.type === 'context_stats');
  assert.equal(stats.inputTokens, 10000);
  assert.equal(stats.cacheReadTokens, 90000);
  assert.equal(stats.providerCacheReported, true);
});

test('Claude creates a tool card immediately and updates streamed input by call id', () => {
  const adapter = new AgentEventAdapter({ sessionId: 's', provider: 'anthropic', model: 'm' });
  adapter.adapt({ type: 'system', subtype: 'init', session_id: 's', model: 'm' });
  adapter.adapt(stream('s', { type: 'message_start', message: { model: 'm' } }));
  assert.deepEqual(adapter.adapt(stream('s', {
    type: 'content_block_start',
    index: 1,
    content_block: { type: 'thinking' },
  })).map((event) => event.type), ['thinking_start']);
  assert.deepEqual(adapter.adapt(stream('s', {
    type: 'content_block_delta',
    index: 1,
    delta: { type: 'thinking_delta', thinking: '先检查文件' },
  })).map((event) => event.type), ['thinking_delta']);
  assert.deepEqual(adapter.adapt(stream('s', { type: 'content_block_stop', index: 1 })).map((event) => event.type), ['thinking_end']);

  const started = adapter.adapt(stream('s', {
    type: 'content_block_start',
    index: 2,
    content_block: { type: 'tool_use', id: 'toolu_1', name: 'Read' },
  }));
  assert.deepEqual(started, [{
    type: 'tool_start',
    tool: 'Read',
    toolCallId: 'toolu_1',
    input: {},
    sessionId: 's',
    source: 'claude-cli',
  }]);
  const partial = adapter.adapt(stream('s', {
    type: 'content_block_delta',
    index: 2,
    delta: { type: 'input_json_delta', partial_json: '{"file_path":"a.ts"}' },
  }));
  assert.deepEqual(partial, [{
    type: 'tool_update',
    tool: 'Read',
    toolCallId: 'toolu_1',
    input: { file_path: 'a.ts' },
    partial: true,
    sessionId: 's',
    source: 'claude-cli',
  }]);
  const finished = adapter.adapt(stream('s', { type: 'content_block_stop', index: 2 }));
  assert.deepEqual(finished, [{
    type: 'tool_update',
    tool: 'Read',
    toolCallId: 'toolu_1',
    input: { file_path: 'a.ts' },
    sessionId: 's',
    source: 'claude-cli',
  }]);

  const result = adapter.adapt({
    type: 'user',
    session_id: 's',
    message: { content: [{ type: 'tool_result', tool_use_id: 'toolu_1', content: 'file contents' }] },
  });
  assert.deepEqual(result, [{
    type: 'tool_result',
    tool: 'Read',
    toolCallId: 'toolu_1',
    ok: true,
    output: 'file contents',
    data: { toolCallId: 'toolu_1', source: 'claude-cli' },
    sessionId: 's',
  }]);
});

test('Claude tool progress is forwarded without ending the turn', () => {
  const adapter = new AgentEventAdapter({ sessionId: 's' });
  assert.deepEqual(adapter.adapt({
    type: 'tool_progress',
    session_id: 's',
    tool_use_id: 'toolu_1',
    tool_name: 'Bash',
    elapsed_time_seconds: 1.5,
    status: 'running',
  }), [{
    type: 'tool_progress',
    toolCallId: 'toolu_1',
    tool: 'Bash',
    elapsedMs: 1500,
    detail: 'running',
    source: 'claude-cli',
    sessionId: 's',
  }]);
});

test('ZCode stream-json low-level reasoning and tool events are projected', () => {
  const adapter = new AgentEventAdapter({ sessionId: 'z', provider: 'openai', model: 'gpt-test' });
  assert.deepEqual(adapter.adapt({ type: 'reasoning_start' }).map((event) => event.type), ['turn_start', 'thinking_start']);
  assert.deepEqual(adapter.adapt({ type: 'reasoning_delta', delta: '检查' }).map((event) => event.type), ['thinking_delta']);
  assert.deepEqual(adapter.adapt({ type: 'reasoning_end' }).map((event) => event.type), ['thinking_end']);
  assert.deepEqual(adapter.adapt({ type: 'tool_input_start', id: 'call_1', toolName: 'read_file' }).map((event) => event.type), ['tool_start']);
  assert.deepEqual(adapter.adapt({ type: 'tool_input_delta', id: 'call_1', delta: '{"path":"a.ts"}' }), [{
    type: 'tool_update',
    tool: 'read_file',
    toolCallId: 'call_1',
    input: { path: 'a.ts' },
    partial: true,
    sessionId: 'z',
    source: 'zcode-stream-json',
  }]);
  assert.deepEqual(adapter.adapt({ type: 'tool_call', toolCall: { id: 'call_1', name: 'read_file' } }), [{
    type: 'tool_update',
    tool: 'read_file',
    toolCallId: 'call_1',
    input: { path: 'a.ts' },
    sessionId: 'z',
    source: 'zcode-stream-json',
  }]);
  assert.deepEqual(adapter.adapt({ type: 'finish' }).map((event) => event.type), ['model_end']);
});

test('same-name tool calls keep their own final results', () => {
  const adapter = new AgentEventAdapter({ sessionId: 's', provider: 'anthropic', model: 'm' });
  for (const [index, id] of [[1, 'toolu_a'], [2, 'toolu_b']]) {
    adapter.adapt(stream('s', { type: 'content_block_start', index, content_block: { type: 'tool_use', id, name: 'Read' } }));
  }
  const second = adapter.adapt({
    type: 'user',
    session_id: 's',
    message: { content: [{ type: 'tool_result', tool_use_id: 'toolu_b', content: 'second' }] },
  });
  const first = adapter.adapt({
    type: 'user',
    session_id: 's',
    message: { content: [{ type: 'tool_result', tool_use_id: 'toolu_a', content: 'first' }] },
  });
  assert.equal(second[0].toolCallId, 'toolu_b');
  assert.equal(second[0].output, 'second');
  assert.equal(first[0].toolCallId, 'toolu_a');
  assert.equal(first[0].output, 'first');
});

test('AgentBridge adapts nested stream-json output while preserving native events', () => {
  const bridge = new AgentBridge({
    cliRoot: 'C:/cli',
    workspaceRoot: 'C:/workspace',
    sessionDir: 'C:/sessions',
    provider: 'mock',
    model: 'mock',
  });
  const child = fakeChild();
  const events = [];
  bridge.on('event', (event) => events.push(event));
  bridge.attach(child);
  child.stdout.emit('data', `${JSON.stringify({ type: 'system', subtype: 'init', session_id: 's', model: 'm' })}\n`);
  child.stdout.emit('data', `${JSON.stringify(stream('s', { type: 'message_start', message: { model: 'm' } }))}\n`);
  child.stdout.emit('data', `${JSON.stringify(stream('s', { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'ok' } }))}\n`);
  child.stdout.emit('data', `${JSON.stringify({ type: 'result', session_id: 's', result: 'ok', subtype: 'success' })}\n`);
  assert.ok(events.some((event) => event.type === 'bridge_ready'));
  assert.ok(events.some((event) => event.type === 'assistant_delta' && event.text === 'ok'));
  assert.ok(events.some((event) => event.type === 'assistant_message' && event.text === 'ok'));
  assert.ok(events.some((event) => event.type === 'turn_done' && event.status === 'ok'));
});
