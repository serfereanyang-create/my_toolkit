import assert from 'node:assert/strict';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { test } from 'node:test';
import { normalizeMcpConfig } from '../src/mcp/config.js';
import { createMcpHttpClient } from '../src/mcp/httpClient.js';

async function withServer(handler: (request: IncomingMessage, response: ServerResponse, body: string) => void | Promise<void>, run: (url: string) => Promise<void>) {
  const server = createServer(async (request, response) => {
    let body = '';
    request.setEncoding('utf8');
    for await (const chunk of request) body += chunk;
    await handler(request, response, body);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address() as AddressInfo;
  try {
    await run(`http://127.0.0.1:${address.port}/mcp`);
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

function responseJson(response: ServerResponse, value: Record<string, unknown>) {
  const body = JSON.stringify({ jsonrpc: '2.0', ...value });
  response.writeHead(200, { 'content-type': 'application/json', 'mcp-session-id': 'test-session' });
  response.end(body);
}

test('MCP config accepts streamable HTTP and rejects plaintext authorization headers', () => {
  const config = normalizeMcpConfig({
    servers: {
      remote: {
        transport: 'streamable-http',
        url: 'https://mcp.example.test/mcp',
        authEnv: 'MCP_TOKEN',
        headers: { 'X-Org': 'demo' },
      },
    },
  });
  assert.deepEqual(config.servers[0], {
    name: 'remote',
    transport: 'streamable-http',
    url: 'https://mcp.example.test/mcp',
    authEnv: 'MCP_TOKEN',
    headers: { 'X-Org': 'demo' },
    enabled: true,
  });
  assert.throws(() => normalizeMcpConfig({ servers: { bad: { transport: 'streamable-http', url: 'https://mcp.example.test', headers: { Authorization: 'Bearer secret' } } } }), /authEnv/);
});

test('streamable HTTP MCP initializes, lists tools, sends auth, and parses split SSE', async () => {
  const previous = process.env.MCP_HTTP_TEST_TOKEN;
  process.env.MCP_HTTP_TEST_TOKEN = 'secret-token';
  const requests: Array<{ method: string; authorization?: string; body: Record<string, unknown> }> = [];
  try {
    await withServer(async (request, response, body) => {
      const parsed = JSON.parse(body) as Record<string, unknown>;
      requests.push({ method: String(parsed.method), authorization: request.headers.authorization, body: parsed });
      if (parsed.method === 'initialize') return responseJson(response, { id: parsed.id, result: { capabilities: {} } });
      if (parsed.method === 'notifications/initialized') { response.writeHead(202); response.end(); return; }
      if (parsed.method === 'tools/list') return responseJson(response, { id: parsed.id, result: { tools: [{ name: 'echo', inputSchema: { type: 'object' } }] } });
      if (parsed.method === 'tools/call') {
        const payload = JSON.stringify({ jsonrpc: '2.0', id: parsed.id, result: { content: [{ type: 'text', text: 'echo:hi' }] } });
        response.writeHead(200, { 'content-type': 'text/event-stream', 'mcp-session-id': 'test-session' });
        response.write('data: ' + payload.slice(0, 10) + '\n');
        setTimeout(() => { response.end('data: ' + payload.slice(10) + '\n\n'); }, 5);
        return;
      }
      responseJson(response, { id: parsed.id, result: {} });
    }, async (url) => {
      const client = createMcpHttpClient({
        workspaceRoot: process.cwd(),
        allowLocalhost: true,
        server: { name: 'remote', transport: 'streamable-http', url, headers: { 'X-Org': 'demo' }, authEnv: 'MCP_HTTP_TEST_TOKEN', enabled: true },
      });
      await client.connect();
      assert.deepEqual(client.getTools().map((tool) => tool.name), ['echo']);
      const result = await client.callTool('echo', { text: 'hi' });
      assert.equal(result.content?.[0]?.text, 'echo:hi');
      assert.equal(client.isConnected(), true);
      await client.close();
    });
  } finally {
    if (previous === undefined) delete process.env.MCP_HTTP_TEST_TOKEN;
    else process.env.MCP_HTTP_TEST_TOKEN = previous;
  }
  assert.ok(requests.some((item) => item.method === 'initialize' && item.authorization === 'Bearer secret-token'));
  assert.ok(requests.some((item) => item.method === 'tools/call'));
});

test('streamable HTTP MCP aborts a timed-out call and close aborts an in-flight call', async () => {
  await withServer(async (request, response, body) => {
    const parsed = JSON.parse(body) as Record<string, unknown>;
    if (parsed.method === 'initialize') return responseJson(response, { id: parsed.id, result: { capabilities: {} } });
    if (parsed.method === 'notifications/initialized') { response.writeHead(202); response.end(); return; }
    if (parsed.method === 'tools/list') return responseJson(response, { id: parsed.id, result: { tools: [] } });
    // Keep tools/call open until the client aborts or the test server closes.
    request.on('close', () => undefined);
  }, async (url) => {
    const client = createMcpHttpClient({
      workspaceRoot: process.cwd(),
      allowLocalhost: true,
      server: { name: 'slow', transport: 'streamable-http', url, headers: {}, enabled: true },
      callTimeoutMs: 40,
    });
    await client.connect();
    await assert.rejects(() => client.callTool('slow', {}, 40), /timed out/);
    const pending = client.callTool('slow', {}, 5_000);
    await new Promise((resolve) => setTimeout(resolve, 10));
    await client.close();
    await assert.rejects(() => pending, /closed|aborted/i);
  });
});

test('remote MCP refuses loopback URLs unless an isolated test override is enabled', async () => {
  const client = createMcpHttpClient({
    workspaceRoot: process.cwd(),
    server: { name: 'blocked', transport: 'streamable-http', url: 'http://127.0.0.1:9/mcp', headers: {}, enabled: true },
  });
  await assert.rejects(() => client.connect(), /loopback|private|metadata/i);
});
