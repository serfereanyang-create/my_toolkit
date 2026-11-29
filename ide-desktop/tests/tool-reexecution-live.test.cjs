'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const { tmpdir } = require('node:os');
const { createServer } = require('node:http');
const { test } = require('node:test');
const { AgentBridge } = require('../electron/agent-bridge.cjs');

test('the real desktop CLI re-reads the same file after writing it in the same turn', { timeout: 20000 }, async () => {
  const workspace = await fs.mkdtemp(path.join(tmpdir(), 'yoy-reexecution-live-'));
  const events = [];
  const requests = [];
  const errors = [];
  const actions = [
    { name: 'read_file', input: { path: 'probe.txt' } },
    { name: 'write_file', input: { path: 'probe.txt', content: 'AFTER_REEXECUTION_5317' } },
    { name: 'read_file', input: { path: 'probe.txt' } },
  ];
  const server = createServer((request, response) => {
    let body = '';
    request.on('data', chunk => { body += chunk.toString(); });
    request.on('end', () => {
      try {
        requests.push(JSON.parse(body));
        const action = actions[requests.length - 1];
        assert.ok(requests.length <= 4, 'unexpected model retry or extra step');
        const delta = action ? { tool_calls: [{ index: 0, id: `live-call-${requests.length}`, type: 'function', function: { name: action.name, arguments: JSON.stringify(action.input) } }] }
          : { content: 'Verified the changed file through a fresh read.' };
        response.writeHead(200, { 'content-type': 'text/event-stream' });
        response.end(`data: ${JSON.stringify({ choices: [{ delta }] })}\n\ndata: [DONE]\n\n`);
      } catch (error) {
        errors.push(error.message);
        response.writeHead(400, { 'content-type': 'text/plain' });
        response.end('invalid fixture request');
      }
    });
  });
  let bridge;
  try {
    await fs.writeFile(path.join(workspace, 'probe.txt'), 'BEFORE_REEXECUTION_5317');
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    bridge = new AgentBridge({
      cliRoot: path.resolve(__dirname, '..', '..', 'cli'), workspaceRoot: workspace, sessionDir: path.join(workspace, 'sessions'),
      provider: 'openai', model: 'fixture', baseUrl: `http://127.0.0.1:${server.address().port}`, apiKey: 'local-test-only',
      approval: 'auto', toolScope: 'full', requestTimeoutMs: 5000, customProvider: true,
    });
    bridge.on('event', event => events.push(event));
    await bridge.start();
    await bridge.prompt('Inspect the fixture, update its content, and verify the result by reading it again.');
    const deadline = Date.now() + 12000;
    while (!events.some(event => event.type === 'turn_done') && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 20));
    const done = events.find(event => event.type === 'turn_done');
    assert.ok(done, 'the real CLI did not complete its controlled turn');
    assert.equal(done.status, 'ok', JSON.stringify(done));
    assert.deepEqual(errors, []);
    assert.equal(requests.length, 4);
    const reads = events.filter(event => event.type === 'tool_result' && event.tool === 'read_file');
    assert.equal(reads.length, 2, 'both identical read requests must execute');
    assert.equal(reads.every(event => event.ok), true);
    assert.match(reads[0].output, /BEFORE_REEXECUTION_5317/);
    assert.match(reads[1].output, /AFTER_REEXECUTION_5317/);
    assert.equal(await fs.readFile(path.join(workspace, 'probe.txt'), 'utf8'), 'AFTER_REEXECUTION_5317');
    const output = path.resolve(__dirname, '..', 'out', 'tool-reexecution-review');
    await fs.mkdir(output, { recursive: true });
    await fs.writeFile(path.join(output, 'live-bridge.json'), JSON.stringify({ passed: true, modelRequests: requests.length, tools: events.filter(event => event.type === 'tool_result').map(event => ({ tool: event.tool, ok: event.ok, output: event.output })), turnStatus: done.status }, null, 2));
  } finally {
    if (bridge) await bridge.dispose();
    server.closeAllConnections();
    if (server.listening) await new Promise(resolve => server.close(resolve));
    assert.equal(path.dirname(workspace).toLowerCase(), path.resolve(tmpdir()).toLowerCase());
    assert.ok(path.basename(workspace).startsWith('yoy-reexecution-live-'));
    await fs.rm(workspace, { recursive: true, force: true });
  }
});
