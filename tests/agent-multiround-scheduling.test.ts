import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { test } from 'node:test';
import { runAgentTurn, type AgentRuntime } from '../src/agent/agent.js';
import type { Provider } from '../src/providers/types.js';
import { SessionStore } from '../src/session/store.js';
import { ToolRegistry } from '../src/tools/registry.js';
import type { ToolDefinition } from '../src/tools/types.js';
import { TerminalUI } from '../src/ui/terminal.js';

for (const variant of ['relative-absolute', 'dot-segment', 'validated-path', 'alias-name'] as const) {
  test(`parallel scheduling serializes one real file reached through ${variant}`, async () => {
    const root = await mkdtemp(join(tmpdir(), 'yoy-multiround-conflict-'));
    const target = join(root, 'src', 'probe.txt');
    await mkdir(dirname(target), { recursive: true });
    await writeFile(target, 'shared observation surface', 'utf8');
    let active = 0;
    let peak = 0;
    let calls = 0;
    const tool = (name: string): ToolDefinition<{ path: string }> => ({
      name, aliases: [`${name}_compat`], description: 'Read a real shared file', inputHint: '{ path: string }',
      risk: 'read', parallelSafe: true,
      validate(input) {
        const raw = input as { path?: string; file?: string };
        return { path: resolve(root, (raw.path ?? raw.file ?? '').trim()) };
      },
      async execute(input) {
        active += 1;
        peak = Math.max(peak, active);
        try {
          const content = await readFile(input.path, 'utf8');
          await new Promise(done => setTimeout(done, 20));
          return { ok: true, output: content };
        } finally { active -= 1; }
      },
    });
    const left = { path: 'src/probe.txt' };
    const right = variant === 'relative-absolute' ? { path: target }
      : variant === 'dot-segment' ? { path: 'src/../src/./probe.txt' }
        : variant === 'validated-path' ? { file: '  src/probe.txt  ' }
          : { path: target };
    const provider: Provider = { name: 'openai', model: 'fixture', async complete() {
      calls += 1;
      return calls === 1 ? { actions: [
        { type: 'tool', tool: 'chain_read_left', input: left, callId: 'left' },
        { type: 'tool', tool: variant === 'alias-name' ? 'chain_read_right_compat' : 'chain_read_right', input: right, callId: 'right' },
      ] } : { actions: [{ type: 'message', content: 'Read both observations.' }] };
    } };
    try {
      const sessionDir = join(root, 'sessions');
      const sessions = new SessionStore(sessionDir);
      const session = await sessions.create({ provider: 'openai', model: 'fixture', workspaceRoot: root });
      const runtime: AgentRuntime = {
        config: { provider: 'openai', model: 'fixture', workspaceRoot: root, sessionDir, approval: 'auto', quiet: true, noBanner: true },
        provider, sessions, session, tools: ToolRegistry.fromTools([tool('chain_read_left'), tool('chain_read_right')]),
        toolScope: 'full', ui: new TerminalUI({ quiet: true }), locale: 'en',
      };
      const result = await runAgentTurn(runtime, 'Inspect the shared file with both registered readers.');
      assert.equal(result.ok, true, result.reason);
      assert.equal(session.toolCalls.length, 2);
      assert.ok(session.toolCalls.every(call => call.ok));
      assert.equal(peak, 1, 'normalized paths for the same file must not enter a parallel batch');
      assert.deepEqual(session.toolCalls.map(call => call.providerCallId), ['left', 'right']);
    } finally { await rm(root, { recursive: true, force: true }); }
  });
}

test('independent normalized file resources still execute concurrently', async () => {
  const root = await mkdtemp(join(tmpdir(), 'yoy-multiround-independent-'));
  let calls = 0;
  let active = 0;
  let peak = 0;
  const tool: ToolDefinition<{ path: string }> = {
    name: 'chain_independent_read', description: 'Independent resource', inputHint: '{ path: string }', risk: 'read', parallelSafe: true,
    validate: input => input as { path: string },
    async execute(input) {
      active += 1;
      peak = Math.max(peak, active);
      try { await new Promise(done => setTimeout(done, 20)); return { ok: true, output: input.path }; }
      finally { active -= 1; }
    },
  };
  try {
    const sessions = new SessionStore(join(root, 'sessions'));
    const session = await sessions.create({ provider: 'openai', model: 'fixture', workspaceRoot: root });
    const provider: Provider = { name: 'openai', model: 'fixture', async complete() {
      calls += 1;
      return calls === 1 ? { actions: ['first.txt', 'second.txt'].map((path, index) => ({
        type: 'tool' as const, tool: tool.name, input: { path }, callId: `independent-${index}`,
      })) } : { actions: [{ type: 'message', content: 'Both independent files were read.' }] };
    } };
    const result = await runAgentTurn({
      config: { provider: 'openai', model: 'fixture', workspaceRoot: root, sessionDir: join(root, 'sessions'), approval: 'auto', noBanner: true },
      sessions, session, provider, tools: ToolRegistry.fromTools([tool]), toolScope: 'full', ui: new TerminalUI({ quiet: true }),
    }, 'Inspect the two independent resources.');
    assert.equal(result.ok, true, result.reason);
    assert.equal(peak, 2, 'conflict detection must preserve concurrency for independent resources');
  } finally { await rm(root, { recursive: true, force: true }); }
});
