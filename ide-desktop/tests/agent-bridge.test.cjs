const assert = require('node:assert/strict');
const { test } = require('node:test');
const { AgentBridge, normalizeCliEvent } = require('../electron/agent-bridge.cjs');

test('normalizeCliEvent maps assistant content to assistant_message', () => {
  assert.deepEqual(normalizeCliEvent({ type: 'assistant', content: 'done' }), {
    type: 'assistant_message',
    text: 'done',
  });
});

test('normalizeCliEvent maps assistant_delta content to text', () => {
  assert.deepEqual(normalizeCliEvent({ type: 'assistant_delta', content: 'he' }), {
    type: 'assistant_delta',
    text: 'he',
  });
});

test('normalizeCliEvent keeps tool events intact', () => {
  const event = { type: 'tool_start', tool: 'read_file', input: { path: 'a.ts' } };
  assert.deepEqual(normalizeCliEvent(event), event);
});

test('malformed stdout is a non-terminal bridge warning', () => {
  const bridge = newBridge();
  const events = [];
  bridge.on('event', (event) => events.push(event));
  const child = fakeChild();
  bridge.attach(child);
  child.stdout.emit('data', '[system]\n');
  assert.equal(events.filter((event) => event.type === 'bridge_warning').length, 1);
  assert.equal(events.filter((event) => event.type === 'error').length, 0);
});

test('lifecycle events without a session id inherit the active bridge session', () => {
  const bridge = newBridge();
  const events = [];
  bridge.on('event', (event) => events.push(event));
  const child = fakeChild();
  bridge.attach(child);
  child.stdout.emit('data', '{"type":"bridge_ready","sessionId":"sess-lifecycle"}\n');
  child.stdout.emit('data', '{"type":"turn_done","status":"ok"}\n');
  assert.equal(events.find((event) => event.type === 'turn_done')?.sessionId, 'sess-lifecycle');
});

test('AgentBridge sends automation tasks as structured JSON commands', async () => {
  const bridge = new AgentBridge({
    cliRoot: 'C:/cli',
    workspaceRoot: 'C:/workspace',
    sessionDir: 'C:/workspace/.aicode/sessions',
    provider: 'mock',
    model: 'mock',
  });
  let written = '';
  bridge.child = {
    stdin: {
      writable: true,
      write(value) { written += value; },
    },
  };

  await bridge.automationTask('auto_123', 'Run tests and verify');

  assert.deepEqual(JSON.parse(written.trim()), {
    type: 'automation_task',
    taskId: 'auto_123',
    goal: 'Run tests and verify',
  });
});

// ─── P0 execution-overhaul: generation gating, cancel dedup, EOF flush ───────

const { EventEmitter } = require('node:events');

function fakeChild() {
  const child = new EventEmitter();
  child.stdin = { writable: true, write(value) { child.written = (child.written || '') + value; } };
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  child.killed = false;
  child.kill = () => { child.killed = true; };
  return child;
}

function newBridge() {
  return new AgentBridge({
    cliRoot: 'C:/cli',
    workspaceRoot: 'C:/workspace',
    sessionDir: 'C:/workspace/.aicode/sessions',
    provider: 'mock',
    model: 'mock',
  });
}

const registrationPipeLog = '[1234:5678:1116/102030.123:ERROR:registration_protocol_win.cc(136)] TransactNamedPipe: 管道的另一端上无任何进程。 (0xE9)';
const experimentalLog = '(node:38820) ExperimentalWarning: Importing JSON modules is an experimental feature and might change at any time';
const warningHint = '(Use electron --trace-warnings...  to show where the warning was created)';

function stderrFixture() {
  const bridge = newBridge();
  const child = fakeChild();
  const events = [];
  bridge.on('event', event => events.push(event));
  bridge.attach(child);
  child.stdout.emit('data', '{"type":"bridge_ready","sessionId":"stderr-session"}\n');
  events.length = 0;
  return { bridge, child, events };
}

test('Node experimental diagnostics never fail either of two consecutive turns', async () => {
  const { bridge, child, events } = stderrFixture();
  for (const prompt of ['first prompt', 'second prompt']) {
    await bridge.prompt(prompt);
    child.stderr.emit('data', `${experimentalLog}\n${warningHint}\n`);
    assert.equal(bridge.isRunning(), true);
    child.stdout.emit('data', '{"type":"assistant_delta","content":"still responding"}\n{"type":"turn_done","status":"ok"}\n');
    assert.equal(bridge.isRunning(), false);
  }
  assert.deepEqual(events.filter(event => event.type === 'bridge_warning').map(event => event.code),
    ['node_experimental_warning', 'node_warning_hint', 'node_experimental_warning', 'node_warning_hint']);
  assert.equal(events.filter(event => event.type === 'error').length, 0);
  assert.equal(events.filter(event => event.type === 'turn_done').length, 2);
});

test('Node warning pairs survive every stderr split, CRLF, and a hint without final newline', () => {
  const pair = `${experimentalLog}\r\n${warningHint}\r\n`;
  for (let split = 1; split < pair.length; split++) {
    const { child, events } = stderrFixture();
    child.stderr.emit('data', pair.slice(0, split));
    child.stderr.emit('data', pair.slice(split));
    assert.deepEqual(events.map(event => event.type), ['bridge_warning', 'bridge_warning'], `split ${split}`);
  }
  const { child, events } = stderrFixture();
  child.stderr.emit('data', warningHint);
  child.stderr.emit('end');
  assert.equal(events[0].code, 'node_warning_hint');
});

test('Node warning classification leaves nearby real errors intact', () => {
  const { child, events } = stderrFixture();
  const errors = [
    'API 401: Unauthorized', 'EACCES: permission denied',
    `API error: ${experimentalLog}`, `${warningHint} API 503`,
    '(node:38820) Error: cannot import JSON',
    'Error invoking API: ExperimentalWarning is not an accepted field',
  ];
  child.stderr.emit('data', `${experimentalLog}\n${errors.join('\n')}\n${warningHint}\n`);
  assert.deepEqual(events.filter(event => event.type === 'error').map(event => event.message), errors);
});

test('a real Node runtime warning uses the internal diagnostic channel', async () => {
  const { spawn } = require('node:child_process');
  const env = { ...process.env };
  delete env.NODE_NO_WARNINGS;
  delete env.NODE_OPTIONS;
  const child = spawn(process.execPath, ['-e', `process.stdout.write(JSON.stringify({type:'bridge_ready',sessionId:'real-node-warning'})+'\\n'); process.emitWarning('Importing JSON modules is an experimental feature and might change at any time', {type:'ExperimentalWarning'}); setImmediate(()=>process.stdout.write(JSON.stringify({type:'turn_done',status:'ok'})+'\\n'));`], { env, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
  const bridge = newBridge(), events = [];
  bridge.on('event', event => events.push(event));
  bridge.attach(child);
  await new Promise((resolve, reject) => { child.once('close', resolve); child.once('error', reject); });
  assert.equal(events.filter(event => event.type === 'error').length, 0);
  assert.ok(events.some(event => event.code === 'node_experimental_warning'));
  assert.ok(events.some(event => event.code === 'node_warning_hint'));
  assert.ok(events.some(event => event.type === 'turn_done'));
});

test('Chromium registration stderr is an internal warning and leaves successive turns running', async () => {
  const { bridge, child, events } = stderrFixture();
  for (const text of ['first prompt', 'second prompt']) {
    await bridge.prompt(text);
    child.stderr.emit('data', `${registrationPipeLog}\n`);
    assert.equal(bridge.isRunning(), true);
    child.stdout.emit('data', '{"type":"assistant_delta","content":"still responding"}\n');
    child.stdout.emit('data', '{"type":"turn_done","status":"ok"}\n');
    assert.equal(bridge.isRunning(), false);
  }
  assert.deepEqual(events.filter(event => event.type === 'bridge_warning'), Array(2).fill({
    type: 'bridge_warning', source: 'stderr', code: 'chromium_registration_pipe_closed',
    message: registrationPipeLog, sessionId: 'stderr-session',
  }));
  assert.equal(events.filter(event => event.type === 'assistant_delta').length, 2);
  assert.equal(events.filter(event => event.type === 'turn_done').length, 2);
  assert.equal(events.filter(event => event.type === 'error' || event.type === 'agent_offline').length, 0);
});

test('stderr classification survives every two-chunk boundary including CRLF', () => {
  const line = `${registrationPipeLog}\r\n`;
  for (let split = 1; split < line.length; split += 1) {
    const { child, events } = stderrFixture();
    child.stderr.emit('data', line.slice(0, split));
    assert.deepEqual(events, [], `partial line at ${split} must remain buffered`);
    child.stderr.emit('data', line.slice(split));
    assert.equal(events.length, 1, `split ${split}`);
    assert.equal(events[0].type, 'bridge_warning', `split ${split}`);
    assert.equal(events[0].message, registrationPipeLog, `split ${split}`);
  }
});

test('stderr recognizes the same diagnostic with English OS text', () => {
  const { child, events } = stderrFixture();
  const message = registrationPipeLog.replace('管道的另一端上无任何进程。', 'No process is on the other end of the pipe.');
  child.stderr.emit('data', `${message}\n`);
  assert.equal(events[0].type, 'bridge_warning');
  assert.equal(events[0].message, message);
});

test('stderr batches separate internal warnings from API and permission errors without keyword suppression', () => {
  const { child, events } = stderrFixture();
  const errors = [
    'API 401: Unauthorized',
    'EACCES: permission denied opening named pipe',
    'API error: ExperimentalWarning is not an accepted field',
    'Permission error: cannot set --trace-warnings',
    'API error: (node:123) Warning: invalid request',
  ];
  child.stderr.emit('data', `${registrationPipeLog}\r\n\n${errors.join('\n')}\n${registrationPipeLog}\n`);
  assert.deepEqual(events.map(event => event.type), ['bridge_warning', ...errors.map(() => 'error'), 'bridge_warning']);
  assert.deepEqual(events.filter(event => event.type === 'error').map(event => event.message), errors);
});

test('stderr only downgrades the complete Chromium registration diagnostic', async t => {
  const cases = {
    'other Win32 code': registrationPipeLog.replace('0xE9', '0x5'),
    'longer Win32 code': registrationPipeLog.replace('0xE9', '0xE90'),
    'different source': registrationPipeLog.replace('registration_protocol_win.cc', 'api_client.cc'),
    'different source line': registrationPipeLog.replace('(136)', '(137)'),
    'different operation': registrationPipeLog.replace('TransactNamedPipe:', 'CreateNamedPipe:'),
    'fatal log': registrationPipeLog.replace(':ERROR:', ':FATAL:'),
    'API context prefix': `API error: ${registrationPipeLog}`,
    'extra failure suffix': `${registrationPipeLog} API 403: forbidden`,
    'no Chromium header': 'TransactNamedPipe: 管道的另一端上无任何进程。 (0xE9)',
    'bare source name': 'API error in registration_protocol_win.cc(136)',
    'bare hexadecimal code': 'Permission denied (0xE9)',
    'structured API error': JSON.stringify({ type: 'error', message: registrationPipeLog }),
  };
  for (const [label, line] of Object.entries(cases)) {
    await t.test(label, () => {
      const { child, events } = stderrFixture();
      child.stderr.emit('data', `${line}\n`);
      assert.equal(events.length, 1);
      assert.equal(events[0].type, 'error');
      assert.equal(events[0].message, line);
    });
  }
});

test('CLI API error events mentioning the native diagnostic remain errors', () => {
  const { child, events } = stderrFixture();
  child.stdout.emit('data', `${JSON.stringify({ type: 'error', message: registrationPipeLog })}\n`);
  assert.deepEqual(events, [{ type: 'error', message: registrationPipeLog, sessionId: 'stderr-session' }]);
});

test('stderr without a final newline flushes once on end, exit, or close', async t => {
  for (const terminal of ['end', 'exit', 'close']) {
    for (const [type, message] of [['bridge_warning', registrationPipeLog], ['error', 'API 403: permission denied']]) {
      await t.test(`${terminal}: ${type}`, () => {
        const { child, events } = stderrFixture();
        child.stderr.emit('data', message.slice(0, 20));
        child.stderr.emit('data', message.slice(20));
        assert.deepEqual(events, []);
        if (terminal === 'end') child.stderr.emit('end');
        else child.emit(terminal, 1);
        assert.equal(events[0].type, type);
        assert.equal(events[0].message, message);
        assert.equal(events[0].sessionId, 'stderr-session');
        child.emit('exit', 1);
        child.emit('close', 1);
        child.stderr.emit('end');
        assert.equal(events.filter(event => event.type === type).length, 1);
        assert.equal(events.filter(event => event.type === 'agent_offline').length, 1);
        assert.equal(events.at(-1).type, 'agent_offline');
      });
    }
  }
});

test('stderr UTF-8 characters survive byte-sized writes through a real stream', () => {
  const { PassThrough } = require('node:stream');
  const { bridge, child, events } = stderrFixture();
  child.emit('exit', 0);
  const streamed = fakeChild();
  streamed.stderr = new PassThrough();
  bridge.attach(streamed);
  events.length = 0;
  for (const byte of Buffer.from(`${registrationPipeLog}\nAPI 权限不足\n`)) {
    streamed.stderr.write(Buffer.from([byte]));
  }
  assert.deepEqual(events.map(event => [event.type, event.message]), [
    ['bridge_warning', registrationPipeLog], ['error', 'API 权限不足'],
  ]);
});

test('stderr flush handles exit between the CR and LF of its final Windows line', () => {
  for (const message of [registrationPipeLog, 'API 403: permission denied']) {
    const { child, events } = stderrFixture();
    child.stderr.emit('data', `${message}\r`);
    child.emit('exit', 1);
    assert.equal(events[0].type, message === registrationPipeLog ? 'bridge_warning' : 'error');
    assert.equal(events[0].message, message);
    assert.equal(events.at(-1).type, 'agent_offline');
  }
});

test('stderr is drained after process exit before close flushes its final line', () => {
  const { PassThrough } = require('node:stream');
  const bridge = newBridge();
  const child = fakeChild();
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  const events = [];
  bridge.on('event', event => events.push(event));
  bridge.attach(child);
  child.stderr.write(registrationPipeLog.slice(0, 70));
  child.emit('exit', 1);
  assert.deepEqual(events, [], 'exit may precede the last stdio data');
  child.stderr.write(`${registrationPipeLog.slice(70)}\nAPI 503: unavailable`);
  child.emit('close', 1);
  assert.deepEqual(events.map(event => event.type), ['bridge_warning', 'error', 'agent_offline']);
  assert.equal(events[0].message, registrationPipeLog);
  assert.equal(events[1].message, 'API 503: unavailable');
});

test('stderr buffering keeps redaction intact across chunks', () => {
  const { child, events } = stderrFixture();
  child.stderr.emit('data', 'API key rejected: sk-abcdefgh');
  child.stderr.emit('data', 'ijklmnopqrstuvwxyz\n');
  assert.deepEqual(events.map(event => event.message), ['API key rejected: sk-abcdefgh***']);
});

test('stale stderr buffers and late exit cannot leak into a replacement session', async () => {
  const { bridge, child, events } = stderrFixture();
  child.stderr.emit('data', 'old incomplete API error');
  await bridge.cancel();
  const next = fakeChild();
  bridge.attach(next);
  next.stdout.emit('data', '{"type":"bridge_ready","sessionId":"replacement-session"}\n');
  events.length = 0;
  next.stderr.emit('data', 'new API');
  child.stderr.emit('data', `${registrationPipeLog}\nold error\n`);
  child.stderr.emit('end');
  child.emit('exit', 1);
  child.emit('close', 1);
  next.stderr.emit('data', ' error\n');
  assert.deepEqual(events, [{ type: 'error', message: 'new API error', sessionId: 'replacement-session' }]);
});

test('spawn errors retain pending stderr and the actual process failure', () => {
  const { child, events } = stderrFixture();
  child.stderr.emit('data', 'API permission denied');
  child.emit('error', new Error('spawn EACCES'));
  assert.deepEqual(events.filter(event => event.type === 'error').map(event => event.message), [
    'API permission denied', 'spawn EACCES',
  ]);
});

test('real child stderr drains warnings and a trailing API error before offline', async () => {
  const { spawn } = require('node:child_process');
  const { once } = require('node:events');
  const bridge = newBridge();
  const events = [];
  bridge.on('event', event => events.push(event));
  const script = `process.stderr.write(${JSON.stringify(registrationPipeLog.slice(0, 70))}); setImmediate(() => process.stderr.write(${JSON.stringify(`${registrationPipeLog.slice(70)}\nAPI 403: permission denied`)}));`;
  const child = spawn(process.execPath, ['-e', script], { stdio: ['pipe', 'pipe', 'pipe'] });
  bridge.attach(child);
  const [code] = await once(child, 'close');
  assert.equal(code, 0);
  assert.deepEqual(events.map(event => [event.type, event.message]), [
    ['bridge_warning', registrationPipeLog], ['error', 'API 403: permission denied'], ['agent_offline', undefined],
  ]);
  assert.equal(bridge.processes.size, 0);
});

test('CLI startup sets ELECTRON_RUN_AS_NODE only in the child environment', async () => {
  const parentValue = process.env.ELECTRON_RUN_AS_NODE;
  let environment;
  const bridge = new AgentBridge({
    cliRoot: 'C:/cli', workspaceRoot: 'C:/workspace', sessionDir: 'C:/sessions', provider: 'mock', model: 'mock',
    spawnProcess: (_command, _args, options) => {
      environment = options.env;
      const child = fakeChild();
      queueMicrotask(() => child.stdout.emit('data', '{"type":"bridge_ready","sessionId":"environment-session"}\n'));
      return child;
    },
  });
  await bridge.start();
  assert.equal(environment.ELECTRON_RUN_AS_NODE, '1');
  assert.equal(process.env.ELECTRON_RUN_AS_NODE, parentValue);
  await bridge.dispose();
});

test('cancel() emits turn_done+agent_offline exactly once; late exit is suppressed', () => {
  const bridge = newBridge();
  const events = [];
  bridge.on('event', (event) => events.push(event));

  const child = fakeChild();
  bridge.attach(child);
  bridge.send({ type: 'user_message', text: 'active fixture' });
  bridge.cancel();

  assert.deepEqual(events.map((e) => e.type), ['turn_done', 'agent_offline']);
  assert.equal(events[0].status, 'cancelled');

  // The real child dies right after the kill; its natural exit handler must
  // NOT emit a second agent_offline (the original double-offline bug).
  child.emit('exit', 0);
  assert.equal(events.filter((e) => e.type === 'agent_offline').length, 1);
});

test('stale stdout after cancel is not forwarded to the renderer', () => {
  const bridge = newBridge();
  const events = [];
  bridge.on('event', (event) => events.push(event));

  const child = fakeChild();
  bridge.attach(child);
  child.stdout.emit('data', `${JSON.stringify({ type: 'info', message: 'live' })}\n`);
  assert.equal(events.filter((e) => e.type === 'info').length, 1);

  bridge.cancel();
  child.stdout.emit('data', `${JSON.stringify({ type: 'info', message: 'stale' })}\n`);
  child.stdout.emit('data', '{"type":"assistant_delta","content":"par');
  assert.equal(events.filter((e) => e.type === 'info').length, 1, 'no stale info may pass');
  assert.equal(events.filter((e) => e.type === 'assistant_delta').length, 0);
});

test('trailing stdout without newline is flushed when the child exits', () => {
  const bridge = newBridge();
  const events = [];
  bridge.on('event', (event) => events.push(event));

  const child = fakeChild();
  bridge.attach(child);
  // A final event that never got its newline before the process died.
  child.stdout.emit('data', '{"type":"turn_done","status":"ok"}');
  assert.equal(events.filter((e) => e.type === 'turn_done').length, 0);

  child.emit('exit', 0);
  const dones = events.filter((e) => e.type === 'turn_done');
  assert.equal(dones.length, 1, 'exit must flush the trailing buffered event');
  assert.equal(dones[0].status, 'ok');
  assert.equal(events.filter((e) => e.type === 'agent_offline').length, 1);
});

test('restart accepts a target resume session and passes it to the replacement child', async () => {
  const starts = [];
  const bridge = new AgentBridge({
    cliRoot: 'C:/cli',
    workspaceRoot: 'C:/workspace',
    sessionDir: 'C:/workspace/.aicode/sessions',
    provider: 'mock',
    model: 'mock',
    spawnProcess: (_command, args) => {
      starts.push(args);
      const child = fakeChild();
      queueMicrotask(() => child.stdout.emit('data', '{"type":"bridge_ready","sessionId":"sess_target"}\n'));
      return child;
    },
  });

  await bridge.start();
  await bridge.restart('sess_target');

  assert.equal(starts.length, 2);
  const resumeIndex = starts[1].indexOf('--resume');
  assert.ok(resumeIndex >= 0);
  assert.equal(starts[1][resumeIndex + 1], 'sess_target');
  await bridge.dispose();
});

test('restart waits for the previous child to exit before spawning replacement', async () => {
  const starts = [];
  const children = [];
  const bridge = new AgentBridge({
    cliRoot: 'C:/cli',
    workspaceRoot: 'C:/workspace',
    sessionDir: 'C:/workspace/.aicode/sessions',
    provider: 'mock',
    model: 'mock',
    killTree: () => {},
    spawnProcess: (_command, args) => {
      starts.push(args);
      const child = fakeChild();
      child.pid = 100 + children.length;
      child.exitCode = null;
      children.push(child);
      queueMicrotask(() => child.stdout.emit('data', '{"type":"bridge_ready","sessionId":"sess"}\n'));
      return child;
    },
  });

  await bridge.start();
  const restart = bridge.restart('sess_target');
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(starts.length, 1);
  children[0].exitCode = 0;
  children[0].emit('exit', 0);
  await restart;
  assert.equal(starts.length, 2);
  await bridge.dispose();
});
test('undo() carries the undoId so the renderer can match undo_done', async () => {
  const bridge = newBridge();
  const child = fakeChild();
  bridge.attach(child);

  await bridge.undo(['cp-1', 'cp-2'], 'turn-9');
  const command = JSON.parse(child.written.trim());
  assert.deepEqual(command, { type: 'undo', undoId: 'turn-9', checkpointIds: ['cp-1', 'cp-2'] });
});
