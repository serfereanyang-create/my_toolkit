'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const { tmpdir } = require('node:os');
const { createServer } = require('node:http');
const { test } = require('node:test');
const { AgentBridge } = require('../electron/agent-bridge.cjs');

test('the real CLI verifies Word contents after creation and after renaming before each final reply', { timeout: 30000 }, async () => {
  const workspace = await fs.mkdtemp(path.join(tmpdir(), 'yoy-artifact-completion-'));
  const original = path.join(workspace, 'report.docx');
  const renamed = path.join(workspace, 'verified-report.docx');
  const marker = 'VERIFY_ACTUAL_WORD_6729';
  const actions = [
    { name: 'create_docx', input: { path: original, title: 'Completion fixture', body: marker } },
    { name: 'docx_to_text', input: { path: original } },
    null,
    { name: 'rename_file', input: { from: original, to: renamed } },
    { name: 'docx_to_text', input: { path: renamed } },
    null,
  ];
  const events = [];
  const errors = [];
  let requests = 0;
  const server = createServer((request, response) => {
    request.resume();
    request.on('end', () => {
      requests += 1;
      if (requests > actions.length) {
        errors.push('unexpected model retry or extra step');
        response.writeHead(400); response.end('unexpected fixture step'); return;
      }
      const action = actions[requests - 1];
      const delta = action ? { tool_calls: [{ index: 0, id: `artifact-call-${requests}`, type: 'function', function: { name: action.name, arguments: JSON.stringify(action.input) } }] }
        : { content: `Artifact verification completed at fixture step ${requests}.` };
      response.writeHead(200, { 'content-type': 'text/event-stream' });
      response.end(`data: ${JSON.stringify({ choices: [{ delta }] })}\n\ndata: [DONE]\n\n`);
    });
  });
  let bridge;
  const waitForTurn = async count => {
    const deadline = Date.now() + 12000;
    while (events.filter(event => event.type === 'turn_done').length < count && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 20));
    const done = events.filter(event => event.type === 'turn_done')[count - 1];
    assert.ok(done, `fixture turn ${count} never finished`);
    assert.equal(done.status, 'ok', JSON.stringify(done));
  };
  try {
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    bridge = new AgentBridge({
      cliRoot: path.resolve(__dirname, '..', '..', 'cli'), workspaceRoot: workspace, sessionDir: path.join(workspace, 'sessions'),
      provider: 'openai', model: 'fixture', baseUrl: `http://127.0.0.1:${server.address().port}`, apiKey: 'local-test-only',
      approval: 'auto', toolScope: 'full', customProvider: true, requestTimeoutMs: 5000,
    });
    bridge.on('event', event => events.push(event));
    await bridge.start();
    const child = bridge.child;
    await bridge.prompt('Perform the controlled artifact fixture and verify its extracted text before reporting completion.');
    await waitForTurn(1);
    assert.equal(requests, 3, 'creation must be followed by content verification and a final model reply');
    assert.equal((await fs.readFile(original)).subarray(0, 2).toString('ascii'), 'PK');
    await bridge.prompt('Continue the next controlled artifact fixture and verify its extracted text before reporting completion.');
    await waitForTurn(2);
    assert.equal(requests, 6, 'renaming must also be followed by content verification and a final model reply');
    assert.equal(bridge.child, child);
    const results = events.filter(event => event.type === 'tool_result');
    assert.deepEqual(results.map(event => event.tool), ['create_docx', 'docx_to_text', 'rename_file', 'docx_to_text']);
    assert.equal(results.every(event => event.ok), true, JSON.stringify(results));
    assert.match(results[1].output, new RegExp(marker));
    assert.match(results[3].output, new RegExp(marker));
    assert.equal((await fs.readFile(renamed)).subarray(0, 2).toString('ascii'), 'PK');
    await assert.rejects(fs.stat(original), failure => failure.code === 'ENOENT');
    assert.deepEqual(errors, []);
    const output = path.resolve(__dirname, '..', 'out', 'task-completion-review');
    await fs.mkdir(output, { recursive: true });
    await fs.writeFile(path.join(output, 'live-artifacts.json'), JSON.stringify({ passed: true, modelRequests: requests, sameProcess: true, tools: results.map(event => ({ tool: event.tool, ok: event.ok, output: event.output })), successfulTurns: events.filter(event => event.type === 'turn_done').map(event => event.status), actualDocxContainer: true }, null, 2));
  } finally {
    if (bridge) await bridge.dispose();
    server.closeAllConnections();
    if (server.listening) await new Promise(resolve => server.close(resolve));
    assert.equal(path.dirname(workspace).toLowerCase(), path.resolve(tmpdir()).toLowerCase());
    assert.ok(path.basename(workspace).startsWith('yoy-artifact-completion-'));
    await fs.rm(workspace, { recursive: true, force: true });
  }
});
