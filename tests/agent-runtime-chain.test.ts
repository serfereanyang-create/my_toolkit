import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { runAgentTurn, type AgentRuntime } from '../src/agent/agent.js';
import type { AgentAction, Provider, ProviderResponse } from '../src/providers/types.js';
import { SessionStore } from '../src/session/store.js';
import { listFilesTool, readFileTool, writeFileTool } from '../src/tools/files.js';
import { runCommandTool } from '../src/tools/shell.js';
import { ToolRegistry } from '../src/tools/registry.js';
import type { ToolDefinition } from '../src/tools/types.js';
import { TerminalUI } from '../src/ui/terminal.js';

function call(tool: string, input: Record<string, unknown>): ProviderResponse {
  return { actions: [{ type: 'tool', tool, input }] };
}

async function runtime(root: string, provider: Provider, tools: ToolDefinition[]): Promise<AgentRuntime> {
  const sessionDir = join(root, 'sessions');
  const sessions = new SessionStore(sessionDir);
  const session = await sessions.create({ provider: 'openai', model: 'test-model', workspaceRoot: root });
  return {
    config: { workspaceRoot: root, sessionDir, provider: 'openai', model: 'test-model', approval: 'auto',
      dispatch: false, quiet: true, noBanner: true, usageLog: join(root, 'usage.jsonl') },
    provider, sessions, session, tools: ToolRegistry.fromTools(tools),
    ui: new TerminalUI({ quiet: true }), toolScope: 'full', locale: 'en',
  };
}

test('four failed file candidates can recover by listing, reading, writing and verifying with a real command', async () => {
  const root = await mkdtemp(join(tmpdir(), 'yoy-chain-candidates-'));
  await writeFile(join(root, 'source.txt'), '真实工具链验证\n', 'utf8');
  let modelCalls = 0;
  const provider: Provider = { name: 'openai', model: 'test-model', async complete(request) {
    modelCalls += 1;
    if (modelCalls <= 4) return call('read_file', { path: `missing-${modelCalls}.txt` });
    if (modelCalls === 5) return call('list_files', { path: '.' });
    if (modelCalls === 6) {
      assert.match(request.messages.filter(m => m.role === 'tool').at(-1)?.content ?? '', /source\.txt/);
      return call('read_file', { path: 'source.txt' });
    }
    if (modelCalls === 7) {
      const content = request.messages.filter(m => m.role === 'tool').at(-1)?.content ?? '';
      assert.match(content, /真实工具链验证/);
      return call('write_file', { path: 'result.txt', content });
    }
    if (modelCalls === 8) return call('run_command', {
      command: 'node -e "const fs=require(\'fs\');if(fs.readFileSync(\'result.txt\',\'utf8\')!==fs.readFileSync(\'source.txt\',\'utf8\'))process.exit(2);console.log(\'CHAIN_VERIFIED\')"',
    });
    assert.equal(modelCalls, 9);
    assert.match(request.messages.filter(m => m.role === 'tool').at(-1)?.content ?? '', /CHAIN_VERIFIED/);
    return { actions: [{ type: 'message', content: 'Verified result.txt using the actual filesystem and Node process.' }] };
  } };
  try {
    const created = await runtime(root, provider, [readFileTool, listFilesTool, writeFileTool, runCommandTool]);
    const result = await runAgentTurn(created, 'Find the existing source, copy its contents to result.txt and verify it.');
    assert.equal(result.ok, true, result.reason);
    assert.equal(modelCalls, 9);
    assert.deepEqual(created.session.toolCalls.map(c => c.ok), [false, false, false, false, true, true, true, true]);
    assert.equal(await readFile(join(root, 'result.txt'), 'utf8'), '真实工具链验证\n');
    const restored = await created.sessions.load(created.session.id);
    assert.deepEqual(restored.toolCalls, JSON.parse(JSON.stringify(created.session.toolCalls)));
    assert.equal(restored.finalAnswers.at(-1), result.finalAnswer);
    let resumedCalls = 0;
    const reopened = await runtime(root, { name: 'openai', model: 'test-model', async complete(request) {
      resumedCalls += 1;
      assert.ok(request.messages.some(m => m.role === 'tool' && m.content.includes('CHAIN_VERIFIED')),
        'the reopened runtime must receive the previous task evidence');
      return resumedCalls === 1 ? call('read_file', { path: 'result.txt' })
        : { actions: [{ type: 'message', content: 'The persisted result remains readable.' }] };
    } }, [readFileTool]);
    reopened.session = restored;
    const next = await runAgentTurn(reopened, 'Confirm the previous result is still available.');
    assert.equal(next.ok, true, next.reason);
    assert.equal(resumedCalls, 2);
    assert.equal(reopened.session.toolCalls.at(-1)?.ok, true);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('eight total failures do not terminate a task that keeps trying distinct routes and making progress', async () => {
  const root = await mkdtemp(join(tmpdir(), 'yoy-chain-total-'));
  await writeFile(join(root, 'source.txt'), 'persistent source', 'utf8');
  let modelCalls = 0;
  const provider: Provider = { name: 'openai', model: 'test-model', async complete() {
    modelCalls += 1;
    if (modelCalls <= 20) return call('read_file', { path: modelCalls % 2 ? `missing-${modelCalls}.txt` : 'source.txt' });
    assert.equal(modelCalls, 21);
    return { actions: [{ type: 'message', content: 'Finished after examining ten distinct failed candidates.' }] };
  } };
  try {
    const created = await runtime(root, provider, [readFileTool]);
    const result = await runAgentTurn(created, 'Examine the candidates and report the available source.');
    assert.equal(result.ok, true, result.reason);
    assert.equal(created.session.toolCalls.length, 20);
    assert.equal(created.session.toolCalls.filter(c => !c.ok).length, 10);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('missing files in other sessions cannot disable the same read implementation in a healthy session', async () => {
  const root = await mkdtemp(join(tmpdir(), 'yoy-chain-session-'));
  const read = { ...readFileTool, name: 'chain_session_read' };
  await writeFile(join(root, 'healthy.txt'), 'healthy target', 'utf8');
  try {
    for (let index = 0; index < 4; index += 1) {
      let calls = 0;
      const created = await runtime(root, { name: 'openai', model: 'test-model', async complete() {
        calls += 1;
        return calls === 1 ? call(read.name, { path: index < 3 ? `missing-${index}.txt` : 'healthy.txt' })
          : { actions: [{ type: 'message', content: 'Candidate inspected.' }] };
      } }, [read]);
      await runAgentTurn(created, 'Inspect this one file candidate.');
      assert.equal(created.session.toolCalls[0]?.ok, index === 3, created.session.toolCalls[0]?.output);
    }
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('tool health streaks do not leak between runtime sessions', async () => {
  const root = await mkdtemp(join(tmpdir(), 'yoy-chain-health-isolation-'));
  const toolName = 'chain_health_isolated_read';
  const tool: ToolDefinition<Record<string, unknown>> = {
    name: toolName,
    description: 'health isolation fixture',
    inputHint: '{}',
    risk: 'read',
    validate: (input) => (input ?? {}) as Record<string, unknown>,
    async execute() { return { ok: false, output: 'temporary fixture failure' }; },
  };
  try {
    let firstCalls = 0;
    const first = await runtime(root, {
      name: 'openai', model: 'test-model', async complete() {
        firstCalls += 1;
        return firstCalls <= 3
          ? call(toolName, { candidate: firstCalls })
          : { actions: [{ type: 'message', content: 'first session stopped' }] };
      },
    }, [tool]);
    await runAgentTurn(first, 'exercise the first session failure streak');

    let secondCalls = 0;
    const second = await runtime(root, {
      name: 'openai', model: 'test-model', async complete() {
        secondCalls += 1;
        return secondCalls === 1
          ? call(toolName, { candidate: 'new-session' })
          : { actions: [{ type: 'message', content: 'second session continued' }] };
      },
    }, [tool]);
    await runAgentTurn(second, 'try the same tool in a new session');
    assert.equal(second.session.toolCalls[0]?.output.includes('熔断'), false);
    assert.equal(second.session.toolCalls[0]?.output.includes('cooldown'), false);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('alternating a suppressed failed call with an unchanged read stops without unbounded retries', async () => {
  const root = await mkdtemp(join(tmpdir(), 'yoy-chain-stuck-'));
  await writeFile(join(root, 'stable.txt'), 'unchanged', 'utf8');
  let calls = 0;
  const provider: Provider = { name: 'openai', model: 'test-model', async complete() {
    calls += 1;
    assert.ok(calls <= 8, 'the recovery loop must stop without a configured maxSteps');
    return call('read_file', { path: calls % 2 ? 'always-missing.txt' : 'stable.txt' });
  } };
  try {
    const created = await runtime(root, provider, [readFileTool]);
    const result = await runAgentTurn(created, 'Find a source without repeating useless attempts.');
    assert.equal(result.ok, false);
    assert.ok(calls <= 6);
    assert.match(result.reason ?? '', /repeat|progress|stagn|重复|停滞/i);
    assert.equal(created.session.toolCalls.filter(c => c.input && (c.input as { path: string }).path === 'always-missing.txt' && !/Repeated failed/.test(c.output)).length, 1);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('a flapping transient read cannot erase the evidence used to detect stalled recovery', async () => {
  const root = await mkdtemp(join(tmpdir(), 'yoy-chain-flapping-'));
  let calls = 0;
  let executions = 0;
  const read: ToolDefinition = {
    name: 'chain_flapping_read', description: 'Flapping read fixture', inputHint: '{}', risk: 'read', validate: () => ({}),
    async execute() {
      executions += 1;
      return executions % 2 ? { ok: false, output: 'HTTP 503 Service Unavailable' }
        : { ok: true, output: 'The same previously observed bytes.' };
    },
  };
  const provider: Provider = { name: 'openai', model: 'test-model', async complete() {
    calls += 1;
    if (calls > 8) throw Object.assign(new Error('TEST_WATCHDOG: recovery failed to detect stagnation'), { retryable: false });
    return call(read.name, {});
  } };
  try {
    const created = await runtime(root, provider, [read]);
    const result = await runAgentTurn(created, 'Inspect the fixture without looping over the same observations.');
    assert.equal(result.ok, false);
    assert.ok(calls <= 6, `stalled recovery made ${calls} model calls`);
    assert.match(result.reason ?? '', /progress|stagn|停滞/i);
  } finally { await rm(root, { recursive: true, force: true }); }
});

for (const name of ['fetch_url', 'web_search']) {
test(`unchanged successful ${name} results stop after three observations without progress`, async () => {
  const root = await mkdtemp(join(tmpdir(), 'yoy-chain-web-stall-'));
  let calls = 0;
  const tool: ToolDefinition = {
    name, description: 'Read-only web observation fixture', inputHint: '{}', risk: 'network', validate: input => input,
    async execute() { return { ok: true, output: 'Unchanged public source content.' }; },
  };
  const provider: Provider = { name: 'openai', model: 'test-model', async complete() {
    calls += 1;
    if (calls > 8) throw Object.assign(new Error('TEST_WATCHDOG: unchanged web observation loop'), { retryable: false });
    return call(name, { url: 'https://example.com', query: 'public source' });
  } };
  try {
    const created = await runtime(root, provider, [tool]);
    created.config.network = { enabled: true, allowlist: ['example.com'] };
    const result = await runAgentTurn(created, 'Observe the source without repeatedly fetching the same content.');
    assert.equal(result.ok, false);
    assert.equal(calls, 4);
    assert.ok(created.session.toolCalls.every(c => c.ok));
    assert.match(result.reason ?? '', /progress|stagn|停滞/i);
  } finally { await rm(root, { recursive: true, force: true }); }
});
}

test('tool aliases share the same transient retry allowance, including a parallel batch', async () => {
  const root = await mkdtemp(join(tmpdir(), 'yoy-chain-alias-read-'));
  let calls = 0;
  let executions = 0;
  const tool: ToolDefinition = {
    name: 'chain_alias_read', aliases: ['chain_alias_read_compat'], description: 'Read alias fixture',
    inputHint: '{}', risk: 'read', parallelSafe: true, validate: () => ({}),
    async execute() { executions += 1; return { ok: false, output: 'HTTP 503 Service Unavailable' }; },
  };
  const provider: Provider = { name: 'openai', model: 'test-model', async complete() {
    calls += 1;
    return calls <= 2 ? { actions: [
      { type: 'tool', tool: tool.name, input: {}, callId: `canonical-${calls}` },
      { type: 'tool', tool: tool.aliases![0]!, input: {}, callId: `alias-${calls}` },
    ] } : { actions: [{ type: 'message', content: 'The source remains unavailable.' }] };
  } };
  try {
    const created = await runtime(root, provider, [tool]);
    await runAgentTurn(created, 'Inspect the fixture with its compatibility name.');
    assert.equal(executions, 2, 'canonical and alias calls must share the initial call and one retry');
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('a write alias cannot replay an ambiguously timed out state-changing call', async () => {
  const root = await mkdtemp(join(tmpdir(), 'yoy-chain-alias-write-'));
  let calls = 0;
  let executions = 0;
  const tool: ToolDefinition = {
    name: 'chain_alias_write', aliases: ['chain_alias_write_compat'], description: 'Write alias fixture',
    inputHint: '{}', risk: 'write', autoApprove: true, validate: () => ({}),
    async execute() { executions += 1; return { ok: false, output: 'operation timed out after dispatch' }; },
  };
  const provider: Provider = { name: 'openai', model: 'test-model', async complete() {
    calls += 1;
    return calls <= 2 ? call(calls === 1 ? tool.name : tool.aliases![0]!, {})
      : { actions: [{ type: 'message', content: 'Inspect the side effect before continuing.' }] };
  } };
  try {
    const created = await runtime(root, provider, [tool]);
    await runAgentTurn(created, 'Perform the fixture operation once.');
    assert.equal(executions, 1);
  } finally { await rm(root, { recursive: true, force: true }); }
});

for (const risk of ['read', 'write'] as const) {
test(`validation-equivalent ${risk} calls share retry history without revalidating an action`, async () => {
  const root = await mkdtemp(join(tmpdir(), 'yoy-chain-normalized-'));
  let executions = 0;
  const validations = new Map<string, number>();
  let calls = 0;
  const tool: ToolDefinition = {
    name: `chain_normalized_${risk}`, aliases: [`chain_normalized_${risk}_compat`],
    description: 'Normalizes arguments before executing', inputHint: '{ target: string }',
    risk, parallelSafe: risk === 'read', autoApprove: true,
    inputSchema: { type: 'object', properties: { target: { type: 'string' } }, required: ['target'] },
    coerceInput(input) {
      const value = input as { target?: string; legacyTarget?: string };
      return { input: { ...value, target: value.target ?? value.legacyTarget } };
    },
    validate(input) {
      const value = input as { target: string; ignoredByValidation: string };
      validations.set(value.ignoredByValidation, (validations.get(value.ignoredByValidation) ?? 0) + 1);
      return { target: value.target.trim() };
    },
    async execute(input) {
      executions += 1;
      assert.deepEqual(input, { target: 'same-source' });
      return { ok: false, output: risk === 'read' ? 'HTTP 503 Service Unavailable' : 'operation timed out after dispatch' };
    },
  };
  try {
    const created = await runtime(root, { name: 'openai', model: 'test-model', async complete() {
      calls += 1;
      if (calls > 2) return { actions: [{ type: 'message', content: 'The unavailable route was retained.' }] };
      return { actions: [0, 1].map(index => ({ type: 'tool', tool: index ? tool.aliases![0]! : tool.name,
        input: index ? { legacyTarget: 'same-source', ignoredByValidation: `${calls}-${index}` }
          : { target: ' same-source ', ignoredByValidation: `${calls}-${index}` },
        callId: `normalized-${calls}-${index}` })) };
    } }, [tool]);
    const result = await runAgentTurn(created, 'Inspect the controlled normalized target.');
    assert.equal(executions, risk === 'read' ? 2 : 1,
      'discarded fields, aliases, defaults and coercion cannot create a fresh retry allowance');
    assert.ok(validations.size >= created.session.toolCalls.length);
    assert.ok([...validations.values()].every(count => count === 1), 'an action must be prepared exactly once');
    assert.ok(created.session.toolCalls.some(record => (record.input as { ignoredByValidation?: string }).ignoredByValidation),
      'audit records must retain original arguments');
    assert.equal(result.ok, false, 'three failures of one normalized route must stop the loop');
  } finally { await rm(root, { recursive: true, force: true }); }
});
}

test('reusing an action object in a new model response prepares its current arguments', async () => {
  const root = await mkdtemp(join(tmpdir(), 'yoy-chain-reused-action-'));
  await writeFile(join(root, 'first.txt'), 'FIRST_SOURCE', 'utf8');
  await writeFile(join(root, 'second.txt'), 'SECOND_SOURCE', 'utf8');
  const action: Extract<AgentAction, { type: 'tool' }> = { type: 'tool', tool: 'read_file', input: { path: 'first.txt' } };
  let calls = 0;
  try {
    const created = await runtime(root, { name: 'openai', model: 'test-model', async complete(request) {
      calls += 1;
      if (calls === 1) return { actions: [action] };
      if (calls === 2) {
        action.input = { path: 'second.txt' };
        return { actions: [action] };
      }
      assert.match(request.messages.filter(message => message.role === 'tool').at(-1)?.content ?? '', /SECOND_SOURCE/);
      return { actions: [{ type: 'message', content: 'Both current sources were read.' }] };
    } }, [readFileTool]);
    const result = await runAgentTurn(created, 'Inspect both fixture files.');
    assert.equal(result.ok, true, result.reason);
    assert.deepEqual(created.session.toolCalls.map(record => (record.input as { path: string }).path), ['first.txt', 'second.txt']);
    assert.match(created.session.toolCalls[1]?.output ?? '', /SECOND_SOURCE/);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('deferring the same excess actions cannot disguise an unchanged observation loop as progress', async () => {
  const root = await mkdtemp(join(tmpdir(), 'yoy-chain-action-cap-'));
  const previous = process.env.AICODE_MAX_ACTIONS_PER_RESPONSE;
  process.env.AICODE_MAX_ACTIONS_PER_RESPONSE = '2';
  await writeFile(join(root, 'stable.txt'), 'unchanged bytes', 'utf8');
  let calls = 0;
  const provider: Provider = { name: 'openai', model: 'test-model', async complete() {
    calls += 1;
    if (calls > 8) throw Object.assign(new Error('TEST_WATCHDOG: excess actions hid stagnation'), { retryable: false });
    return { actions: Array.from({ length: 3 }, (_, index) => ({ type: 'tool' as const,
      tool: 'read_file', input: { path: 'stable.txt' }, callId: `cap-${calls}-${index}` })) };
  } };
  try {
    const created = await runtime(root, provider, [readFileTool]);
    const result = await runAgentTurn(created, 'Inspect the stable fixture without repeating unchanged observations.');
    assert.equal(result.ok, false);
    assert.equal(calls, 4);
    assert.equal(created.session.toolCalls.filter(c => c.ok).length, 8);
    assert.equal(created.session.toolCalls.filter(c => !c.ok).length, 4, 'deferred calls still require protocol results');
    assert.match(result.reason ?? '', /progress|stagn|停滞/i);
  } finally {
    if (previous === undefined) delete process.env.AICODE_MAX_ACTIONS_PER_RESPONSE;
    else process.env.AICODE_MAX_ACTIONS_PER_RESPONSE = previous;
    await rm(root, { recursive: true, force: true });
  }
});

test('an explicit cancelled parallel read aborts a sibling waiting for cancellation and retains both results', async () => {
  const root = await mkdtemp(join(tmpdir(), 'yoy-chain-batch-cancel-'));
  let entered: () => void;
  const siblingEntered = new Promise<void>(resolve => { entered = resolve; });
  let sawAbort = false;
  let release: (() => void) | undefined;
  let watchdog: ReturnType<typeof setTimeout> | undefined;
  const sibling: ToolDefinition = {
    name: 'chain_parallel_wait', description: 'Waits for its cancellation signal', inputHint: '{}',
    risk: 'read', parallelSafe: true, validate: () => ({}),
    async execute(_input, context) {
      entered();
      return new Promise(resolve => {
        release = () => resolve({ ok: false, output: 'TEST_WATCHDOG: sibling did not receive cancellation' });
        context.signal?.addEventListener('abort', () => {
          sawAbort = true;
          resolve({ ok: false, output: 'Sibling cancelled', outcome: 'cancelled' });
        }, { once: true });
        watchdog = setTimeout(() => release?.(), 1500);
      });
    },
  };
  const cancel: ToolDefinition = {
    name: 'chain_parallel_cancel', description: 'Returns explicit cancellation', inputHint: '{}',
    risk: 'read', parallelSafe: true, validate: () => ({}),
    async execute() { await siblingEntered; return { ok: false, output: 'Explicit cancellation', outcome: 'cancelled' }; },
  };
  let calls = 0;
  const provider: Provider = { name: 'openai', model: 'test-model', async complete() {
    calls += 1;
    return { actions: [
      { type: 'tool', tool: cancel.name, input: {}, callId: 'parallel-cancel' },
      { type: 'tool', tool: sibling.name, input: {}, callId: 'parallel-wait' },
    ] };
  } };
  try {
    const created = await runtime(root, provider, [cancel, sibling]);
    const result = await runAgentTurn(created, 'Observe both independent fixture sources.');
    assert.equal(result.outcome, 'cancelled');
    assert.equal(sawAbort, true, 'the cancelled sibling must not wait for an unrelated timeout');
    assert.equal(calls, 1);
    assert.deepEqual(created.session.toolCalls.map(c => c.providerCallId), ['parallel-cancel', 'parallel-wait']);
    assert.ok(created.session.toolCalls.every(c => !c.ok));
  } finally { clearTimeout(watchdog); release?.(); await rm(root, { recursive: true, force: true }); }
});

test('a signal-cancelled file read does not mark an unread file as read across turns', async () => {
  const root = await mkdtemp(join(tmpdir(), 'yoy-chain-cancel-file-state-'));
  await writeFile(join(root, 'source.txt'), 'This file has not been observed.', 'utf8');
  let stop: () => void = () => {};
  const read: ToolDefinition = {
    ...readFileTool,
    async execute() {
      stop();
      return { ok: false, output: 'Reading stopped before any bytes were returned.', outcome: 'cancelled' };
    },
  };
  try {
    const created = await runtime(root, { name: 'openai', model: 'test-model', async complete() {
      return call('read_file', { path: 'source.txt' });
    } }, [read]);
    stop = () => created.cancelCurrentTurn?.();
    const result = await runAgentTurn(created, 'Read the file before making a change.');
    assert.equal(result.outcome, 'cancelled');
    assert.equal(created.session.toolCalls[0]?.ok, false);
    assert.equal(created.promptRuntime?.fileState.wasRead('source.txt'), false,
      'a cancelled read must not suppress the next turn unread-file reminder');
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('an explicit tool cancellation clears Responses continuation before a new turn with an undispatched write', async () => {
  const root = await mkdtemp(join(tmpdir(), 'yoy-chain-cancel-responses-'));
  let writes = 0;
  let modelCalls = 0;
  const cancel: ToolDefinition = {
    name: 'chain_serial_cancel', description: 'Cancels the current operation', inputHint: '{}',
    risk: 'read', validate: () => ({}),
    async execute() { return { ok: false, output: 'Explicit operation cancellation.', outcome: 'cancelled' }; },
  };
  const write: ToolDefinition = {
    name: 'chain_unsent_write', description: 'Must remain undispatched', inputHint: '{}',
    risk: 'write', validate: () => ({}),
    async execute() { writes += 1; return { ok: true, output: 'Unexpected write.' }; },
  };
  const provider: Provider = { name: 'openai-responses', model: 'test-model', async complete(request) {
    modelCalls += 1;
    if (modelCalls > 1) {
      assert.equal(request.continuation, undefined, 'a cancelled response has unresolved call IDs');
      assert.ok(request.messages.some(message => message.role === 'tool' && message.content.includes('Explicit operation cancellation.')));
      return { actions: [{ type: 'message', content: 'The next request completed without executing the old write.' }] };
    }
    return {
      actions: [
        { type: 'tool', tool: cancel.name, input: {}, callId: 'cancel-call' },
        { type: 'tool', tool: write.name, input: {}, callId: 'undispatched-call' },
      ],
      continuation: { responseId: 'cancel-response', pendingCalls: [
        { name: cancel.name, callId: 'cancel-call' },
        { name: write.name, callId: 'undispatched-call' },
      ] },
    };
  } };
  try {
    const created = await runtime(root, provider, [cancel, write]);
    const stopped = await runAgentTurn(created, 'Run the controlled cancellation scenario.');
    assert.equal(stopped.outcome, 'cancelled');
    assert.equal(stopped.hadTerminalFailure, false);
    assert.equal(writes, 0);
    assert.equal(created.session.toolCalls.length, 1);
    const restored = await created.sessions.load(created.session.id);
    assert.equal(restored.providerContinuation, undefined);
    assert.equal(restored.lastTurn?.outcome, 'cancelled');
    created.session = restored;
    const next = await runAgentTurn(created, 'Continue with a fresh request.');
    assert.equal(next.ok, true, next.reason);
    assert.equal(modelCalls, 2);
    assert.equal(writes, 0);
  } finally { await rm(root, { recursive: true, force: true }); }
});

for (const includePendingCalls of [false, true]) {
test(`a terminal block clears an incomplete Responses chain with pendingCalls=${includePendingCalls}`, async () => {
  const root = await mkdtemp(join(tmpdir(), 'yoy-chain-block-responses-'));
  let writes = 0;
  let modelCalls = 0;
  const tools: ToolDefinition[] = [0, 1, 2].map(index => ({
    name: `chain_serial_block_${index}`, description: 'Controlled serial block', inputHint: '{}',
    risk: index < 2 ? 'read' : 'write', validate: () => ({}),
    async execute() {
      if (index < 2) return { ok: false, output: `Controlled block ${index}.`, outcome: 'blocked' };
      writes += 1;
      return { ok: true, output: 'Unexpected write.' };
    },
  }));
  try {
    const created = await runtime(root, { name: 'openai-responses', model: 'test-model', async complete(request) {
      modelCalls += 1;
      if (modelCalls > 1) {
        assert.equal(request.continuation, undefined, 'do not resume a response with unanswered tool calls');
        return { actions: [{ type: 'message', content: 'New request after the controlled block.' }] };
      }
      return {
        actions: tools.map((tool, index) => ({ type: 'tool', tool: tool.name, input: {}, callId: `serial-block-${index}` })),
        continuation: { responseId: 'blocked-response', ...(includePendingCalls ? {
          pendingCalls: tools.map((tool, index) => ({ name: tool.name, callId: `serial-block-${index}` })),
        } : {}) },
      };
    } }, tools);
    const stopped = await runAgentTurn(created, 'Inspect the controlled policy failures.');
    assert.equal(stopped.outcome, 'blocked');
    assert.equal(writes, 0);
    assert.equal(created.session.toolCalls.length, 2);
    created.session = await created.sessions.load(created.session.id);
    assert.equal(created.session.providerContinuation, undefined);
    const next = await runAgentTurn(created, 'Answer this next request.');
    assert.equal(next.ok, true, next.reason);
    assert.equal(writes, 0);
  } finally { await rm(root, { recursive: true, force: true }); }
});
}

test('a cancellation at the end of a parallel batch takes precedence over earlier terminal blocks', async () => {
  const root = await mkdtemp(join(tmpdir(), 'yoy-chain-cancel-last-'));
  let release: () => void = () => {};
  const blocked = new Promise<void>(resolve => { release = resolve; });
  let blockCount = 0;
  const tools: ToolDefinition[] = [0, 1, 2].map(index => ({
    name: `chain_cancel_order_${index}`, description: 'Controlled cancellation order', inputHint: '{}',
    risk: 'read', parallelSafe: true, validate: () => ({}),
    async execute() {
      if (index < 2) {
        blockCount += 1;
        if (blockCount === 2) release();
        return { ok: false, output: `Controlled policy block ${index}.`, outcome: 'blocked' };
      }
      await blocked;
      await new Promise(resolve => setTimeout(resolve, 15));
      return { ok: false, output: 'Cancellation after both blocked results settled.', outcome: 'cancelled' };
    },
  }));
  try {
    const created = await runtime(root, { name: 'openai', model: 'test-model', async complete() {
      return { actions: tools.map((tool, index) => ({ type: 'tool', tool: tool.name, input: {}, callId: `order-${index}` })) };
    } }, tools);
    const result = await runAgentTurn(created, 'Observe the controlled batch.');
    assert.equal(result.outcome, 'cancelled');
    assert.equal(result.hadTerminalFailure, false);
    assert.equal(created.session.toolCalls.length, 3, 'all executed outcomes must survive cancellation');
    assert.match(created.session.toolCalls[2]?.output ?? '', /Cancellation after both blocked/);
    assert.equal((await created.sessions.load(created.session.id)).lastTurn?.outcome, 'cancelled');
  } finally { await rm(root, { recursive: true, force: true }); }
});
