import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { runAgentTurn, type AgentRuntime } from '../src/agent/agent.js';
import type { Provider } from '../src/providers/types.js';
import { SessionStore } from '../src/session/store.js';
import { ToolRegistry } from '../src/tools/registry.js';
import type { ToolDefinition } from '../src/tools/types.js';
import { TerminalUI } from '../src/ui/terminal.js';

type FixtureTool = ToolDefinition<Record<string, unknown>>;

async function withRuntime(tool: FixtureTool, provider: Provider, check: (runtime: AgentRuntime) => Promise<void>) {
  const root = await mkdtemp(join(tmpdir(), 'yoy-tool-retry-'));
  const sessions = new SessionStore(join(root, 'sessions'));
  const session = await sessions.create({ provider: 'openai', model: 'test-model', workspaceRoot: root });
  const runtime = {
    config: { workspaceRoot: root, approval: 'auto', maxSteps: 8, provider: 'openai', model: 'test-model', sessionDir: join(root, 'sessions') },
    provider, sessions, session,
    tools: ToolRegistry.fromTools([tool]),
    ui: new TerminalUI({ quiet: true }),
    toolScope: 'full',
  } as unknown as AgentRuntime;
  try { await check(runtime); } finally { await rm(root, { recursive: true, force: true }); }
}

function fixture(name: string, execute: FixtureTool['execute']): FixtureTool {
  return { name, description: 'Retry contract fixture', inputHint: '{}', risk: 'read', validate: (input) => input as Record<string, unknown>, execute };
}

test('a transient read failure gets one real retry and can recover', async () => {
  let executions = 0;
  let modelCalls = 0;
  const tool = fixture('retry_contract_transient_read', async () => ++executions === 1
    ? { ok: false, output: 'HTTP 503 Service Unavailable', outcome: 'failed' }
    : { ok: true, output: 'Recovered source content' });
  const provider: Provider = { name: 'openai', model: 'test-model', async complete() {
    modelCalls += 1;
    return modelCalls <= 2
      ? { actions: [{ type: 'tool', tool: tool.name, input: {}, callId: `transient-${modelCalls}` }] }
      : { actions: [{ type: 'message', content: 'Source retrieved.' }] };
  } };
  await withRuntime(tool, provider, async (runtime) => {
    const result = await runAgentTurn(runtime, 'retrieve the source');
    assert.equal(executions, 2, 'the recovery attempt must reach the actual tool');
    assert.deepEqual(runtime.session.toolCalls.map((call) => call.ok), [false, true]);
    assert.equal(result.ok, true);
  });
});

test('a transient read failure still stops replaying after one retry', async () => {
  let executions = 0;
  const tool = fixture('retry_contract_persistent_transient', async () => {
    executions += 1;
    return { ok: false, output: 'HTTP 503 Service Unavailable', outcome: 'failed' };
  });
  const provider: Provider = { name: 'openai', model: 'test-model', async complete() {
    return { actions: [{ type: 'tool', tool: tool.name, input: {} }] };
  } };
  await withRuntime(tool, provider, async (runtime) => {
    const result = await runAgentTurn(runtime, 'retrieve the source');
    assert.equal(executions, 2, 'only the first failure and one retry may execute');
    assert.equal(result.ok, false);
    assert.match(result.reason ?? '', /503/);
  });
});

test('a timed out state-changing call is not replayed with identical input', async () => {
  let executions = 0;
  let modelCalls = 0;
  const tool = { ...fixture('retry_contract_side_effect', async () => {
    executions += 1;
    return { ok: false, output: 'operation timed out after dispatch', outcome: 'failed' };
  }), risk: 'write' as const, autoApprove: true };
  const provider: Provider = { name: 'openai', model: 'test-model', async complete() {
    modelCalls += 1;
    return modelCalls <= 2
      ? { actions: [{ type: 'tool', tool: tool.name, input: {} }] }
      : { actions: [{ type: 'message', content: 'Inspect the result before deciding what to do next.' }] };
  } };
  await withRuntime(tool, provider, async (runtime) => {
    await runAgentTurn(runtime, 'perform the operation');
    assert.equal(executions, 1, 'a timeout does not prove the side effect failed');
  });
});

test('policy refusals do not put a healthy tool into cooldown across turns', async () => {
  let refuse = true;
  let executions = 0;
  let modelCalls = 0;
  const tool = fixture('retry_contract_policy_health', async () => {
    executions += 1;
    return refuse ? { ok: false, output: 'Denied by policy for this target', outcome: 'blocked' }
      : { ok: true, output: 'Allowed target read' };
  });
  const provider: Provider = { name: 'openai', model: 'test-model', async complete() {
    modelCalls += 1;
    return modelCalls % 2 === 1
      ? { actions: [{ type: 'tool', tool: tool.name, input: { target: modelCalls } }] }
      : { actions: [{ type: 'message', content: 'Current target handled.' }] };
  } };
  await withRuntime(tool, provider, async (runtime) => {
    for (let i = 0; i < 3; i += 1) await runAgentTurn(runtime, `inspect restricted target ${i}`);
    refuse = false;
    await runAgentTurn(runtime, 'inspect an allowed target');
    assert.equal(executions, 4, 'a refused target must not disable later allowed calls');
    assert.equal(runtime.session.toolCalls.at(-1)?.ok, true);
  });
});

test('a structured ordinary error containing blocked stays ordinary on repeated suppression', async () => {
  let modelCalls = 0;
  let executions = 0;
  const tool = fixture('retry_contract_literal_blocked', async () => {
    executions += 1;
    return { ok: false, output: 'backend blocked status is temporarily unavailable', outcome: 'failed' };
  });
  const provider: Provider = { name: 'openai', model: 'test-model', async complete() {
    modelCalls += 1;
    return { actions: [{ type: 'tool', tool: tool.name, input: {} }] };
  } };
  await withRuntime(tool, provider, async (runtime) => {
    const result = await runAgentTurn(runtime, 'inspect source');
    assert.equal(result.ok, false);
    assert.equal(result.outcome, 'failed', 'the backend word blocked is not a policy decision');
    assert.equal(modelCalls, 3);
    assert.equal(executions, 2);
  });
});

test('an explicit cancelled tool result stops the turn before any later action', async () => {
  let modelCalls = 0;
  let executions = 0;
  const tool = fixture('retry_contract_explicit_cancel', async () => {
    executions += 1;
    return { ok: false, output: 'Tool operation cancelled', outcome: 'cancelled' };
  });
  const provider: Provider = { name: 'openai', model: 'test-model', async complete() {
    modelCalls += 1;
    return modelCalls === 1 ? { actions: [
      { type: 'tool', tool: tool.name, input: { operation: 1 } },
      { type: 'tool', tool: tool.name, input: { operation: 2 } },
    ] } : { actions: [{ type: 'message', content: 'Should not continue after cancellation.' }] };
  } };
  await withRuntime(tool, provider, async (runtime) => {
    const result = await runAgentTurn(runtime, 'perform the operation');
    assert.equal(result.ok, false);
    assert.equal(result.outcome, 'cancelled');
    assert.equal(executions, 1);
    assert.equal(modelCalls, 1);
  });
});

test('identical parallel reads cannot share the single transient retry allowance', async () => {
  let executions = 0;
  let modelCalls = 0;
  const tool = { ...fixture('retry_contract_parallel_allowance', async () => {
    executions += 1;
    return { ok: false, output: 'HTTP 503 Service Unavailable', outcome: 'failed' };
  }), parallelSafe: true };
  const provider: Provider = { name: 'openai', model: 'test-model', async complete() {
    modelCalls += 1;
    return { actions: Array.from({ length: modelCalls === 1 ? 1 : 2 }, (_, index) => ({
      type: 'tool' as const, tool: tool.name, input: { query: 'same source' }, callId: `parallel-${modelCalls}-${index}`,
    })) };
  } };
  await withRuntime(tool, provider, async (runtime) => {
    const result = await runAgentTurn(runtime, 'retrieve the source');
    assert.equal(result.ok, false);
    assert.equal(executions, 2, 'two concurrent requests cannot both consume the same retry');
    assert.equal(runtime.session.toolCalls.length, 3);
    assert.match(runtime.session.toolCalls.at(-1)?.output ?? '', /Repeated failed call blocked|重复失败调用/);
  });
});
