import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { runAgentTurn, type AgentRuntime } from '../src/agent/agent.js';
import type { Provider, ProviderRequest } from '../src/providers/types.js';
import { SessionStore } from '../src/session/store.js';
import { ToolRegistry } from '../src/tools/registry.js';
import type { ToolDefinition } from '../src/tools/types.js';
import { TerminalUI } from '../src/ui/terminal.js';

type FixtureTool = ToolDefinition<Record<string, unknown>>;

function fixtureTool(name: string, execute: FixtureTool['execute']): FixtureTool {
  return {
    name,
    description: 'Tool failure budget fixture',
    inputHint: '{"candidate":"string"}',
    risk: 'read',
    validate: (input) => (input ?? {}) as Record<string, unknown>,
    execute,
  };
}

async function makeRuntime(root: string, provider: Provider, tools: FixtureTool[], maxSteps: number) {
  const sessions = new SessionStore(join(root, 'sessions'));
  const session = await sessions.create({ provider: 'openai', model: 'test-model', workspaceRoot: root });
  return {
    config: { workspaceRoot: root, approval: 'auto', maxSteps, provider: 'openai', model: 'test-model', sessionDir: join(root, 'sessions') },
    provider,
    session,
    sessions,
    tools: ToolRegistry.fromTools(tools),
    ui: new TerminalUI({ quiet: true }),
    toolScope: 'full',
  } as unknown as AgentRuntime;
}

test('three consecutive ordinary tool failures stop the real turn with the original cause before maxSteps', async () => {
  const root = await mkdtemp(join(tmpdir(), 'aicode-failure-budget-streak-'));
  const maxSteps = 12;
  const executed: string[] = [];
  let providerCalls = 0;
  const tools = Array.from({ length: maxSteps }, (_, index) => {
    const name = `failure_budget_consecutive_${index + 1}`;
    return fixtureTool(name, async () => {
      executed.push(name);
      return { ok: false, output: `Ordinary lookup failure: consecutive candidate ${index + 1} is unavailable.` };
    });
  });
  const provider: Provider = {
    name: 'openai',
    model: 'test-model',
    async complete() {
      const tool = tools[providerCalls]!;
      providerCalls += 1;
      return { actions: [{ type: 'tool', tool: tool.name, input: { candidate: `candidate-${providerCalls}` }, callId: `streak-${providerCalls}` }] };
    },
  };

  try {
    const runtime = await makeRuntime(root, provider, tools, maxSteps);
    const result = await runAgentTurn(runtime, 'Resolve the fixture candidate.');
    assert.equal(providerCalls, 3, 'the failure budget must stop after three model calls, before the 12-step watchdog');
    assert.deepEqual(executed, tools.slice(0, 3).map((tool) => tool.name), 'three distinct tools must actually execute without a circuit-breaker refusal');
    assert.equal(result.ok, false);
    assert.equal(result.hadTerminalFailure, true);
    assert.equal(result.outcome, 'failed');
    assert.match(result.reason ?? '', /Ordinary lookup failure: consecutive candidate 3 is unavailable\./);
    assert.doesNotMatch(result.reason ?? '', /max\s*steps|step budget|熔断|cooldown/i);
    assert.equal(result.finalAnswer, result.reason);
    assert.deepEqual(runtime.session.toolCalls.map((call) => call.ok), [false, false, false]);
    assert.deepEqual(runtime.session.finalAnswers, [result.reason]);
    const persisted = await runtime.sessions.load(runtime.session.id);
    assert.deepEqual(persisted.toolCalls, JSON.parse(JSON.stringify(runtime.session.toolCalls)));
    assert.deepEqual(persisted.finalAnswers, [result.reason]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('an ordinary failure injects a next-request recovery instruction and a corrected call can succeed and continue', async () => {
  const root = await mkdtemp(join(tmpdir(), 'aicode-failure-budget-repair-'));
  const failure = 'Ordinary lookup failure: missing-entry is unavailable.';
  const lookupName = 'failure_budget_repair_lookup';
  const followUpName = 'failure_budget_repair_follow_up';
  const executed: Array<{ tool: string; candidate: unknown }> = [];
  const requests: ProviderRequest['messages'][] = [];
  const tools = [
    fixtureTool(lookupName, async (input) => {
      executed.push({ tool: lookupName, candidate: input.candidate });
      return input.candidate === 'corrected-entry'
        ? { ok: true, output: 'Resolved corrected-entry.' }
        : { ok: false, output: failure };
    }),
    fixtureTool(followUpName, async (input) => {
      executed.push({ tool: followUpName, candidate: input.candidate });
      return { ok: true, output: 'Follow-up inspection completed.' };
    }),
  ];
  const provider: Provider = {
    name: 'openai',
    model: 'test-model',
    async complete(request: ProviderRequest) {
      requests.push(request.messages.map((message) => ({ ...message })));
      if (requests.length === 1) {
        return { actions: [{ type: 'tool', tool: lookupName, input: { candidate: 'missing-entry' }, callId: 'repair-1' }] };
      }
      if (requests.length === 2) {
        return { actions: [{ type: 'tool', tool: lookupName, input: { candidate: 'corrected-entry' }, callId: 'repair-2' }] };
      }
      if (requests.length === 3) {
        return { actions: [{ type: 'tool', tool: followUpName, input: { candidate: 'follow-up-entry' }, callId: 'repair-3' }] };
      }
      return { actions: [{ type: 'message', content: 'Recovered and completed the follow-up inspection.' }] };
    },
  };

  try {
    const runtime = await makeRuntime(root, provider, tools, 12);
    const result = await runAgentTurn(runtime, 'Resolve the fixture candidate and inspect its follow-up entry.');
    assert.equal(requests.length, 4, 'the corrected success must allow another tool call and the final answer');
    const recovery = requests[1]?.at(-1);
    assert.equal(recovery?.role, 'user', 'recovery must be appended to the immediate next provider request');
    assert.match(recovery?.content ?? '', /<tool-failure attempt="1\/3">/);
    assert.match(recovery?.content ?? '', /failure_budget_repair_lookup/);
    assert.ok(recovery?.content.includes(failure), 'the recovery instruction must preserve the tool error');
    assert.match(recovery?.content ?? '', /换一条路|Take another route/i);
    assert.match(recovery?.content ?? '', /不要重复同一个调用|do not repeat the same call/i);
    assert.match(recovery?.content ?? '', /<\/tool-failure>/);
    assert.ok(requests[1]?.some((message) => message.role === 'tool' && message.content.includes(failure)), 'the next request must also contain the recorded failure');
    assert.deepEqual(requests.map((messages) => messages.filter((message) => message.content.includes('<tool-failure')).length), [0, 1, 0, 0], 'the recovery hint is consumed once and is absent after success');
    assert.deepEqual(executed, [
      { tool: lookupName, candidate: 'missing-entry' },
      { tool: lookupName, candidate: 'corrected-entry' },
      { tool: followUpName, candidate: 'follow-up-entry' },
    ]);
    assert.deepEqual(runtime.session.toolCalls.map((call) => ({ tool: call.tool, ok: call.ok })), [
      { tool: lookupName, ok: false },
      { tool: lookupName, ok: true },
      { tool: followUpName, ok: true },
    ]);
    assert.equal(result.ok, true);
    assert.equal(result.reason, undefined);
    assert.equal(result.finalAnswer, 'Recovered and completed the follow-up inspection.');
    assert.deepEqual(runtime.session.finalAnswers, [result.finalAnswer]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('successful calls reset the consecutive streak but eight ordinary failures still exhaust the real turn budget', async () => {
  const root = await mkdtemp(join(tmpdir(), 'aicode-failure-budget-total-'));
  const maxSteps = 24;
  const executed: string[] = [];
  const recoveryHints: string[] = [];
  let providerCalls = 0;
  const tools = Array.from({ length: maxSteps }, (_, index) => {
    const fails = index % 2 === 0;
    const name = `failure_budget_total_${fails ? 'failure' : 'success'}_${index + 1}`;
    return fixtureTool(name, async () => {
      executed.push(name);
      return fails
        ? { ok: false, output: `Ordinary lookup failure: total candidate ${index + 1} is unavailable.` }
        : { ok: true, output: `Resolved total candidate ${index + 1}.` };
    });
  });
  const provider: Provider = {
    name: 'openai',
    model: 'test-model',
    async complete(request: ProviderRequest) {
      const newest = request.messages.at(-1);
      if (newest?.content.includes('<tool-failure')) recoveryHints.push(newest.content);
      const tool = tools[providerCalls]!;
      providerCalls += 1;
      return { actions: [{ type: 'tool', tool: tool.name, input: { candidate: `total-${providerCalls}` }, callId: `total-${providerCalls}` }] };
    },
  };

  try {
    const runtime = await makeRuntime(root, provider, tools, maxSteps);
    const result = await runAgentTurn(runtime, 'Resolve the fixture candidates.');
    assert.equal(providerCalls, 15, 'eight failures interleaved with seven successes must stop before the 24-step watchdog');
    assert.deepEqual(executed, tools.slice(0, 15).map((tool) => tool.name), 'every attempt must execute a distinct tool rather than hit a prior tool cooldown');
    assert.deepEqual(runtime.session.toolCalls.map((call) => call.ok), Array.from({ length: 15 }, (_, index) => index % 2 === 1));
    assert.equal(runtime.session.toolCalls.filter((call) => !call.ok).length, 8);
    assert.equal(runtime.session.toolCalls.filter((call) => call.ok).length, 7);
    assert.equal(recoveryHints.length, 7, 'the first seven failures must each permit recovery');
    for (const hint of recoveryHints) {
      assert.match(hint, /<tool-failure attempt="1\/3">/, 'each success resets only the consecutive failure count');
    }
    assert.equal(result.ok, false);
    assert.equal(result.hadTerminalFailure, true);
    assert.equal(result.outcome, 'failed');
    assert.match(result.reason ?? '', /Ordinary lookup failure: total candidate 15 is unavailable\./);
    assert.doesNotMatch(result.reason ?? '', /max\s*steps|step budget|熔断|cooldown/i);
    assert.equal(result.finalAnswer, result.reason);
    assert.deepEqual(runtime.session.finalAnswers, [result.reason]);
    const persisted = await runtime.sessions.load(runtime.session.id);
    assert.deepEqual(persisted.toolCalls, JSON.parse(JSON.stringify(runtime.session.toolCalls)));
    assert.deepEqual(persisted.finalAnswers, [result.reason]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('declining approval after two execution failures still permits an alternative', async () => {
  const root = await mkdtemp(join(tmpdir(), 'aicode-failure-budget-decline-'));
  let providerCalls = 0;
  let confirmations = 0;
  let deniedExecutions = 0;
  const tools = [1, 2].map(index => fixtureTool(`failure_budget_before_decline_${index}`, async () => ({ ok: false, output: `ORDINARY_ERROR_BEFORE_DECLINE_${index}` })));
  tools.push({
    ...fixtureTool('failure_budget_declined_action', async () => { deniedExecutions += 1; return { ok: true, output: 'must not run' }; }),
    risk: 'write',
  });
  const provider: Provider = {
    name: 'openai', model: 'test-model', async complete() {
      providerCalls += 1;
      if (providerCalls <= 3) return { actions: [{ type: 'tool', tool: tools[providerCalls - 1]!.name, input: {} }] };
      return { actions: [{ type: 'message', content: 'Alternative proposed after the declined action.' }] };
    },
  };
  try {
    const runtime = await makeRuntime(root, provider, tools, 8);
    runtime.config.approval = 'ask';
    runtime.confirm = async () => { confirmations += 1; return false; };
    const result = await runAgentTurn(runtime, 'Inspect the fixture candidates and propose an alternative.');
    assert.equal(result.ok, true);
    assert.equal(providerCalls, 4);
    assert.equal(confirmations, 1);
    assert.equal(deniedExecutions, 0);
    assert.deepEqual(runtime.session.toolCalls.map(call => call.ok), [false, false, false]);
    assert.match(result.finalAnswer ?? '', /Alternative proposed/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
