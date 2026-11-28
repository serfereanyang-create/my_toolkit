import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { runAgentTurn } from '../src/agent/agent.js';
import type { Provider } from '../src/providers/types.js';
import { SessionStore } from '../src/session/store.js';
import { ToolRegistry } from '../src/tools/registry.js';
import type { ToolDefinition } from '../src/tools/types.js';
import { TerminalUI } from '../src/ui/terminal.js';

function fixtureTool(name: string, executed: string[]): ToolDefinition<Record<string, never>> {
  return {
    name,
    description: 'action cap fixture',
    inputHint: '{}',
    risk: 'read',
    validate: () => ({}),
    async execute() {
      executed.push(name);
      return { ok: true, output: `${name} completed` };
    },
  };
}

test('a provider response action cap defers excess calls and resumes with a clean follow-up', async () => {
  const root = await mkdtemp(join(tmpdir(), 'aicode-action-cap-'));
  const sessions = new SessionStore(join(root, 'sessions'));
  const session = await sessions.create({ provider: 'openai', model: 'fixture', workspaceRoot: root });
  const executed: string[] = [];
  const tools = ['cap_one', 'cap_two', 'cap_three', 'cap_four'].map((name) => fixtureTool(name, executed));
  const previous = process.env.AICODE_MAX_ACTIONS_PER_RESPONSE;
  process.env.AICODE_MAX_ACTIONS_PER_RESPONSE = '2';
  let providerCalls = 0;
  const provider: Provider = {
    name: 'openai',
    model: 'fixture',
    async complete() {
      providerCalls += 1;
      if (providerCalls === 1) {
        return {
          actions: [
            { type: 'tool', tool: 'cap_one', input: {}, callId: 'cap-1' },
            { type: 'tool', tool: 'cap_two', input: {}, callId: 'cap-2' },
            { type: 'tool', tool: 'cap_three', input: {}, callId: 'cap-3' },
            { type: 'tool', tool: 'cap_four', input: {}, callId: 'cap-4' },
            { type: 'message', content: 'This trailing answer must wait for the deferred actions.' },
          ],
        };
      }
      return { actions: [{ type: 'message', content: 'All deferred actions were handled.' }] };
    },
  };

  try {
    const result = await runAgentTurn({
      config: { provider: 'openai', model: 'fixture', workspaceRoot: root, sessionDir: join(root, 'sessions'), approval: 'auto', maxSteps: 4, noBanner: true },
      provider,
      session,
      sessions,
      tools: ToolRegistry.fromTools(tools),
      toolScope: 'full',
      ui: new TerminalUI({ quiet: true }),
    }, 'run all fixture actions');

    assert.equal(result.ok, true);
    assert.equal(providerCalls, 2);
    assert.deepEqual(executed, ['cap_one', 'cap_two']);
    assert.equal(session.toolCalls.length, 4);
    assert.deepEqual(session.toolCalls.map((call) => call.ok).sort(), [false, false, true, true]);
    assert.equal(session.toolCalls.filter((call) => /最多处理 2 个工具动作|limited to 2 tool actions/.test(call.output)).length, 2);
    assert.equal(result.finalAnswer, 'All deferred actions were handled.');
  } finally {
    if (previous === undefined) delete process.env.AICODE_MAX_ACTIONS_PER_RESPONSE;
    else process.env.AICODE_MAX_ACTIONS_PER_RESPONSE = previous;
    await rm(root, { recursive: true, force: true });
  }
});
