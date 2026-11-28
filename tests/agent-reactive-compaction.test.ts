import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { runAgentTurn } from '../src/agent/agent.js';
import { SessionStore } from '../src/session/store.js';
import { ToolRegistry } from '../src/tools/registry.js';
import { TerminalUI } from '../src/ui/terminal.js';
import type { Provider, ProviderRequest } from '../src/providers/types.js';

test('a prompt-too-long response triggers one microcompact retry before giving up', async () => {
  const root = await mkdtemp(join(tmpdir(), 'aicode-reactive-compact-'));
  try {
    const sessions = new SessionStore(join(root, 'sessions'));
    const session = await sessions.create({ provider: 'openai', model: 'fixture', workspaceRoot: root });
    await sessions.appendMessage(session, { role: 'user', content: 'inspect the result' });
    await sessions.appendMessage(session, { role: 'tool', name: 'fetch_url', providerCallId: 'call-1', content: 'x'.repeat(12_000) });
    let calls = 0;
    const provider: Provider = {
      name: 'openai',
      model: 'fixture',
      async complete(_request: ProviderRequest) {
        calls += 1;
        if (calls === 1) throw new Error('400 prompt_too_long: context length exceeded');
        return { actions: [{ type: 'message', content: 'recovered after context cleanup' }] };
      },
    };
    const result = await runAgentTurn({
      config: { provider: 'openai', model: 'fixture', approval: 'auto', workspaceRoot: root, sessionDir: join(root, 'sessions'), maxSteps: 3, noBanner: true },
      provider,
      sessions,
      session,
      tools: new ToolRegistry(),
      toolScope: 'full',
      ui: new TerminalUI({ quiet: true }),
    }, 'continue');
    assert.equal(result.ok, true);
    assert.equal(calls, 2);
    assert.match(session.messages.find((message) => message.role === 'tool')?.content ?? '', /tool result cleared/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
