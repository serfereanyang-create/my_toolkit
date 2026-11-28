import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createOpenAIProvider } from '../src/providers/openai.js';
import { createAnthropicProvider } from '../src/providers/anthropic.js';
import { createGeminiProvider } from '../src/providers/gemini.js';
import { parseOpenAIToolCalls, parseAnthropicContentBlocks } from '../src/providers/protocol.js';
import type { ProviderRequest } from '../src/providers/types.js';

const request: ProviderRequest = {
  messages: [{ role: 'user', content: 'Inspect both files', createdAt: new Date().toISOString() }],
  tools: [{ name: 'read_file', description: 'Read a file', inputHint: '{ path: string }', risk: 'read' }],
  workspaceRoot: process.cwd(),
};
const calls = ['call-left', 'call-right'];
const expected = calls.map(callId => ({ type: 'tool', tool: 'read_file', input: { path: 'same.txt' }, callId }));

test('native chat and Anthropic parsers preserve distinct IDs on otherwise identical actions', () => {
  assert.deepEqual(parseOpenAIToolCalls({ tool_calls: calls.map(id => ({ id, function: { name: 'read_file', arguments: '{"path":"same.txt"}' } })) }), expected);
  assert.deepEqual(parseAnthropicContentBlocks(calls.map(id => ({ type: 'tool_use', id, name: 'read_file', input: { path: 'same.txt' } }))), expected);
});

for (const vendor of ['openai', 'anthropic', 'gemini'] as const) {
  for (const transport of ['sse', 'json'] as const) {
    test(`${vendor} ${transport} preserves native tool call identity through provider completion`, async () => {
      const originalFetch = globalThis.fetch;
      const config = { apiKey: 'fixture-only', baseUrl: 'https://identity.test/v1', model: 'fixture' };
      globalThis.fetch = async () => {
        let body: unknown;
        let lines: unknown[] = [];
        if (vendor === 'openai') {
          const tool_calls = calls.map(id => ({ id, type: 'function', function: { name: 'read_file', arguments: '{"path":"same.txt"}' } }));
          body = { choices: [{ message: { tool_calls } }] };
          lines = tool_calls.flatMap((call, index) => [
            { choices: [{ delta: { tool_calls: [{ ...call, index, function: { name: call.function.name, arguments: '{"path":' } }] } }] },
            { choices: [{ delta: { tool_calls: [{ index, function: { arguments: '"same.txt"}' } }] } }] },
          ]);
        } else if (vendor === 'anthropic') {
          body = { content: calls.map(id => ({ type: 'tool_use', id, name: 'read_file', input: { path: 'same.txt' } })) };
          lines = calls.flatMap((id, index) => [
            { type: 'content_block_start', index, content_block: { type: 'tool_use', id, name: 'read_file' } },
            { type: 'content_block_delta', index, delta: { type: 'input_json_delta', partial_json: '{"path":"same.txt"}' } },
            { type: 'content_block_stop', index },
          ]);
        } else {
          body = { candidates: [{ content: { parts: calls.map(id => ({ functionCall: { id, name: 'read_file', args: { path: 'same.txt' } } })) } }] };
          lines = [body];
        }
        return transport === 'json' ? new Response(JSON.stringify(body), { headers: { 'content-type': 'application/json' } })
          : new Response(lines.map(line => `data: ${JSON.stringify(line)}\n\n`).join('') + 'data: [DONE]\n\n', { headers: { 'content-type': 'text/event-stream' } });
      };
      try {
        const provider = vendor === 'openai' ? createOpenAIProvider(config)
          : vendor === 'anthropic' ? createAnthropicProvider(config) : createGeminiProvider(config);
        const result = await provider.complete(request);
        assert.deepEqual(result.actions, expected);
      } finally { globalThis.fetch = originalFetch; }
    });
  }
}
