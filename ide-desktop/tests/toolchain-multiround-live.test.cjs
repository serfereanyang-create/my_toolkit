'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const { createServer } = require('node:http');
const { spawn } = require('node:child_process');
const { test } = require('node:test');
const { AgentBridge } = require('../electron/agent-bridge.cjs');

const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
const action = (name, input) => ({ name, input });
const textOf = message => typeof message.content === 'string' ? message.content
  : Array.isArray(message.content) ? message.content.map(part => part.text || '').join('') : '';

test('real desktop bridge schedules queued, restarted and cancelled complex task chains', { timeout: 65000 }, async t => {
  const evidenceRoot = path.resolve(__dirname, '../out/toolchain-multiround-20261122/live-bridge');
  await fs.mkdir(evidenceRoot, { recursive: true });
  const evidence = await fs.mkdtemp(path.join(evidenceRoot, 'run-'));
  const workspace = path.join(evidence, 'workspace');
  await fs.mkdir(workspace);
  await fs.writeFile(path.join(workspace, 'a.txt'), '苹果\n');
  await fs.writeFile(path.join(workspace, 'b.txt'), '桃子\n');
  const requests = [];
  const events = [];
  const fixtureErrors = [];
  const counts = new Map();
  const bridges = [];
  const outcomes = [];
  let heldResponse;
  const verify = marker => action('run_command', { command: `node -e "const f=require('fs');if(f.readFileSync('report.txt','utf8')!=='${marker}')process.exit(3);console.log('CHAIN_VERIFIED_${marker}')"` });
  const plans = {
    ALPHA: [
      [action('read_file', { path: 'a.txt' }), action('read_file', { path: 'b.txt' })],
      [action('read_file', { unexpected: 'missing-path' }), action('read_file', { path: 'missing.txt' })],
      [action('list_files', { path: '.' })],
      [action('write_file', { path: 'report.txt', content: 'ALPHA_V1' })],
      [action('read_file', { path: 'report.txt' }), verify('ALPHA_V1')],
    ],
    BETA: [[action('read_file', { path: 'report.txt' })],
      [action('apply_patch', { path: 'report.txt', oldText: 'ALPHA_V1', newText: 'BETA_V2' })],
      [action('read_file', { path: 'report.txt' }), verify('BETA_V2')]],
    GAMMA: [[action('read_file', { path: 'missing-alternative.txt' })], [action('list_files', { path: '.' })], [action('read_file', { path: 'report.txt' })]],
    DELTA: [[action('read_file', { path: 'report.txt' }), verify('BETA_V2')]],
    EPSILON: [],
    ZETA: [[action('read_file', { path: 'report.txt' })]],
    ETA: [[action('read_file', { path: 'report.txt' })], [action('run_command', {
      command: 'node -e "setTimeout(()=>{require(\'fs\').writeFileSync(\'cancelled-side-effect.txt\',\'UNEXPECTED\')},4000)"',
    })]],
    THETA: [[action('read_file', { path: 'report.txt' }), verify('BETA_V2')]],
  };
  const server = createServer(async (req, res) => {
    try {
      assert.equal(req.url, '/chat/completions');
      let body = '';
      for await (const chunk of req) body += chunk;
      const request = JSON.parse(body);
      const user = [...request.messages].reverse().find(message => message.role === 'user' && /CHAIN_(ALPHA|BETA|GAMMA|DELTA|EPSILON|ZETA|ETA|THETA)\b/.test(textOf(message)));
      const turn = /CHAIN_([A-Z]+)/.exec(textOf(user || {}))?.[1];
      assert.ok(Object.hasOwn(plans, turn), `unknown fixture turn ${turn}`);
      const step = counts.get(turn) || 0;
      counts.set(turn, step + 1);
      assert.ok(step <= plans[turn].length, `unexpected repeated request ${turn}/${step}`);
      if (['BETA', 'GAMMA', 'DELTA', 'ZETA', 'ETA', 'THETA'].includes(turn)) {
        assert.ok(request.messages.some(message => textOf(message).includes('CHAIN_VERIFIED_ALPHA_V1')), `${turn} lost previous real tool evidence`);
      }
      const knownCalls = new Set();
      for (const message of request.messages) {
        for (const call of message.tool_calls || []) knownCalls.add(call.id);
        if (message.role === 'tool') assert.ok(knownCalls.has(message.tool_call_id), `orphan tool result ${message.tool_call_id}`);
      }
      requests.push({ turn, step, body: request });
      if (turn === 'EPSILON') { heldResponse = res; return; }
      const actions = plans[turn][step];
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      const send = delta => res.write(`data: ${JSON.stringify({ choices: [{ delta }] })}\n\n`);
      if (actions) {
        for (const [index, item] of actions.entries()) {
          const id = `chain-${turn}-${step}-${index}`;
          send({ tool_calls: [{ index, id, type: 'function', function: { name: item.name, arguments: '' } }] });
          const args = JSON.stringify(item.input);
          const midpoint = Math.max(1, Math.floor(args.length / 2));
          for (const fragment of [args.slice(0, midpoint), args.slice(midpoint)]) send({ tool_calls: [{ index, function: { arguments: fragment } }] });
        }
      } else send({ content: `CHAIN_DONE_${turn}` });
      res.end('data: [DONE]\n\n');
    } catch (error) {
      fixtureErrors.push(String(error.stack || error));
      if (!res.headersSent) res.writeHead(400, { 'content-type': 'text/plain' });
      res.end(String(error));
    }
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const connect = async resumeSessionId => {
    const bridge = new AgentBridge({
      cliRoot: path.resolve(__dirname, '../../cli'), workspaceRoot: workspace, sessionDir: path.join(workspace, 'sessions'),
      provider: 'openai', model: 'fixture-multiround', baseUrl: `http://127.0.0.1:${server.address().port}`,
      apiKey: 'loopback-fixture-only', approval: 'auto', toolScope: 'full', customProvider: true, delegation: 'off',
      requestTimeoutMs: 10000, interruptTimeoutMs: 4000, ...(resumeSessionId ? { resumeSessionId } : {}),
      spawnProcess: (executable, args, options) => spawn(executable, args, {
        ...options, env: { ...options.env, AICODE_GLOBAL_MEMORY_ROOT: path.join(evidence, 'test-global-memory') },
      }),
    });
    const run = { bridge, events: [] };
    bridge.on('event', event => { run.events.push(event); events.push({ process: bridges.indexOf(run) + 1, ...event }); });
    bridges.push(run);
    await bridge.start();
    return run;
  };
  const until = async (predicate, description, timeoutMs = 15000) => {
    const deadline = Date.now() + timeoutMs;
    while (!predicate()) {
      assert.deepEqual(fixtureErrors, [], fixtureErrors.join('\n'));
      assert.ok(Date.now() < deadline, `timeout: ${description}; last events=${JSON.stringify(events.slice(-5))}`);
      await pause(20);
    }
  };
  const done = run => run.events.filter(event => event.type === 'turn_done');
  const check = async (name, fn) => {
    await t.test(name, async () => {
      try { await fn(); outcomes.push({ name, ok: true }); }
      catch (error) { outcomes.push({ name, ok: false, error: String(error.stack || error) }); throw error; }
    });
    assert.equal(outcomes.at(-1)?.ok, true, `subtest failed: ${name}`);
  };
  let first;
  let second;
  let sessionId;
  try {
    await check('three queued turns recover distinct failures and keep dependency order', async () => {
      first = await connect();
      await first.bridge.prompt('CHAIN_ALPHA: inspect both source files, create the report and validate it.');
      await first.bridge.prompt('CHAIN_BETA: revise the preceding report and verify the current bytes.');
      await first.bridge.prompt('CHAIN_GAMMA: recover the missing candidate and inspect the actual report.');
      await until(() => done(first).length === 3, 'three queued completions', 25000);
      assert.deepEqual(done(first).map(event => event.status), ['ok', 'ok', 'ok']);
      assert.equal(await fs.readFile(path.join(workspace, 'report.txt'), 'utf8'), 'BETA_V2');
      assert.deepEqual([...counts.keys()], ['ALPHA', 'BETA', 'GAMMA']);
      sessionId = done(first)[0].sessionId;
      assert.ok(sessionId);
    });
    await check('concurrent same-name tools retain distinct call IDs and all results', async () => {
      const starts = first.events.filter(event => event.type === 'tool_start');
      const results = first.events.filter(event => event.type === 'tool_result');
      assert.equal(starts.length, 15);
      assert.equal(results.length, 15);
      assert.ok(starts.every(event => event.toolCallId), 'all native starts need correlation IDs');
      assert.equal(new Set(starts.map(event => event.toolCallId)).size, starts.length);
      assert.deepEqual(new Set(results.map(event => event.toolCallId)), new Set(starts.map(event => event.toolCallId)));
      assert.equal(results.filter(event => event.ok === false).length, 3);
      for (const [id, expected] of [['chain-ALPHA-0-0', '苹果'], ['chain-ALPHA-0-1', '桃子']]) {
        assert.match(results.find(event => event.toolCallId === id)?.output || '', new RegExp(expected));
      }
    });
    await check('restarting the real CLI preserves tool history and the finished task state', async () => {
      await first.bridge.dispose();
      second = await connect(sessionId);
      await second.bridge.prompt('CHAIN_DELTA: inspect and verify the previous report after reopening.');
      await until(() => done(second).length === 1, 'resumed completion');
      assert.equal(done(second)[0].status, 'ok');
      const session = JSON.parse(await fs.readFile(path.join(workspace, 'sessions', `${sessionId}.json`), 'utf8'));
      assert.equal(session.lastTurn.status, 'done');
      assert.match(session.finalAnswers.at(-1), /CHAIN_DONE_DELTA/);
      assert.equal(session.toolCalls.length, 17);
    });
    await check('cancelling an in-flight model request completes once without killing the reusable bridge', async () => {
      await second.bridge.prompt('CHAIN_EPSILON: wait for cancellation in the controlled model request.');
      await until(() => heldResponse, 'held model response');
      const interrupted = await second.bridge.interrupt();
      assert.equal(interrupted.mode, 'cooperative');
      await until(() => done(second).length === 2, 'cancel completion');
      assert.equal(done(second)[1].status, 'cancelled');
      assert.equal(second.bridge.ready, true);
      heldResponse.destroy();
    });
    await check('a fresh request works immediately after cancellation and retains prior context', async () => {
      await second.bridge.prompt('CHAIN_ZETA: verify the previous report after the cancelled request.');
      await until(() => done(second).length === 3, 'post-cancel completion');
      assert.equal(done(second)[2].status, 'ok');
      assert.equal(second.events.some(event => event.type === 'assistant_message' && /CHAIN_DONE_EPSILON/.test(event.text || '')), false);
    });
    await check('cancelling a running command stops the actual child and suppresses its delayed write', async () => {
      await second.bridge.prompt('CHAIN_ETA: inspect the report then run the controlled long command.');
      await until(() => second.events.some(event => event.type === 'tool_start' && event.toolCallId === 'chain-ETA-1-0'), 'long command start');
      await pause(150);
      const interrupted = await second.bridge.interrupt();
      assert.equal(interrupted.mode, 'cooperative');
      await until(() => done(second).length === 4, 'command cancellation completion');
      assert.equal(done(second)[3].status, 'cancelled');
      await pause(4200);
      await assert.rejects(fs.access(path.join(workspace, 'cancelled-side-effect.txt')), { code: 'ENOENT' });
    });
    await check('the next complex turn finishes after command cancellation without stale running state', async () => {
      await second.bridge.prompt('CHAIN_THETA: inspect the report and verify its bytes in a new command.');
      await until(() => done(second).length === 5, 'last complex turn');
      assert.deepEqual(done(second).map(event => event.status), ['ok', 'cancelled', 'ok', 'cancelled', 'ok']);
      await second.bridge.dispose();
      const session = JSON.parse(await fs.readFile(path.join(workspace, 'sessions', `${sessionId}.json`), 'utf8'));
      assert.equal(session.lastTurn.status, 'done');
      assert.match(session.finalAnswers.at(-1), /CHAIN_DONE_THETA/);
      assert.equal(session.toolCalls.length, 22);
      assert.deepEqual(fixtureErrors, []);
    });
  } finally {
    for (const run of bridges) await run.bridge.dispose();
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    await fs.writeFile(path.join(evidence, 'wire-requests.json'), JSON.stringify(requests, null, 2));
    await fs.writeFile(path.join(evidence, 'events.jsonl'), events.map(event => JSON.stringify(event)).join('\n') + '\n');
    await fs.writeFile(path.join(evidence, 'result.json'), JSON.stringify({
      ok: outcomes.length === 7 && outcomes.every(item => item.ok), outcomes, sessionId,
      requests: requests.length, completedTurns: events.filter(event => event.type === 'turn_done').length,
      fixtureErrors, workspace, scope: 'Real AgentBridge + CLI + loopback SSE + filesystem + OS command process; model decisions are deterministic fixtures.',
    }, null, 2));
    console.log(`MULTIROUND_EVIDENCE=${evidence}`);
  }
});
