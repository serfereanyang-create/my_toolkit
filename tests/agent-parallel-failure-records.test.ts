import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { runAgentTurn } from '../src/agent/agent.js';
import { SessionStore } from '../src/session/store.js';
import { ToolRegistry } from '../src/tools/registry.js';
import type { ToolDefinition } from '../src/tools/types.js';
import { TerminalUI } from '../src/ui/terminal.js';

for (const providerName of ['mock', 'openai-responses'] as const) {
for (const blocked of [false, true]) {
test(`${providerName} preserves all parallel results when ${blocked ? 'policy blocks stop the turn' : 'ordinary failures permit recovery'}`, async () => {
  const root = await mkdtemp(join(tmpdir(), 'aicode-parallel-failure-'));
  const sessionDir = join(root, 'sessions');
  const sessions = new SessionStore(sessionDir);
  const session = await sessions.create({ provider: providerName, model: 'failure-fixture', workspaceRoot: root });
  const executed: string[] = [];
  const names = ['parallel_failure_one', 'parallel_failure_two', 'parallel_failure_three', 'parallel_success_last'].map(name => `${name}_${providerName}`);
  const tools = names.map((name, index): ToolDefinition<Record<string, never>> => ({
    name,
    description: 'Independent controlled read operation',
    inputHint: '{}',
    risk: 'read',
    parallelSafe: true,
    validate: () => ({}),
    async execute() {
      executed.push(name);
      return { ok: index === 3, output: index === 3 ? 'FINAL_SUCCESS_BYTES' : `ORDINARY_BATCH_FAILURE_${index}`,
        ...(blocked && index < 2 ? { outcome: 'blocked' as const } : {}) };
    },
  }));
  let providerCalls = 0;
  try {
    const result = await runAgentTurn({
      config: { provider: providerName, model: 'failure-fixture', workspaceRoot: root, sessionDir, approval: 'auto', maxSteps: 2, quiet: true, noBanner: true },
      sessions, session, tools: ToolRegistry.fromTools(tools), toolScope: 'full', ui: new TerminalUI({ quiet: true }),
      provider: { name: providerName, model: 'failure-fixture', async complete(request) {
        providerCalls += 1;
        if (providerCalls === 2) {
          if (providerName === 'openai-responses') {
            assert.equal(request.continuation?.responseId, 'parallel-response');
            assert.deepEqual(request.continuation?.toolOutputs?.map(output => output.callId), names.map((_name, index) => `parallel-${index}`));
            assert.equal(request.continuation?.toolOutputs?.at(-1)?.output, 'FINAL_SUCCESS_BYTES');
          }
          return { actions: [{ type: 'message' as const, content: 'Parallel results inspected; alternative available.' }] };
        }
        return {
          actions: names.map((name, index) => ({ type: 'tool' as const, tool: name, input: {}, callId: `parallel-${index}` })),
          ...(providerName === 'openai-responses' ? { continuation: { responseId: 'parallel-response', pendingCalls: names.map((name, index) => ({ name, callId: `parallel-${index}` })) } } : {}),
        };
      } },
    }, 'Inspect the controlled independent read operations');
    assert.equal(result.ok, !blocked);
    assert.equal(providerCalls, blocked ? 1 : 2);
    assert.deepEqual(executed, names);
    assert.deepEqual(session.toolCalls.map(record => record.tool), names);
    assert.deepEqual(session.toolCalls.map(record => record.ok), [false, false, false, true]);
    assert.deepEqual(session.toolCalls.map(record => record.providerCallId), names.map((_name, index) => `parallel-${index}`));
    assert.equal(session.toolCalls.at(-1)?.output, 'FINAL_SUCCESS_BYTES');
    const persisted = await sessions.load(session.id);
    assert.deepEqual(persisted.toolCalls.map(record => record.tool), names);
    if (providerName === 'openai-responses' && blocked) {
      assert.equal(persisted.providerContinuation?.responseId, 'parallel-response');
      assert.deepEqual(persisted.providerContinuation?.toolOutputs?.map(output => output.callId), names.map((_name, index) => `parallel-${index}`));
      assert.equal(persisted.providerContinuation?.toolOutputs?.at(-1)?.output, 'FINAL_SUCCESS_BYTES');
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
}
}
