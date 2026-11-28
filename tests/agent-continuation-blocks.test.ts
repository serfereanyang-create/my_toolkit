import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { runAgentTurn } from '../src/agent/agent.js';
import { createOpenAIResponsesProvider } from '../src/providers/openai-responses.js';
import { SessionStore } from '../src/session/store.js';
import { ToolRegistry } from '../src/tools/registry.js';
import { TerminalUI } from '../src/ui/terminal.js';

/*
 * A leftover Responses continuation must not swallow the injected blocks.
 *
 * When a turn ends with `providerContinuation` still set (a step budget or a
 * terminal failure after tools ran), the NEXT turn goes out as
 * `toolOutputs + continuationInput` and the provider never reads
 * `packed.messages`. The skill / memory / reflection blocks were unshifted only
 * into `packed.messages`, so the first turn after a continuation silently ran
 * without them.
 */

test('skills reach the model on a turn that inherits a Responses continuation', async () => {
  const root = await mkdtemp(join(tmpdir(), 'aicode-continuation-blocks-'));
  const sessionDir = join(root, 'sessions');
  const sessions = new SessionStore(sessionDir);
  const session = await sessions.create({ provider: 'openai-responses', model: 'fixture', workspaceRoot: root });

  await mkdir(join(root, '.aicode', 'skills', 'probe'), { recursive: true });
  await writeFile(
    join(root, '.aicode', 'skills', 'probe', 'SKILL.md'),
    '---\nname: probe\ntriggers: continuation-probe\n---\nSKILL_BLOCK_MARKER: answer with the marker.\n',
    'utf8',
  );

  // What a maxSteps exit leaves behind.
  session.providerContinuation = {
    responseId: 'resp_previous_turn',
    toolOutputs: [{ callId: 'call_previous_turn', output: 'previous tool output' }],
  };

  const originalFetch = globalThis.fetch;
  const bodies: Array<Record<string, unknown>> = [];
  globalThis.fetch = async (_input, init) => {
    bodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
    return new Response(JSON.stringify({ id: 'resp_this_turn', output_text: 'done', output: [] }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  };
  try {
    const provider = createOpenAIResponsesProvider({ apiKey: 'local-test-only', model: 'fixture' });
    const result = await runAgentTurn({
      config: { provider: 'openai-responses', model: 'fixture', workspaceRoot: root, sessionDir, approval: 'auto', quiet: true, noBanner: true },
      provider, sessions, session, tools: ToolRegistry.fromTools([]), toolScope: 'full', ui: new TerminalUI({ quiet: true }),
    }, 'continuation-probe: run the fixture task.');

    assert.equal(result.ok, true);
    assert.equal(bodies.length, 1, 'fixture: one model call');
    const body = bodies[0]!;
    assert.equal(body.previous_response_id, 'resp_previous_turn', 'fixture: the continuation is in use');
    const input = body.input as Array<Record<string, unknown>>;
    const wire = JSON.stringify(input);
    assert.match(wire, /function_call_output/, 'fixture: this is the continuation-shaped request');
    assert.match(wire, /<relevant-skills>/, 'the skill block must ride along with the continuation');
    assert.match(wire, /SKILL_BLOCK_MARKER/);
    assert.match(wire, /continuation-probe: run the fixture task/, 'the user message is still there');
  } finally {
    globalThis.fetch = originalFetch;
    await rm(root, { recursive: true, force: true });
  }
});
