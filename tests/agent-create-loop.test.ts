import assert from 'node:assert/strict';
import { access, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { runAgentTurn, type AgentRuntime } from '../src/agent/agent.js';
import { SessionStore } from '../src/session/store.js';
import { createDefaultToolRegistry } from '../src/tools/index.js';
import { ToolRegistry } from '../src/tools/registry.js';
import type { ToolDefinition } from '../src/tools/types.js';
import { TerminalUI } from '../src/ui/terminal.js';
import type { Provider, ProviderRequest } from '../src/providers/types.js';

test('parallelSafe read actions run concurrently but append records in action order', async () => {
  const root = await mkdtemp(join(tmpdir(), 'aicode-parallel-read-'));
  const sessionDir = join(root, 'sessions');
  let active = 0;
  let maxActive = 0;
  const executionOrder: string[] = [];
  const makeTool = (name: string, parallelSafe?: boolean): ToolDefinition<{ id: string }> => ({
    name,
    description: name,
    inputHint: '{}',
    risk: 'read',
    parallelSafe,
    validate(input) {
      if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('expected object');
      return input as { id: string };
    },
    async execute(input) {
      active += 1;
      maxActive = Math.max(maxActive, active);
      await new Promise((resolve) => setTimeout(resolve, input.id === 'first' ? 25 : 5));
      active -= 1;
      executionOrder.push(input.id);
      return { ok: true, output: input.id };
    },
  });
  const provider: Provider = {
    name: 'openai',
    model: 'test-model',
    async complete() {
      return {
        actions: [
          { type: 'tool', tool: 'safe_read_a', input: { id: 'first' }, callId: 'call-first' },
          { type: 'tool', tool: 'safe_read_b', input: { id: 'second' }, callId: 'call-second' },
          { type: 'tool', tool: 'unsafe_read', input: { id: 'third' }, callId: 'call-third' },
        ],
      };
    },
  };

  try {
    const sessions = new SessionStore(sessionDir);
    const session = await sessions.create({ provider: 'openai', model: 'test-model', workspaceRoot: root });
    const tools = ToolRegistry.fromTools([
      makeTool('safe_read_a', true),
      makeTool('safe_read_b', true),
      makeTool('unsafe_read'),
    ]);
    const result = await runAgentTurn({
      config: {
        provider: 'openai', model: 'test-model', approval: 'auto', workspaceRoot: root, sessionDir,
        maxSteps: 1, noBanner: true, quiet: true,
        toolScope: 'full',      },
      provider,
      tools,
      sessions,
      session,
      ui: new TerminalUI({ quiet: true }),
    }, 'inspect files');

    assert.equal(result.ok, false);
    assert.equal(maxActive, 2);
    assert.deepEqual(executionOrder.slice(0, 2).sort(), ['first', 'second']);
    assert.deepEqual(session.toolCalls.map((call) => call.tool), ['safe_read_a', 'safe_read_b', 'unsafe_read']);
    assert.deepEqual(session.toolCalls.map((call) => call.providerCallId), ['call-first', 'call-second', 'call-third']);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('beginner mode replaces a generic meta final with a conclusion card', async () => {
  const root = await mkdtemp(join(tmpdir(), 'aicode-beginner-card-'));
  const sessionDir = join(root, 'sessions');
  let calls = 0;
  const provider: Provider = {
    name: 'openai',
    model: 'test-model',
    async complete() {
      calls += 1;
      if (calls === 1) return { actions: [{ type: 'tool', tool: 'read_probe', input: {} }] };
      return { actions: [{ type: 'message', content: 'Done. I translated the natural-language request into 1 tool call(s).' }] };
    },
  };
  const tool: ToolDefinition<Record<string, never>> = {
    name: 'read_probe',
    description: 'probe',
    inputHint: '{}',
    risk: 'read',
    validate: () => ({}),
    async execute() { return { ok: true, output: 'workspace has package.json' }; },
  };
  try {
    const sessions = new SessionStore(sessionDir);
    const session = await sessions.create({ provider: 'openai', model: 'test-model', workspaceRoot: root });
    const result = await runAgentTurn({
      config: { provider: 'openai', model: 'test-model', approval: 'ask', workspaceRoot: root, sessionDir, profile: 'beginner', maxSteps: 4, noBanner: true, quiet: true },
      provider,
      tools: ToolRegistry.fromTools([tool]),
      sessions,
      session,
      ui: new TerminalUI({ quiet: true }),
    }, '查看环境');
    assert.equal(result.ok, true);
    assert.match(result.finalAnswer ?? '', /结论：/);
    assert.match(result.finalAnswer ?? '', /数据：workspace has package\.json/);
    assert.match(result.finalAnswer ?? '', /下一步：/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
test('create_docx success waits for the model final without re-calling the tool', async () => {
  const root = await mkdtemp(join(tmpdir(), 'aicode-docx-loop-'));
  const sessionDir = join(root, 'sessions');
  const fileName = `loop-once-${Date.now()}.docx`;
  const documentPath = join(root, fileName);
  let providerTurns = 0;

  const provider: Provider = {
    name: 'openai',
    model: 'test-model',
    async complete(_request: ProviderRequest) {
      providerTurns += 1;
      if (providerTurns > 1) {
        return { actions: [{ type: 'message', content: 'Word 文档已完成。' }] };
      }
      return {
        actions: [
          {
            type: 'tool',
            tool: 'create_docx',
            input: {
              path: documentPath,
              title: 'once',
              body: 'should only create once',
            },
          },
        ],
      };
    },
  };

  try {
    const sessions = new SessionStore(sessionDir);
    const session = await sessions.create({
      provider: 'openai',
      model: 'test-model',
      workspaceRoot: root,
    });
    const runtime: AgentRuntime = {
      config: {
        provider: 'openai',
        model: 'test-model',
        approval: 'auto',
        workspaceRoot: root,
        sessionDir,
        maxSteps: 8,
        noBanner: true,
        quiet: true,
      },
      provider,
      tools: createDefaultToolRegistry(),
      sessions,
      session,
      ui: new TerminalUI({ quiet: true }),
      locale: 'zh',
    };

    const result = await runAgentTurn(runtime, '创建工作区内的 Word 测试文档并确认结果');
    assert.equal(result.ok, true);
    assert.equal(providerTurns, 2);
    assert.equal(session.toolCalls.filter((call) => call.tool === 'create_docx').length, 1);
    assert.match(result.finalAnswer ?? '', /已完成|Created Word document|Word 文档/);

    await access(documentPath);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('duplicate create_docx with identical input is skipped after success', async () => {
  const root = await mkdtemp(join(tmpdir(), 'aicode-docx-dup-'));
  const sessionDir = join(root, 'sessions');
  const fileName = `loop-dup-${Date.now()}.docx`;
  const documentPath = join(root, fileName);
  let providerTurns = 0;

  const provider: Provider = {
    name: 'openai',
    model: 'test-model',
    async complete() {
      providerTurns += 1;
      if (providerTurns === 1) {
        return {
          actions: [
            {
              type: 'tool',
              tool: 'create_docx',
              input: { path: documentPath, title: 'a', body: '1' },
            },
            {
              type: 'tool',
              tool: 'create_docx',
              input: { path: documentPath, title: 'a', body: '1' },
            },
          ],
        };
      }
      return { actions: [{ type: 'message', content: 'Word 文档已完成。' }] };
    },
  };

  try {
    const sessions = new SessionStore(sessionDir);
    const session = await sessions.create({
      provider: 'openai',
      model: 'test-model',
      workspaceRoot: root,
    });
    const result = await runAgentTurn(
      {
        config: {
          provider: 'openai',
          model: 'test-model',
          approval: 'auto',
          workspaceRoot: root,
          sessionDir,
          maxSteps: 6,
          noBanner: true,
          quiet: true,
        },
        provider,
        tools: createDefaultToolRegistry(),
        sessions,
        session,
        ui: new TerminalUI({ quiet: true }),
        locale: 'zh',
      },
      '创建 word',
    );
    assert.equal(result.ok, true);
    assert.equal(providerTurns, 2);
    // Only one real execution; second action skipped as duplicate.
    assert.equal(session.toolCalls.filter((call) => call.tool === 'create_docx' && call.ok).length, 1);
    await access(documentPath);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
