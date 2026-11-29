'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const { AgentEventAdapter } = require('../electron/agent-event-adapter.cjs');

const session = 'multiround-fixture';
const claude = (event) => ({ type: 'stream_event', session_id: session, event });
const tools = (events) => events.filter((event) => /^tool_/.test(event.type));
const protocols = {
  claude: {
    start: (id, index, name = 'Read') => claude({ type: 'content_block_start', index, content_block: { type: 'tool_use', id, name } }),
    delta: (id, index, text) => claude({ type: 'content_block_delta', index, delta: { type: 'input_json_delta', partial_json: text } }),
    end: (id, index) => claude({ type: 'content_block_stop', index }),
    result: (id, output) => ({ type: 'user', session_id: session, message: { content: [{ type: 'tool_result', tool_use_id: id, content: output }] } }),
    modelEnd: () => claude({ type: 'message_stop' }),
  },
  zcode: {
    start: (id, index, name = 'Read') => ({ type: 'tool_input_start', id, toolName: name }),
    delta: (id, index, text) => ({ type: 'tool_input_delta', id, delta: text }),
    end: (id) => ({ type: 'tool_call', toolCall: { id } }),
    result: (id, output) => ({ type: 'tool_result', tool: 'Read', toolCallId: id, ok: true, output }),
    modelEnd: () => ({ type: 'finish' }),
  },
};

function makeAdapter() {
  return new AgentEventAdapter({ sessionId: session, provider: 'fixture', model: 'offline-fixture' });
}

function assertClean(adapter) {
  assert.equal(adapter.turnOpen, false);
  assert.equal(adapter.thinkingOpen, false);
  assert.equal(adapter.thinkingStartedAt, 0);
  assert.equal(adapter.assistantText, '');
  assert.equal(adapter.blocks.size, 0, 'call metadata must be released at turn completion');
  assert.equal(adapter.streamToolInputs.size, 0, 'argument fragments must be released at turn completion');
  assert.equal(adapter.emittedToolIds.size, 0, 'call IDs must be reusable in the next turn');
  if (adapter.contentBlocks) assert.equal(adapter.contentBlocks.size, 0);
  if (adapter.completedToolIds) assert.equal(adapter.completedToolIds.size, 0);
}

for (const event of [
  { type: 'tool_progress', tool: 'Read', toolCallId: 'native-a', output: 'first chunk', detail: 'reading', data: { bytes: 8 } },
  { type: 'tool_progress', tool: 'Read', toolCallId: 'native-b', elapsedMs: 15, source: 'host-tool', sessionId: session },
  { type: 'tool_progress', tool: 'legacy', output: 'untagged progress' },
]) {
  test(`native progress preserves its complete payload (${event.toolCallId || 'legacy'})`, () => {
    const actual = makeAdapter().adapt(event);
    assert.equal(actual.length, 1);
    assert.strictEqual(actual[0], event);
  });
}

for (const id of ['0', '1', 'toolu_other']) {
  test(`Claude block indices cannot collide with call ID ${id}`, () => {
    const adapter = makeAdapter();
    const protocol = protocols.claude;
    const index = id === 'toolu_other' ? 1 : Number(id);
    adapter.adapt(protocol.start(id, index, 'Read'));
    adapter.adapt(protocol.delta(id, index, '{"path":'));
    adapter.adapt(protocol.delta(id, index, '"独立.ts"}'));
    const [final] = adapter.adapt(protocol.end(id, index));
    assert.equal(final.toolCallId, id);
    assert.deepEqual(final.input, { path: '独立.ts' });
    const [result] = adapter.adapt(protocol.result(id, 'contents'));
    assert.equal(result.tool, 'Read');
    assert.equal(result.output, 'contents');
  });
}

test('Claude interleaved tools keep call IDs independent of the other block index', () => {
  const adapter = makeAdapter();
  const protocol = protocols.claude;
  adapter.adapt(protocol.start('1', 0, 'Read'));
  adapter.adapt(protocol.start('0', 1, 'Write'));
  adapter.adapt(protocol.delta('1', 0, '{"path":"read.ts"}'));
  adapter.adapt(protocol.delta('0', 1, '{"path":"write.ts"}'));
  assert.deepEqual(adapter.adapt(protocol.end('0', 1))[0].input, { path: 'write.ts' });
  assert.deepEqual(adapter.adapt(protocol.end('1', 0))[0].input, { path: 'read.ts' });
  assert.equal(adapter.adapt(protocol.result('1', 'read'))[0].tool, 'Read');
  assert.equal(adapter.adapt(protocol.result('0', 'write'))[0].tool, 'Write');
});

test('Claude final assistant snapshot supplies authoritative arguments without a second start', () => {
  const adapter = makeAdapter();
  adapter.adapt(protocols.claude.start('snapshot', 0));
  adapter.adapt(protocols.claude.end('snapshot', 0));
  const events = adapter.adapt({ type: 'assistant', session_id: session, message: { content: [{ type: 'tool_use', id: 'snapshot', name: 'Read', input: { path: 'final.ts' } }] } });
  assert.deepEqual(tools(events).map((event) => [event.type, event.toolCallId, event.input]), [
    ['tool_update', 'snapshot', { path: 'final.ts' }],
  ]);
});

test('Claude message boundaries retire old block indices but retain pending tool names', () => {
  const adapter = makeAdapter();
  const protocol = protocols.claude;
  adapter.adapt(protocol.start('step-one', 0, 'Read'));
  adapter.adapt(protocol.delta('step-one', 0, '{"path":"first.ts"}'));
  adapter.adapt(protocol.modelEnd());
  adapter.adapt(claude({ type: 'message_start', message: { model: 'offline-fixture' } }));
  assert.deepEqual(adapter.adapt(protocol.delta('step-one', 0, 'stale')), []);
  adapter.adapt(protocol.start('step-two', 0, 'Write'));
  adapter.adapt(protocol.delta('step-two', 0, '{"path":"second.ts"}'));
  assert.deepEqual(adapter.adapt(protocol.end('step-two', 0))[0].input, { path: 'second.ts' });
  assert.equal(adapter.adapt(protocol.result('step-two', 'second'))[0].tool, 'Write');
  assert.equal(adapter.adapt(protocol.result('step-one', 'first'))[0].tool, 'Read');
});

for (const [name, protocol] of Object.entries(protocols)) {
  test(`${name}: duplicate start does not discard existing argument fragments`, () => {
    const adapter = makeAdapter();
    adapter.adapt(protocol.start('duplicate', 0));
    adapter.adapt(protocol.delta('duplicate', 0, '{"path":'));
    assert.deepEqual(tools(adapter.adapt(protocol.start('duplicate', 0))), []);
    adapter.adapt(protocol.delta('duplicate', 0, '"kept.ts"}'));
    const [final] = tools(adapter.adapt(protocol.end('duplicate', 0)));
    assert.deepEqual(final.input, { path: 'kept.ts' });
  });

  test(`${name}: result before input-stop releases fragments and ignores late input`, () => {
    const adapter = makeAdapter();
    adapter.adapt(protocol.start('early-result', 0));
    adapter.adapt(protocol.delta('early-result', 0, '{"path":'));
    const [result] = adapter.adapt(protocol.result('early-result', 'done first'));
    assert.equal(result.toolCallId, 'early-result');
    assert.equal(result.output, 'done first');
    assert.equal(adapter.blocks.size, 0, 'completed call metadata leaked');
    assert.equal(adapter.streamToolInputs.size, 0, 'completed argument buffer leaked');
    assert.deepEqual(tools(adapter.adapt(protocol.delta('early-result', 0, '"late.ts"}'))), []);
    assert.deepEqual(tools(adapter.adapt(protocol.end('early-result', 0))), []);
    assert.deepEqual(tools(adapter.adapt(protocol.start('early-result', 0))), []);
    if (name === 'claude') {
      assert.deepEqual(tools(adapter.adapt({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 'early-result', name: 'Read', input: { path: 'late.ts' } }] } })), []);
    }
  });

  test(`${name}: orphan fragments and duplicate stop never create a phantom tool`, () => {
    const adapter = makeAdapter();
    assert.deepEqual(adapter.adapt(protocol.delta('missing', 99, '{}')), []);
    if (name === 'claude') assert.deepEqual(adapter.adapt(protocol.end('missing', 99)), []);
    adapter.adapt(protocol.start('known', 0));
    adapter.adapt(protocol.delta('known', 0, '{}'));
    adapter.adapt(protocol.end('known', 0));
    adapter.adapt(protocol.result('known', 'done'));
    assert.deepEqual(tools(adapter.adapt(protocol.end('known', 0))), []);
  });

  test(`${name}: concurrent same-name tools survive reverse result order across 30 turns`, () => {
    const adapter = makeAdapter();
    for (let turn = 0; turn < 30; turn++) {
      const calls = Array.from({ length: 6 }, (_, index) => ({ id: `reused-${index}`, index, input: { path: `轮次${turn}/文件${index}.ts`, nested: { quote: '"\\\n', emoji: '🧪' }, turn } }));
      const starts = calls.flatMap((call) => adapter.adapt(protocol.start(call.id, call.index)));
      assert.equal(starts.filter((event) => event.type === 'turn_start').length, 1);
      assert.equal(starts.filter((event) => event.type === 'tool_start').length, calls.length);
      const fragments = calls.map((call) => JSON.stringify(call.input).split(''));
      const limit = Math.max(...fragments.map((parts) => parts.length));
      for (let offset = 0; offset < limit; offset++) {
        for (const call of calls.toReversed()) {
          if (offset >= fragments[call.index].length) continue;
          const [update] = tools(adapter.adapt(protocol.delta(call.id, call.index, fragments[call.index][offset])));
          assert.equal(update.toolCallId, call.id);
          assert.equal(update.partial, true);
        }
      }
      for (const call of calls.toReversed()) {
        const [final] = tools(adapter.adapt(protocol.end(call.id, call.index)));
        assert.equal(final.toolCallId, call.id);
        assert.deepEqual(final.input, call.input);
        assert.equal(final.partial, undefined);
      }
      assert.equal(adapter.adapt(protocol.modelEnd()).at(-1).type, 'model_end');
      for (const call of calls.toReversed()) {
        const [result] = adapter.adapt(protocol.result(call.id, `result:${turn}:${call.index}`));
        assert.equal(result.toolCallId, call.id);
        assert.equal(result.tool, 'Read');
        assert.equal(result.output, `result:${turn}:${call.index}`);
      }
      const done = adapter.adapt({ type: 'result', subtype: 'success', result: `round:${turn}` });
      assert.equal(done.at(-1).type, 'turn_done');
      assertClean(adapter);
    }
  });

  for (const subtype of ['success', 'error_during_execution', 'cancelled']) {
    test(`${name}: ${subtype} clears an unfinished turn and allows ID reuse`, () => {
      const adapter = makeAdapter();
      adapter.adapt(protocol.start('reused-after-terminal', 0, 'Read'));
      adapter.adapt(protocol.delta('reused-after-terminal', 0, '{"old":'));
      adapter.adapt({ type: 'text_delta', text: 'old answer' });
      adapter.adapt({ type: 'result', subtype });
      assertClean(adapter);
      const events = adapter.adapt(protocol.start('reused-after-terminal', 0, 'Write'));
      assert.deepEqual(events.map((event) => event.type), ['turn_start', 'tool_start']);
      adapter.adapt(protocol.delta('reused-after-terminal', 0, '{"fresh":true}'));
      assert.deepEqual(tools(adapter.adapt(protocol.end('reused-after-terminal', 0)))[0].input, { fresh: true });
    });
  }
}

test('native explicit turn_start clears abandoned low-level input before reusing a call ID', () => {
  const adapter = makeAdapter();
  adapter.adapt(protocols.zcode.start('restart', 0));
  adapter.adapt(protocols.zcode.delta('restart', 0, '{"stale":'));
  const boundary = { type: 'turn_start', sessionId: session };
  assert.strictEqual(adapter.adapt(boundary)[0], boundary);
  const [start] = tools(adapter.adapt(protocols.zcode.start('restart', 0)));
  assert.equal(start?.type, 'tool_start');
  adapter.adapt(protocols.zcode.delta('restart', 0, '{"new":1}'));
  assert.deepEqual(tools(adapter.adapt(protocols.zcode.end('restart', 0)))[0].input, { new: 1 });
});

for (const type of ['claude-init', 'native-ready']) {
  test(`${type} resets abandoned call state when a session reconnects`, () => {
    const adapter = makeAdapter();
    adapter.adapt(protocols.claude.start('reconnect', 0));
    adapter.adapt({ type: 'reasoning_start' });
    adapter.adapt(type === 'claude-init'
      ? { type: 'system', subtype: 'init', session_id: 'new-session', model: 'new-model' }
      : { type: 'bridge_ready', sessionId: 'new-session', model: 'new-model' });
    assertClean(adapter);
    const events = adapter.adapt({ type: 'tool_input_start', id: 'reconnect', toolName: 'Write' });
    assert.deepEqual(events.map((event) => event.type), ['turn_start', 'tool_start']);
    assert.ok(events.every((event) => event.sessionId === 'new-session'));
  });
}

for (const status of ['ok', 'error', 'cancelled']) {
  for (const type of ['result', 'turn_done']) {
    test(`${type}: ${status} closes active thinking before completing and clears state`, () => {
      const adapter = makeAdapter();
      adapter.adapt({ type: 'reasoning_start' });
      const raw = type === 'result'
        ? { type, subtype: status === 'ok' ? 'success' : status }
        : { type, status, detail: 'native-terminal-payload' };
      const events = adapter.adapt(raw);
      assert.deepEqual(events.map((event) => event.type), ['thinking_end', 'turn_done']);
      assert.equal(events.at(-1).status, status);
      if (type === 'turn_done') assert.strictEqual(events.at(-1), raw);
      assertClean(adapter);
    });
  }
}

test('ZCode complete arguments override the partial buffer and finalize once', () => {
  const adapter = makeAdapter();
  adapter.adapt(protocols.zcode.start('override', 0));
  adapter.adapt(protocols.zcode.delta('override', 0, '{"stale":'));
  const events = adapter.adapt({ type: 'tool_call', toolCall: { id: 'override', name: 'Read', arguments: '{"path":"authoritative.ts"}' } });
  assert.deepEqual(tools(events).map((event) => [event.type, event.input]), [['tool_update', { path: 'authoritative.ts' }]]);
});

test('ZCode duplicate final call cannot erase finalized input before its result', () => {
  const adapter = makeAdapter();
  adapter.adapt(protocols.zcode.start('final-replay', 0));
  adapter.adapt(protocols.zcode.delta('final-replay', 0, '{"path":"retained.ts"}'));
  adapter.adapt(protocols.zcode.end('final-replay', 0));
  const events = tools(adapter.adapt(protocols.zcode.end('final-replay', 0)));
  assert.ok(events.every((event) => event.type === 'tool_update'));
  assert.ok(events.every((event) => event.tool === 'Read'));
  assert.ok(events.every((event) => event.input.path === 'retained.ts'), 'duplicate final call erased the completed arguments');
  assert.deepEqual(adapter.blocks.get('final-replay').input, { path: 'retained.ts' });
});

test('Claude authoritative snapshot cannot be overwritten by late partial input or stop', () => {
  const adapter = makeAdapter();
  const protocol = protocols.claude;
  adapter.adapt(protocol.start('summary-first', 0));
  adapter.adapt(protocol.delta('summary-first', 0, '{"path":'));
  const snapshot = adapter.adapt({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 'summary-first', name: 'Read', input: { path: 'authoritative.ts' } }] } });
  assert.deepEqual(tools(snapshot)[0]?.input, { path: 'authoritative.ts' });
  assert.deepEqual(tools(adapter.adapt(protocol.delta('summary-first', 0, '"stale.ts"}'))), []);
  assert.deepEqual(tools(adapter.adapt(protocol.end('summary-first', 0))), []);
  assert.deepEqual(adapter.blocks.get('summary-first').input, { path: 'authoritative.ts' });
});

test('two external adapters keep identical call IDs and block indices isolated by session', () => {
  const left = new AgentEventAdapter({ sessionId: 'left-session' });
  const right = new AgentEventAdapter({ sessionId: 'right-session' });
  const event = (type, extra) => ({ type, ...extra });
  const start = { type: 'tool_use', id: 'shared-id', name: 'Read' };
  left.adapt(event('content_block_start', { index: 0, content_block: start }));
  right.adapt(event('content_block_start', { index: 0, content_block: start }));
  left.adapt(event('content_block_delta', { index: 0, delta: { type: 'input_json_delta', partial_json: '{"path":"left.ts"}' } }));
  right.adapt(event('content_block_delta', { index: 0, delta: { type: 'input_json_delta', partial_json: '{"path":"right.ts"}' } }));
  const [leftFinal] = left.adapt(event('content_block_stop', { index: 0 }));
  const [rightFinal] = right.adapt(event('content_block_stop', { index: 0 }));
  assert.equal(leftFinal.sessionId, 'left-session');
  assert.equal(rightFinal.sessionId, 'right-session');
  assert.deepEqual(leftFinal.input, { path: 'left.ts' });
  assert.deepEqual(rightFinal.input, { path: 'right.ts' });
  left.adapt({ type: 'result', subtype: 'cancelled' });
  assertClean(left);
  const [rightResult] = right.adapt({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'shared-id', content: 'right result' }] } });
  assert.equal(rightResult.sessionId, 'right-session');
  assert.equal(rightResult.tool, 'Read');
  assert.equal(rightResult.output, 'right result');
});

test('unknown and malformed envelopes do not mutate an active call', () => {
  const adapter = makeAdapter();
  adapter.adapt(protocols.zcode.start('kept', 0));
  adapter.adapt(protocols.zcode.delta('kept', 0, '{"path":'));
  for (const raw of [null, undefined, [], 'text', {}, { type: 7 }]) assert.deepEqual(adapter.adapt(raw), []);
  adapter.adapt(protocols.zcode.delta('kept', 0, '"kept.ts"}'));
  assert.deepEqual(tools(adapter.adapt(protocols.zcode.end('kept', 0)))[0].input, { path: 'kept.ts' });
});
