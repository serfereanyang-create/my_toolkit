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
import type { Provider } from '../src/providers/types.js';

test('same-resource parallel-safe reads are serialized while independent reads may batch', async () => {
  const root = await mkdtemp(join(tmpdir(), 'aicode-parallel-conflict-'));
  const sessions = new SessionStore(join(root, 'sessions'));
  const session = await sessions.create({ provider: 'openai', model: 'fixture', workspaceRoot: root });
  let active = 0;
  let maxActive = 0;
  let calls = 0;
  const make = (name: string): ToolDefinition<{ path: string }> => ({
    name,
    description: 'resource read fixture',
    inputHint: '{"path":"string"}',
    risk: 'read',
    parallelSafe: true,
    validate(input) { return input as { path: string }; },
    async execute() {
      active += 1;
      maxActive = Math.max(maxActive, active);
      await new Promise((resolve) => setTimeout(resolve, 20));
      active -= 1;
      return { ok: true, output: name };
    },
  });
  const provider: Provider = {
    name: 'openai',
    model: 'fixture',
    async complete() {
      calls += 1;
      if (calls === 1) {
        return { actions: [
          { type: 'tool', tool: 'resource_read_one', input: { path: 'src/app.ts' }, callId: 'same-one' },
          { type: 'tool', tool: 'resource_read_two', input: { path: 'src/app.ts' }, callId: 'same-two' },
        ] };
      }
      return { actions: [{ type: 'message', content: 'serialized' }] };
    },
  };
  try {
    const result = await runAgentTurn({
      config: { provider: 'openai', model: 'fixture', workspaceRoot: root, sessionDir: join(root, 'sessions'), approval: 'auto', maxSteps: 4, noBanner: true },
      provider,
      session,
      sessions,
      tools: ToolRegistry.fromTools([make('resource_read_one'), make('resource_read_two')]),
      toolScope: 'full',
      ui: new TerminalUI({ quiet: true }),
    }, 'inspect the same source safely');
    assert.equal(result.ok, true);
    assert.equal(maxActive, 1, 'same resource must not run concurrently');
    assert.deepEqual(session.toolCalls.map((call) => call.providerCallId), ['same-one', 'same-two']);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
