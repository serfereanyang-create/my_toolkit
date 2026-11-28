import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { runAgentTurn, type AgentRuntime } from '../src/agent/agent.js';
import type { AgentAction, Provider, ProviderRequest } from '../src/providers/types.js';
import { SessionStore } from '../src/session/store.js';
import { readFileTool } from '../src/tools/files.js';
import { ToolRegistry } from '../src/tools/registry.js';
import type { ToolDefinition } from '../src/tools/types.js';
import { TerminalUI } from '../src/ui/terminal.js';

type JsonEvent = { type?: string; [key: string]: unknown };

function failingTool(name: string, output: string, outcome?: 'failed' | 'blocked'): ToolDefinition<Record<string, never>> {
  return {
    name,
    description: `controlled ${outcome ?? 'failed'} recovery fixture`,
    inputHint: '{}',
    risk: outcome === 'blocked' ? 'shell' : 'read',
    validate(input) {
      if (input === undefined || input === null) return {};
      if (typeof input !== 'object' || Array.isArray(input)) throw new Error('expected an object');
      return {};
    },
    async execute() {
      return { ok: false, output, ...(outcome ? { outcome } : {}) };
    },
  };
}

async function captureJsonTurn(runtime: AgentRuntime, prompt: string) {
  const events: JsonEvent[] = [];
  const originalWrite = process.stdout.write;
  process.stdout.write = ((chunk: string | Uint8Array, _encoding?: BufferEncoding, callback?: (error?: Error | null) => void) => {
    const text = typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8');
    for (const line of text.split(/\r?\n/)) {
      if (!line.trim()) continue;
      try { events.push(JSON.parse(line) as JsonEvent); } catch { /* progress text is outside the JSON event stream */ }
    }
    callback?.();
    return true;
  }) as typeof process.stdout.write;
  try {
    const result = await runAgentTurn(runtime, prompt);
    return { result, events };
  } finally {
    process.stdout.write = originalWrite;
  }
}

async function runtimeFor(root: string, provider: Provider, tools: ToolRegistry): Promise<AgentRuntime> {
  const sessionDir = join(root, 'sessions');
  const sessions = new SessionStore(sessionDir);
  const session = await sessions.create({ provider: 'openai', model: 'recovery-fixture', workspaceRoot: root });
  return {
    config: {
      provider: 'openai',
      model: 'recovery-fixture',
      workspaceRoot: root,
      sessionDir,
      approval: 'auto',
      maxSteps: 8,
      json: true,
      noColor: true,
      quiet: true,
    },
    provider,
    tools,
    sessions,
    session,
    ui: new TerminalUI({ json: true, noColor: true, quiet: true }),
    toolScope: 'full',
  } as unknown as AgentRuntime;
}

function scriptedProvider(actions: AgentAction[], finalAnswer = 'recovery fixture complete'): Provider {
  let index = 0;
  return {
    name: 'openai',
    model: 'recovery-fixture',
    async complete(_request: ProviderRequest) {
      const action = actions[Math.min(index++, actions.length - 1)];
      return action?.type === 'message' ? { actions: [action] } : { actions: action ? [action] : [{ type: 'message', content: finalAnswer }] };
    },
  };
}

test('real runAgentTurn emits failure, route and resolved recovery events after switching tools', async () => {
  const root = await mkdtemp(join(tmpdir(), 'aicode-recovery-live-'));
  try {
    await writeFile(join(root, 'fixture.txt'), 'RECOVERY_READ_OK\n', 'utf8');
    const failed = failingTool('matrix_recovery_failure', 'temporary backend read failure');
    const provider = scriptedProvider([
      { type: 'tool', tool: failed.name, input: {}, callId: 'failure-1' },
      { type: 'tool', tool: 'read_file', input: { path: 'fixture.txt', maxBytes: 2000 }, callId: 'read-1' },
      { type: 'message', content: 'recovered through read_file' },
    ]);
    const runtime = await runtimeFor(root, provider, ToolRegistry.fromTools([failed, readFileTool]));
    const { result, events } = await captureJsonTurn(runtime, 'Read the fixture and recover if the first route fails.');

    assert.equal(result.ok, true, result.reason);
    assert.deepEqual(runtime.session.toolCalls.map(call => [call.tool, call.ok]), [
      [failed.name, false],
      ['read_file', true],
    ]);
    assert.match(runtime.session.toolCalls.at(-1)?.output ?? '', /RECOVERY_READ_OK/);

    const toolResults = events.filter(event => event.type === 'tool_result');
    const recovery = events.filter(event => event.type === 'tool_recovery');
    assert.equal(toolResults.length, 2);
    assert.equal(toolResults[0]?.ok, false);
    assert.equal(toolResults[1]?.ok, true);
    assert.deepEqual(recovery.map(event => event.phase), ['failure', 'route', 'resolved']);
    assert.equal(recovery[0]?.action, 'switch_route');
    assert.equal(recovery[0]?.tool, failed.name);
    assert.equal(recovery[1]?.previousTool, failed.name);
    assert.equal(recovery[1]?.nextTool, 'read_file');
    assert.equal(recovery[2]?.action, 'continue');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('real runAgentTurn stops a repeated blocked route and emits blocked recovery telemetry', async () => {
  const root = await mkdtemp(join(tmpdir(), 'aicode-recovery-blocked-live-'));
  try {
    const blocked = failingTool('matrix_recovery_blocked', 'blocked: shell route is not allowed', 'blocked');
    const provider = scriptedProvider([
      { type: 'tool', tool: blocked.name, input: {}, callId: 'blocked-1' },
      { type: 'tool', tool: blocked.name, input: {}, callId: 'blocked-2' },
    ]);
    const runtime = await runtimeFor(root, provider, ToolRegistry.fromTools([blocked]));
    const { result, events } = await captureJsonTurn(runtime, 'Use the blocked route and report when recovery is exhausted.');

    assert.equal(result.ok, false);
    assert.equal(result.hadTerminalFailure, true);
    const recovery = events.filter(event => event.type === 'tool_recovery');
    assert.deepEqual(recovery.map(event => event.phase), ['failure', 'route', 'blocked']);
    assert.equal(recovery.at(-1)?.action, 'stop');
    assert.equal(recovery.at(-1)?.terminal, true);
    assert.equal(recovery.at(-1)?.outcome, 'blocked');
    assert.equal(runtime.session.toolCalls.filter(call => call.tool === blocked.name).length, 2);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
