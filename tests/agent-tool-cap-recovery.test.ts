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

test('a tool omitted by the provider cap returns an actionable recovery result', async () => {
  const root = await mkdtemp(join(tmpdir(), 'aicode-tool-cap-recovery-'));
  const sessions = new SessionStore(join(root, 'sessions'));
  const session = await sessions.create({ provider: 'openai', model: 'fixture', workspaceRoot: root });
  const tools: ToolDefinition<Record<string, never>>[] = Array.from({ length: 341 }, (_, index) => ({
    name: `synthetic_tool_${String(index).padStart(3, '0')}`,
    description: 'cap fixture',
    inputHint: '{}',
    risk: 'read' as const,
    validate: () => ({}),
    async execute() { return { ok: true, output: 'should not execute' }; },
  }));
  const droppedName = 'synthetic_tool_340';
  let calls = 0;
  try {
    const result = await runAgentTurn({
      config: { provider: 'openai', model: 'fixture', workspaceRoot: root, sessionDir: join(root, 'sessions'), approval: 'auto', maxSteps: 4, noBanner: true },
      provider: {
        name: 'openai', model: 'fixture', async complete() {
          calls += 1;
          return calls === 1
            ? { actions: [{ type: 'tool', tool: droppedName, input: {}, callId: 'dropped-1' }] }
            : { actions: [{ type: 'message', content: 'I switched to an available route.' }] };
        },
      },
      session,
      sessions,
      tools: ToolRegistry.fromTools(tools),
      toolScope: 'full',
      ui: new TerminalUI({ quiet: true }),
    }, 'use the omitted fixture tool and recover');
    assert.equal(result.ok, true);
    assert.equal(calls, 2);
    assert.equal(session.toolCalls.length, 1);
    assert.match(session.toolCalls[0]?.output ?? '', /未发送给模型|omitted from this turn/i);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
