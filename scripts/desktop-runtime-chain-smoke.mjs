import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

// Real CLI + desktop JSON bridge + OpenAI SSE wire + filesystem + child process.
// Only the model endpoint is a deterministic loopback fixture; no account is used.
const cliRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const evidence = resolve(process.argv[2] ?? join(cliRoot, 'out/runtime-chain-review-20261118/desktop-wire'));
const workspace = join(evidence, 'workspace');
await mkdir(workspace, { recursive: true });
await writeFile(join(workspace, 'source.txt'), 'YOY_RUNTIME_SOURCE\n', 'utf8');
const requests = [];
const allEvents = [];
const processRuns = [];
let fixtureError;

const server = createServer(async (req, res) => {
  try {
    assert.equal(req.url, '/v1/chat/completions');
    let raw = '';
    for await (const chunk of req) raw += chunk.toString();
    const body = JSON.parse(raw);
    const index = requests.length + 1;
    const names = (body.tools ?? []).map(t => t.function.name);
    for (const name of ['read_file', 'list_files', 'run_command']) assert.ok(names.includes(name), `${name} missing from wire`);
    if (index === 9 || index === 11) {
      assert.ok(body.messages.some(m => typeof m.content === 'string' && m.content.includes('CHAIN_VERIFIED')),
        'the next queued/restarted turn must receive previous tool evidence');
    }
    let action;
    if (index <= 4) action = ['read_file', { path: `missing-${index}.txt` }];
    else if (index === 5) action = ['list_files', { path: '.' }];
    else if ([6, 9, 11].includes(index)) action = ['read_file', { path: 'source.txt' }];
    else if (index === 7) action = ['run_command', { command: 'node -e "const fs=require(\'fs\');if(fs.readFileSync(\'source.txt\',\'utf8\')!==\'YOY_RUNTIME_SOURCE\\n\')process.exit(2);console.log(\'CHAIN_VERIFIED\')"' }];
    else assert.ok([8, 10, 12].includes(index), `unexpected model request ${index}`);
    requests.push({ index, toolCount: names.length, reasoningEffort: body.reasoning_effort,
      messageCount: body.messages.length, action: action?.[0] ?? 'final',
      hasPreviousEvidence: body.messages.some(m => typeof m.content === 'string' && m.content.includes('CHAIN_VERIFIED')) });
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    const delta = action ? { tool_calls: [{ index: 0, id: `fixture-${index}`, type: 'function',
      function: { name: action[0], arguments: JSON.stringify(action[1]) } }] }
      : { content: index === 8 ? 'FIRST_DONE: CHAIN_VERIFIED' : index === 10 ? 'QUEUED_DONE' : 'RESUMED_DONE' };
    res.write(`data: ${JSON.stringify({ choices: [{ delta, finish_reason: action ? 'tool_calls' : 'stop' }] })}\n\n`);
    res.write(`data: ${JSON.stringify({ choices: [], usage: { prompt_tokens: 200, completion_tokens: 25, prompt_tokens_details: { cached_tokens: index > 1 ? 128 : 0 } } })}\n\n`);
    res.end('data: [DONE]\n\n');
  } catch (error) {
    fixtureError = error;
    res.writeHead(400, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: { message: String(error) } }));
  }
});
server.listen(0, '127.0.0.1');
await once(server, 'listening');

async function waitUntil(predicate, description, run, timeoutMs = 20_000) {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (fixtureError) throw fixtureError;
    if (run.child.exitCode !== null) throw new Error(`CLI exited before ${description}: ${run.stderr}`);
    if (Date.now() >= deadline) throw new Error(`Timed out waiting for ${description}; stderr=${run.stderr}`);
    await new Promise(r => setTimeout(r, 20));
  }
}

function launch(sessionId) {
  const args = [join(cliRoot, 'dist/src/index.js'), '--desktop-bridge', '--provider', 'openai',
    '--model', 'gpt-5.6-sol', '--base-url', `http://127.0.0.1:${server.address().port}/v1`,
    '--approval', 'auto', '--tool-scope', 'full', '--workspace', workspace,
    '--session-dir', join(workspace, 'sessions'), '--usage-log', join(workspace, 'usage.jsonl'),
    '--delegation', 'off', '--no-banner'];
  if (sessionId) args.push('--resume', sessionId);
  const child = spawn(process.execPath, args, { cwd: workspace, stdio: ['pipe', 'pipe', 'pipe'],
    env: { ...process.env, OPENAI_API_KEY: 'loopback-fixture-not-a-real-key' } });
  const run = { child, args, events: [], stdout: '', stderr: '', input: [], exit: once(child, 'exit') };
  let buffer = '';
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', chunk => {
    run.stdout += chunk;
    buffer += chunk;
    let split;
    while ((split = buffer.indexOf('\n')) !== -1) {
      const line = buffer.slice(0, split).trim();
      buffer = buffer.slice(split + 1);
      try { const event = JSON.parse(line); run.events.push(event); allEvents.push(event); } catch { /* preserve stdout */ }
    }
  });
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', chunk => { run.stderr += chunk; });
  run.send = command => { run.input.push(command); child.stdin.write(`${JSON.stringify(command)}\n`); };
  processRuns.push(run);
  return run;
}

async function stop(run) {
  if (run.child.exitCode === null) run.send({ type: 'shutdown' });
  let timer;
  try {
    const [exitCode] = await Promise.race([run.exit, new Promise((_, reject) => {
      timer = setTimeout(() => { run.child.kill(); reject(new Error('CLI shutdown timed out')); }, 5000);
    })]);
    assert.equal(exitCode, 0, run.stderr);
  } finally { clearTimeout(timer); }
}

let result;
try {
  const first = launch();
  await waitUntil(() => first.events.some(e => e.type === 'bridge_ready'), 'bridge_ready', first);
  first.send({ type: 'user_message', text: 'Inspect workspace fixture A.', toolScope: 'full' });
  first.send({ type: 'user_message', text: 'Inspect workspace fixture B.', toolScope: 'full' });
  await waitUntil(() => first.events.filter(e => e.type === 'turn_done').length === 2, 'two queued turn completions', first);
  const firstDone = first.events.filter(e => e.type === 'turn_done');
  assert.deepEqual(firstDone.map(e => e.status), ['ok', 'ok']);
  // The bridge announces the public turn with sessionId; TerminalUI also
  // announces an internal model turn, which the renderer already coalesces.
  assert.equal(first.events.filter(e => e.type === 'turn_start' && e.sessionId).length, 2);
  assert.equal(first.events.filter(e => e.type === 'tool_start').length, 8);
  const sessionId = firstDone[0].sessionId;
  assert.ok(sessionId);
  await stop(first);

  const second = launch(sessionId);
  await waitUntil(() => second.events.some(e => e.type === 'bridge_ready'), 'resumed bridge_ready', second);
  second.send({ type: 'user_message', text: 'Inspect workspace fixture C.', toolScope: 'full' });
  await waitUntil(() => second.events.some(e => e.type === 'turn_done'), 'resumed turn completion', second);
  assert.equal(second.events.find(e => e.type === 'turn_done').status, 'ok');
  await stop(second);
  const stored = JSON.parse(await readFile(join(workspace, 'sessions', `${sessionId}.json`), 'utf8'));
  assert.equal(stored.toolCalls.length, 9);
  assert.equal(stored.toolCalls.filter(c => !c.ok).length, 4);
  assert.match(stored.finalAnswers.at(-1), /RESUMED_DONE/);
  assert.equal(stored.lastTurn.status, 'done');
  assert.equal(requests.length, 12);
  result = { ok: true, modelRequests: requests.length, completedTurns: 3, realToolCalls: stored.toolCalls.length,
    recoveredFailures: 4, queuedRequestCompleted: true, restartPreservedHistory: true, sessionId,
    workspace, provider: 'deterministic loopback OpenAI SSE fixture', scope: 'real CLI/bridge/tools, no production GUI or live-model acceptance' };
} catch (error) {
  result = { ok: false, error: String(error), stack: error.stack };
  process.exitCode = 1;
} finally {
  for (const [index, run] of processRuns.entries()) {
    if (run.child.exitCode === null) { run.child.kill(); await run.exit; }
    await writeFile(join(evidence, `process-${index + 1}.stdout.jsonl`), run.stdout, 'utf8');
    await writeFile(join(evidence, `process-${index + 1}.stderr.log`), run.stderr, 'utf8');
    await writeFile(join(evidence, `process-${index + 1}.input.json`), JSON.stringify({ executable: process.execPath,
      args: run.args, commands: run.input, exitCode: run.child.exitCode }, null, 2), 'utf8');
  }
  server.closeAllConnections();
  await new Promise(r => server.close(r));
  await writeFile(join(evidence, 'wire-requests.json'), JSON.stringify(requests, null, 2), 'utf8');
  await writeFile(join(evidence, 'result.json'), JSON.stringify(result, null, 2), 'utf8');
}
console.log(JSON.stringify(result, null, 2));
