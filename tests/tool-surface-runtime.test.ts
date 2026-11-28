import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer, type ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { runAgentTurn } from '../src/agent/agent.js';
import { DEFAULT_NETWORK_ALLOWLIST } from '../src/config/config.js';
import type { AppConfig } from '../src/config/types.js';
import { createAnthropicProvider } from '../src/providers/anthropic.js';
import { createGeminiProvider } from '../src/providers/gemini.js';
import { createOpenAIProvider } from '../src/providers/openai.js';
import { createOpenAIResponsesProvider } from '../src/providers/openai-responses.js';
import type { Provider } from '../src/providers/types.js';
import { createAgentRuntime } from '../src/runtime/createRuntime.js';
import { runSubAgentBatch } from '../src/subagent/orchestrator.js';
import { ROOT_ONLY_TOOLS } from '../src/subagent/runner.js';
import { createDefaultToolRegistry } from '../src/tools/index.js';
import { ToolRegistry } from '../src/tools/registry.js';
import { MAX_PROVIDER_TOOLS, resolveToolScope } from '../src/tools/scope.js';
import type { ApprovalRequest } from '../src/tools/types.js';
import { configureNetworkProxy } from '../src/utils/net.js';

type Wire = Record<string, unknown>;
type Call = { name: string; input: Wire };
type Protocol = 'chat' | 'responses' | 'anthropic' | 'gemini';
const documentUrl = 'https://research.example.net/document';
const searchUrl = 'https://research.example.net/search';

function record(value: unknown): Wire { return value as Wire; }

function reply(response: ServerResponse, protocol: Protocol, index: number, call?: Call): void {
  const id = `surface_${index}`;
  let events: unknown[];
  if (protocol === 'chat') {
    events = [{ choices: [{ delta: call
      ? { tool_calls: [{ index: 0, id, type: 'function', function: { name: call.name, arguments: JSON.stringify(call.input) } }] }
      : { content: 'TASK_DONE: surface verified' } }] }];
  } else if (protocol === 'responses') {
    events = call ? [
      { type: 'response.output_item.added', output_index: 0, item: { type: 'function_call', id: `fc_${id}`, call_id: id, name: call.name, arguments: '' } },
      { type: 'response.function_call_arguments.done', item_id: `fc_${id}`, arguments: JSON.stringify(call.input) },
      { type: 'response.output_item.done', output_index: 0, item: { type: 'function_call', id: `fc_${id}`, call_id: id, name: call.name, arguments: JSON.stringify(call.input) } },
    ] : [{ type: 'response.output_text.delta', delta: 'TASK_DONE: surface verified' }];
    events.push({ type: 'response.completed', response: { id: `resp_${id}` } });
  } else if (protocol === 'anthropic') {
    events = call ? [
      { type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id, name: call.name } },
      { type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: JSON.stringify(call.input) } },
      { type: 'content_block_stop', index: 0 },
    ] : [{ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'TASK_DONE: surface verified' } }];
  } else {
    events = [{ candidates: [{ content: { role: 'model', parts: [call
      ? { functionCall: { name: call.name, args: call.input } }
      : { text: 'TASK_DONE: surface verified' }] }, finishReason: 'STOP' }] }];
  }
  response.writeHead(200, { 'content-type': 'text/event-stream' });
  response.end(events.map(event => `data: ${JSON.stringify(event)}\n\n`).join('') + 'data: [DONE]\n\n');
}

function provider(protocol: Protocol, baseUrl: string): Provider {
  const options = { apiKey: 'fixture-only', baseUrl, model: 'surface-fixture' };
  if (protocol === 'responses') return createOpenAIResponsesProvider(options);
  if (protocol === 'anthropic') return createAnthropicProvider(options);
  if (protocol === 'gemini') return createGeminiProvider(options);
  return createOpenAIProvider(options);
}

// Only the transport is redirected. The registered web tools validate, pass
// policy, issue HTTP, parse the real response, and return their actual result.
async function withHttpFixture(run: (fixture: {
  baseUrl: string; hits: string[];
  respond: (handler: (body: Wire, response: ServerResponse) => void) => void;
}) => Promise<void>): Promise<void> {
  const originalFetch = globalThis.fetch;
  const proxyNames = ['HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'http_proxy', 'https_proxy', 'all_proxy'];
  const saved = proxyNames.map(name => [name, process.env[name]] as const);
  proxyNames.forEach(name => { delete process.env[name]; });
  configureNetworkProxy(null);
  const hits: string[] = [];
  let handler: (body: Wire, response: ServerResponse) => void = () => { throw new Error('Unexpected model request'); };
  const server = createServer(async (request, response) => {
    try {
      const path = new URL(request.url ?? '/', 'http://fixture').pathname;
      if (request.method === 'POST') {
        let body = '';
        for await (const chunk of request) body += String(chunk);
        handler(JSON.parse(body) as Wire, response);
      } else {
        hits.push(path);
        if (path === '/search') {
          response.writeHead(200, { 'content-type': 'application/rss+xml' });
          response.end(`<rss><channel><item><title>SURFACE_RESULT</title><link>${documentUrl}</link><description>Surface evidence</description></item></channel></rss>`);
        } else {
          response.writeHead(200, { 'content-type': 'text/html' });
          response.end('<html><body>SURFACE_DOCUMENT</body></html>');
        }
      }
    } catch (error) {
      response.writeHead(500);
      response.end(String(error));
    }
  });
  await new Promise<void>(resolve => { server.listen(0, '127.0.0.1', resolve); });
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const baseUrl = `http://127.0.0.1:${address.port}`;
  globalThis.fetch = async (input, init) => {
    const url = new URL(String(input));
    return originalFetch(url.protocol === 'https:' ? `${baseUrl}${url.pathname}${url.search}` : input, init);
  };
  try { await run({ baseUrl, hits, respond: callback => { handler = callback; } }); }
  finally {
    globalThis.fetch = originalFetch;
    for (const [name, value] of saved) {
      if (value === undefined) delete process.env[name]; else process.env[name] = value;
    }
    server.closeAllConnections();
    await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  }
}

async function withRuntime(patch: Partial<AppConfig>, run: (created: Awaited<ReturnType<typeof createAgentRuntime>>, root: string) => Promise<void>): Promise<void> {
  const root = await mkdtemp(join(tmpdir(), 'yoy-tool-surface-'));
  const created = await createAgentRuntime({
    provider: 'mock', model: 'mock-code-agent-v1', workspaceRoot: root, sessionDir: join(root, 'sessions'),
    approval: 'auto', network: { enabled: true, allowlist: DEFAULT_NETWORK_ALLOWLIST },
    quiet: true, noBanner: true, dispatch: false, maxSteps: 6, toolScope: 'full', ...patch,
  });
  try { await run(created, root); }
  finally { await created.close(); await rm(root, { recursive: true, force: true }); }
}

for (const effort of ['high', 'max'] as const) {
  test(`terminal does not override ${effort} scope`, () => {
    assert.equal(resolveToolScope({ requested: 'auto', prompt: '在 terminal 中查看项目', reasoningEffort: effort, shouldUseTaskBoard: false }), 'full');
  });
}
test('terminal does not override task-board scope', () => {
  assert.equal(resolveToolScope({ requested: 'auto', prompt: '在 terminal 中查看项目', reasoningEffort: 'off', shouldUseTaskBoard: true }), 'full');
  assert.equal(resolveToolScope({ requested: 'compact', prompt: '在 terminal 中查看项目', reasoningEffort: 'max', shouldUseTaskBoard: true }), 'compact');
});

test('auto terminal scope sends and executes the full-only dry-run tool over SSE', async t => {
  await withHttpFixture(async fixture => {
    await withRuntime({ toolScope: 'auto', reasoningEffort: 'high', approval: 'ask' }, async (created, root) => {
      await writeFile(join(root, 'proof.txt'), 'one\n');
      const bodies: Wire[] = [];
      const patch = 'diff --git a/proof.txt b/proof.txt\n--- a/proof.txt\n+++ b/proof.txt\n@@ -1 +1 @@\n-one\n+two';
      fixture.respond((body, response) => {
        bodies.push(body);
        const names = (body.tools as Wire[]).map(tool => record(tool.function).name);
        const call = bodies.length === 1 ? { name: 'search_text', input: { query: 'one', path: 'proof.txt' } }
          : bodies.length === 2 && names.includes('apply_unified_diff') ? { name: 'apply_unified_diff', input: { patch, dryRun: true, atomic: true } }
          : undefined;
        reply(response, 'chat', bodies.length, call);
      });
      created.runtime.provider = provider('chat', fixture.baseUrl);
      created.runtime.confirm = async () => true;
      created.runtime.toolFilter = tool => ['search_text', 'apply_unified_diff'].includes(tool.name);
      const result = await runAgentTurn(created.runtime, '1. 在 terminal 检索仓库证据 2. 应用 unified diff 的 dryRun 预览 3. 汇报验证');
      t.diagnostic(JSON.stringify({ scope: created.runtime.resolvedToolScope, calls: created.runtime.session.toolCalls.map(call => ({ tool: call.tool, ok: call.ok, output: call.output })) }));
      assert.equal(result.ok, true, result.reason);
      assert.equal(created.runtime.resolvedToolScope, 'full');
      assert.deepEqual(created.runtime.session.toolCalls.map(call => [call.tool, call.ok]), [['search_text', true], ['apply_unified_diff', true]]);
      assert.match(JSON.stringify(bodies.at(-1)), /proof\.txt/);
      assert.equal(await readFile(join(root, 'proof.txt'), 'utf8'), 'one\n');
    });
  });
});

for (const name of ['fetch_url', 'web_search']) {
  for (const approval of ['auto', 'ask'] as const) {
    test(`${name} alias uses canonical network authority in ${approval} and retains audit identity`, async t => {
      await withHttpFixture(async fixture => {
        await withRuntime({}, async (_created, root) => {
          const original = createDefaultToolRegistry().get(name)!;
          const alias = `surface_${name}`;
          const registry = ToolRegistry.fromTools([{ ...original, aliases: [alias] }]);
          const input = name === 'fetch_url' ? { url: documentUrl } : { query: 'surface', url: searchUrl, limit: 1 };
          const confirmations: ApprovalRequest[] = [];
          const hooks: string[] = [];
          const context = {
            workspaceRoot: root, approval, networkAllowlist: DEFAULT_NETWORK_ALLOWLIST,
            confirm: async (_message: string, request?: ApprovalRequest) => { if (request) confirmations.push(request); return true; },
            hooks: {
              beforeTool: async (event: { tool: string }) => { hooks.push(event.tool); },
              afterTool: async () => {},
              onError: async () => {},
            },
          };
          const canonical = await registry.execute(name, input, context);
          const beforeAlias = fixture.hits.length;
          const result = await registry.execute(alias, input, context);
          t.diagnostic(JSON.stringify({ canonical: { ok: canonical.ok, output: canonical.output }, alias: { ok: result.ok, output: result.output }, hits: fixture.hits, confirmations: confirmations.map(request => request.tool), hooks }));
          assert.equal(canonical.ok, true, canonical.output);
          assert.equal(result.ok, true, result.output);
          assert.equal(fixture.hits.length, beforeAlias + 1, 'the alias must execute actual HTTP once');
          assert.match(result.output, name === 'fetch_url' ? /SURFACE_DOCUMENT/ : /SURFACE_RESULT/);
          assert.deepEqual(hooks, [name, alias]);
          if (approval === 'ask') {
            assert.deepEqual(confirmations.map(request => request.tool), [name, alias]);
            assert.match(confirmations.at(-1)!.message, new RegExp(alias));
          }
          assert.deepEqual(registry.specs().map(spec => spec.name), [name], 'only canonical schemas are advertised');
        });
      });
    });
  }
}

for (const protocol of ['chat', 'responses', 'anthropic', 'gemini'] as const) {
  test(`${protocol} runAgentTurn advertises and actually executes search, fetch and a built-in`, async t => {
    await withHttpFixture(async fixture => {
      await withRuntime({ toolScope: 'compact' }, async created => {
        const calls: Call[] = [
          { name: 'web_search', input: { query: 'surface', url: searchUrl, limit: 1 } },
          { name: 'fetch_url', input: { url: documentUrl } },
          { name: 'calculate', input: { expression: '20 + 22' } },
        ];
        const bodies: Wire[] = [];
        fixture.respond((body, response) => { bodies.push(body); reply(response, protocol, bodies.length, calls[bodies.length - 1]); });
        created.runtime.provider = provider(protocol, fixture.baseUrl);
        const result = await runAgentTurn(created.runtime, '读取公开网页并计算');
        t.diagnostic(JSON.stringify({ protocol, requests: bodies.length, http: fixture.hits, tools: created.runtime.session.toolCalls.map(call => ({ tool: call.tool, ok: call.ok, output: call.output })) }));
        assert.equal(result.ok, true, result.reason);
        assert.equal(bodies.length, 4);
        const specs = protocol === 'gemini' ? record((bodies[0]!.tools as Wire[])[0]).functionDeclarations as Wire[] : bodies[0]!.tools as Wire[];
        const names = specs.map(spec => protocol === 'chat' ? record(spec.function).name : spec.name);
        for (const call of calls) assert.ok(names.includes(call.name), `${call.name} absent from ${protocol} wire`);
        assert.ok(names.length <= MAX_PROVIDER_TOOLS);
        assert.deepEqual(created.runtime.session.toolCalls.map(call => [call.tool, call.ok]), calls.map(call => [call.name, true]));
        for (const [index, marker] of ['SURFACE_RESULT', 'SURFACE_DOCUMENT', '42'].entries()) {
          assert.ok(JSON.stringify(bodies[index + 1]).includes(marker), `actual output ${marker} missing from next ${protocol} request`);
        }
        assert.deepEqual(fixture.hits, ['/search', '/document']);
      });
    });
  });
}

test('dynamic registration reaches a general child while role filters and root-only boundaries hold', async t => {
  await withRuntime({ toolScope: 'full' }, async (created, root) => {
    await writeFile(join(root, 'dynamic.txt'), 'DYNAMIC_SURFACE_EVIDENCE');
    const read = createDefaultToolRegistry().get('read_file')!;
    created.runtime.allTools!.register({ ...read, name: 'mcp_surface_read', description: 'Read a real fixture file' });
    created.runtime.toolFilter = tool => ['read_file', 'mcp_surface_read', 'web_search', 'fetch_url', 'spawn_subagent'].includes(tool.name);
    const received: Array<{ child: boolean; names: string[] }> = [];
    created.runtime.provider = {
      name: 'mock', model: 'mock-code-agent-v1', async complete(request) {
        const child = request.messages.some(message => message.content.includes('SURFACE_CHILD'));
        const names = request.tools.map(tool => tool.name);
        received.push({ child, names });
        if (child && !request.messages.some(message => message.role === 'tool')) {
          return { actions: [{ type: 'tool', tool: 'mcp_surface_read', input: { path: 'dynamic.txt' } }] };
        }
        if (child) assert.ok(request.messages.some(message => message.role === 'tool' && message.content.includes('DYNAMIC_SURFACE_EVIDENCE')));
        return { actions: [{ type: 'message', content: 'TASK_DONE: surface verified' }] };
      },
    };
    await runAgentTurn(created.runtime, 'SURFACE_PARENT');
    const results = await runSubAgentBatch({ subagents: [{ id: 'general', expert: 'general', goal: 'SURFACE_CHILD', maxSteps: 3 }] }, created.runtime);
    t.diagnostic(JSON.stringify({ parentCount: received[0]!.names.length, children: received.filter(item => item.child).map(item => ({ count: item.names.length, dynamic: item.names.includes('mcp_surface_read'), web: item.names.includes('web_search') })), result: results[0] }));
    assert.equal(results[0]!.ok, true);
    assert.ok(received[0]!.names.includes('mcp_surface_read'));
    for (const request of received.filter(item => item.child)) {
      assert.ok(request.names.includes('mcp_surface_read'));
      assert.ok(request.names.includes('web_search'));
      assert.ok(request.names.includes('fetch_url'));
      for (const name of ROOT_ONLY_TOOLS) assert.ok(!request.names.includes(name));
      assert.ok(request.names.length <= MAX_PROVIDER_TOOLS);
    }
    assert.ok(received.filter(item => item.child).length >= 2);
    created.runtime.provider = { name: 'mock', model: 'mock-code-agent-v1', async complete(request) {
      const names = request.tools.map(tool => tool.name);
      assert.ok(!names.includes('web_search'));
      assert.ok(!names.includes('fetch_url'));
      return { actions: [{ type: 'message', content: 'TASK_DONE: reader role checked' }] };
    } };
    const reader = await runSubAgentBatch({ subagents: [{ id: 'reader', expert: 'code_search', goal: 'SURFACE_READER', maxSteps: 1 }] }, created.runtime);
    assert.equal(reader[0]!.ok, true);
  });
});
