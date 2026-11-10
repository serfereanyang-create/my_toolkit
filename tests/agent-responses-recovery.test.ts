import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { runAgentTurn } from '../src/agent/agent.js';
import { createOpenAIResponsesProvider } from '../src/providers/openai-responses.js';
import { SessionStore } from '../src/session/store.js';
import { ToolRegistry } from '../src/tools/registry.js';
import { TerminalUI } from '../src/ui/terminal.js';

for (const customProvider of [false, true]) {
  test(`Responses ${customProvider ? 'full replay' : 'server continuation'} sends the actual recovery instruction after a tool failure`, async () => {
    const root = await mkdtemp(join(tmpdir(), 'aicode-responses-recovery-'));
    const sessionDir = join(root, 'sessions');
    const sessions = new SessionStore(sessionDir);
    const session = await sessions.create({ provider: 'openai-responses', model: 'fixture', workspaceRoot: root });
    const toolName = `responses_recovery_${customProvider ? 'replay' : 'native'}`;
    const originalFetch = globalThis.fetch;
    const bodies: Array<Record<string, unknown>> = [];
    globalThis.fetch = async (_input, init) => {
      bodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
      const result = bodies.length === 1
        ? { id: 'resp_recovery_fixture', output: [{ type: 'function_call', call_id: 'call_recovery_fixture', name: toolName, arguments: '{}' }] }
        : { output_text: 'Recovered by another route.', output: [] };
      return new Response(JSON.stringify(result), { status: 200, headers: { 'content-type': 'application/json' } });
    };
    try {
      const provider = createOpenAIResponsesProvider({ apiKey: 'local-test-only', model: 'fixture', ...(customProvider ? { baseUrl: 'https://relay.example.test/v1' } : {}) });
      const tools = ToolRegistry.fromTools([{
        name: toolName, description: 'A controlled failing read', inputHint: '{}', risk: 'read', validate: () => ({}),
        execute: async () => ({ ok: false, output: 'RECOVERY_WIRE_FAILURE: fixture file unavailable' }),
      }]);
      const result = await runAgentTurn({
        config: { provider: 'openai-responses', model: 'fixture', workspaceRoot: root, sessionDir, approval: 'auto', maxSteps: 4, quiet: true, noBanner: true, customProvider },
        provider, sessions, session, tools, toolScope: 'full', ui: new TerminalUI({ quiet: true }),
      }, 'Inspect the fixture and recover from a missing file.');
      assert.equal(result.ok, true);
      assert.equal(bodies.length, 2);
      const input = bodies[1]!.input as Array<Record<string, unknown>>;
      if (customProvider) {
        assert.equal(bodies[1]!.previous_response_id, undefined);
        assert.match(JSON.stringify(input), /<tool-failure/);
      } else {
        assert.equal(bodies[1]!.previous_response_id, 'resp_recovery_fixture');
        const output = input.find(item => item.type === 'function_call_output');
        assert.equal(output?.call_id, 'call_recovery_fixture');
        assert.match(String(output?.output), /RECOVERY_WIRE_FAILURE/);
        assert.match(String(output?.output), /<tool-failure/);
        assert.match(String(output?.output), /Take another route|换一条路/);
      }
      assert.equal(session.toolCalls.length, 1);
      assert.equal(session.toolCalls[0]?.ok, false);
    } finally {
      globalThis.fetch = originalFetch;
      await rm(root, { recursive: true, force: true });
    }
  });
}
