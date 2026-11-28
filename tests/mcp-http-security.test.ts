import assert from 'node:assert/strict';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { test } from 'node:test';
import { createMcpHttpClient, isPrivateAddress } from '../src/mcp/httpClient.js';

async function withServer(
  handler: (request: IncomingMessage, response: ServerResponse, body: string) => void | Promise<void>,
  run: (url: string) => Promise<void>,
) {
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

function client(url: string) {
  return createMcpHttpClient({
    workspaceRoot: process.cwd(),
    allowLocalhost: true,
    server: { name: 'probe', transport: 'streamable-http', url, headers: {}, enabled: true },
  });
}

/*
 * Regression table for the 2026-11-05 MCP audit (agents/04-mcp-http.md).
 * Each case was reproduced against the pre-fix client.
 */

test('SSRF guard blocks every reserved range, not just the classic private blocks', () => {
  const blocked = [
    '10.0.0.1', '127.0.0.1', '169.254.169.254', '172.16.0.1', '192.168.1.1',
    '100.64.0.1', '100.100.100.200', '198.18.0.1', '198.19.255.255', '192.0.0.1',
    '192.0.2.1', '224.0.0.1', '240.0.0.1', '255.255.255.255',
    '::', '::1', 'fc00::1', 'fd12::1', 'fe80::1', 'fec0::1', 'ff02::1',
    '64:ff9b::7f00:1', '2002:7f00:1::', '2001::1', '2001:db8::1',
    '::ffff:127.0.0.1', '::ffff:10.0.0.1',
  ];
  for (const address of blocked) assert.equal(isPrivateAddress(address), true, `${address} must be blocked`);
  for (const address of ['8.8.8.8', '1.1.1.1', '100.128.0.1', '2606:4700:4700::1111']) {
    assert.equal(isPrivateAddress(address), false, `${address} must be allowed`);
  }
});

test('a notification before the response does not break the SSE stream', async () => {
  await withServer(async (request, response, body) => {
    const parsed = JSON.parse(body) as Record<string, unknown>;
    if (parsed.method === 'initialize') {
      const payload = JSON.stringify({ jsonrpc: '2.0', id: parsed.id, result: { capabilities: {} } });
      response.writeHead(200, { 'content-type': 'text/event-stream', 'mcp-session-id': 's1' });
      response.write(`data: ${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/progress', params: { progress: 1 } })}\n\n`);
      response.end(`data: ${payload}\n\n`);
      return;
    }
    if (parsed.method === 'notifications/initialized') { response.writeHead(202); response.end(); return; }
    if (parsed.method === 'tools/list') return responseJson(response, { id: parsed.id, result: { tools: [] } });
    responseJson(response, { id: parsed.id, result: {} });
  }, async (url) => {
    const instance = client(url);
    await instance.connect();
    assert.equal(instance.isConnected(), true);
    await instance.close();
  });
});

test('an SSE event without the terminating blank line still resolves', async () => {
  await withServer(async (request, response, body) => {
    const parsed = JSON.parse(body) as Record<string, unknown>;
    if (parsed.method === 'initialize') {
      const payload = JSON.stringify({ jsonrpc: '2.0', id: parsed.id, result: { capabilities: {} } });
      response.writeHead(200, { 'content-type': 'text/event-stream', 'mcp-session-id': 's1' });
      response.end(`data: ${payload}`);
      return;
    }
    if (parsed.method === 'notifications/initialized') { response.writeHead(202); response.end(); return; }
    responseJson(response, { id: parsed.id, result: { tools: [] } });
  }, async (url) => {
    const instance = client(url);
    await instance.connect();
    assert.equal(instance.isConnected(), true);
    await instance.close();
  });
});

test('202 to a request that needs a result is a failure, not an empty success', async () => {
  await withServer(async (request, response, body) => {
    const parsed = JSON.parse(body) as Record<string, unknown>;
    if (parsed.method === 'initialize') { response.writeHead(202); response.end(); return; }
    responseJson(response, { id: parsed.id, result: {} });
  }, async (url) => {
    await assert.rejects(() => client(url).connect(), /202|requires a result/i);
  });
});

test('a session id on an error response is not adopted', async () => {
  const seen: Array<string | undefined> = [];
  await withServer(async (request, response, body) => {
    const parsed = JSON.parse(body) as Record<string, unknown>;
    seen.push(request.headers['mcp-session-id'] as string | undefined);
    if (parsed.method === 'initialize') return responseJson(response, { id: parsed.id, result: { capabilities: {} } });
    if (parsed.method === 'notifications/initialized') { response.writeHead(202); response.end(); return; }
    if (parsed.method === 'tools/list') return responseJson(response, { id: parsed.id, result: { tools: [] } });
    if (parsed.method === 'tools/call') {
      response.writeHead(302, { location: 'http://evil.test/mcp', 'mcp-session-id': 'poisoned' });
      response.end();
      return;
    }
    responseJson(response, { id: parsed.id, result: {} });
  }, async (url) => {
    const instance = client(url);
    await instance.connect();
    await assert.rejects(() => instance.callTool('x', {}), /redirect refused/);
    await assert.rejects(() => instance.callTool('x', {}), /redirect refused/);
    assert.equal(seen.includes('poisoned'), false, 'a redirect header must never become the session id');
    await instance.close();
  });
});

test('a repeated tools/list cursor stops instead of looping forever', async () => {
  await withServer(async (request, response, body) => {
    const parsed = JSON.parse(body) as Record<string, unknown>;
    if (parsed.method === 'initialize') return responseJson(response, { id: parsed.id, result: { capabilities: {} } });
    if (parsed.method === 'notifications/initialized') { response.writeHead(202); response.end(); return; }
    if (parsed.method === 'tools/list') return responseJson(response, { id: parsed.id, result: { tools: [], nextCursor: 'same' } });
    responseJson(response, { id: parsed.id, result: {} });
  }, async (url) => {
    await assert.rejects(() => client(url).connect(), /repeated a cursor/);
  });
});

test('a 404 on an established session re-initializes once and retries', async () => {
  let initialized = 0;
  let calls = 0;
  const seenSessions: Array<string | undefined> = [];
  await withServer(async (request, response, body) => {
    const parsed = JSON.parse(body) as Record<string, unknown>;
    seenSessions.push(request.headers['mcp-session-id'] as string | undefined);
    if (parsed.method === 'initialize') {
      initialized += 1;
      return responseJson(response, { id: parsed.id, result: { capabilities: {} } });
    }
    if (parsed.method === 'notifications/initialized') { response.writeHead(202); response.end(); return; }
    if (parsed.method === 'tools/list') return responseJson(response, { id: parsed.id, result: { tools: [] } });
    if (parsed.method === 'tools/call') {
      calls += 1;
      if (calls === 1) { response.writeHead(404, { 'mcp-session-id': 'stale' }); response.end('gone'); return; }
      return responseJson(response, { id: parsed.id, result: { content: [{ type: 'text', text: 'ok' }] } });
    }
    responseJson(response, { id: parsed.id, result: {} });
  }, async (url) => {
    const instance = client(url);
    await instance.connect();
    const result = await instance.callTool('x', {});
    assert.equal(result.content?.[0]?.text, 'ok');
    assert.equal(initialized, 2, 'the client must initialize again after a 404');
    assert.equal(seenSessions.includes('stale'), false, 'the stale session id must not be reused');
    await instance.close();
  });
});
