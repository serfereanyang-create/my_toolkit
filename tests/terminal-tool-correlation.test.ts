import assert from 'node:assert/strict';
import { test } from 'node:test';
import { TerminalUI } from '../src/ui/terminal.js';

function capture(run: () => void): Array<Record<string, unknown>> {
  const original = process.stdout.write;
  let output = '';
  process.stdout.write = ((chunk: string | Uint8Array) => {
    output += typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8');
    return true;
  }) as typeof process.stdout.write;
  try { run(); } finally { process.stdout.write = original; }
  return output.trim().split('\n').filter(Boolean).map(line => JSON.parse(line) as Record<string, unknown>);
}

test('native JSON tool events correlate out-of-order same-name results with separate timers', () => {
  const ui = new TerminalUI({ json: true });
  const events = capture(() => {
    ui.toolStart('read_file', { path: 'one.txt' }, 'call-one');
    ui.toolStart('read_file', { path: 'two.txt' }, 'call-two');
    ui.toolResult('read_file', { ok: true, output: 'second' }, 'call-two');
    ui.toolResult('read_file', { ok: true, output: 'first' }, 'call-one');
  });
  assert.deepEqual(events.map(event => event.toolCallId), ['call-one', 'call-two', 'call-two', 'call-one']);
  assert.deepEqual(events.map(event => event.stage), ['discover', 'discover', 'discover', 'discover']);
  for (const event of events.filter(event => event.type === 'tool_result')) assert.equal(typeof event.durationMs, 'number');
  assert.deepEqual(events.slice(2).map(event => event.output), ['second', 'first']);
});

test('native calls without IDs keep the legacy event shape and timing', () => {
  const ui = new TerminalUI({ json: true });
  const events = capture(() => {
    ui.toolStart('read_file', { path: 'legacy.txt' });
    ui.toolResult('read_file', { ok: true, output: 'legacy' });
  });
  assert.ok(events.every(event => !Object.hasOwn(event, 'toolCallId')));
  assert.ok(events.every(event => event.stage === 'discover'));
  assert.equal(typeof events[1].durationMs, 'number');
});

test('native JSON events expose research and verification stages from tool intent', () => {
  const ui = new TerminalUI({ json: true });
  const events = capture(() => {
    ui.toolStart('web_search', { query: 'official docs' }, 'research');
    ui.toolResult('web_search', { ok: true, output: 'result' }, 'research');
    ui.toolStart('run_command', { command: 'npm test' }, 'verify');
    ui.toolResult('run_command', { ok: true, output: 'passed' }, 'verify');
  });
  assert.deepEqual(events.map(event => event.stage), ['research', 'research', 'verify', 'verify']);
});

test('native JSON recovery events preserve failure, route and terminal decisions', () => {
  const ui = new TerminalUI({ json: true });
  const events = capture(() => {
    ui.toolRecovery({
      tool: 'run_command',
      toolCallId: 'call-failed',
      phase: 'failure',
      action: 'switch_route',
      attempt: 1,
      totalFailures: 1,
      outcome: 'failed',
      reason: 'command returned exit code 1',
      hint: 'Use read_file instead',
      stage: 'execute',
    });
    ui.toolRecovery({
      tool: 'read_file',
      toolCallId: 'call-recovered',
      phase: 'route',
      action: 'switch_route',
      attempt: 1,
      reason: 'command returned exit code 1',
      previousTool: 'run_command',
      nextTool: 'read_file',
      stage: 'discover',
    });
    ui.toolRecovery({
      tool: 'read_file',
      phase: 'blocked',
      action: 'stop',
      attempt: 3,
      reason: 'same route failed three times',
      terminal: true,
      stage: 'discover',
    });
  });
  assert.deepEqual(events.map(event => event.type), ['tool_recovery', 'tool_recovery', 'tool_recovery']);
  assert.deepEqual(events.map(event => event.phase), ['failure', 'route', 'blocked']);
  assert.equal(events[0]?.hint, 'Use read_file instead');
  assert.equal(events[1]?.previousTool, 'run_command');
  assert.equal(events[2]?.terminal, true);
  assert.deepEqual(events.map(event => event.stage), ['execute', 'discover', 'discover']);
});

for (const boundary of ['turnStart', 'turnEnd'] as const) {
  test(`${boundary} clears an unfinished tool so the next turn cannot reuse stale timing`, () => {
    const ui = new TerminalUI({ json: true });
    const events = capture(() => {
      ui.toolStart('read_file', { path: 'cancelled.txt' }, 'reused-id');
      if (boundary === 'turnStart') ui.turnStart('next task');
      else ui.turnEnd();
      ui.toolResult('read_file', { ok: false, output: 'late stale result' }, 'reused-id');
      ui.toolStart('read_file', { path: 'new.txt' }, 'reused-id');
      ui.toolResult('read_file', { ok: true, output: 'new turn' }, 'reused-id');
    });
    const results = events.filter(event => event.type === 'tool_result');
    assert.equal(Object.hasOwn(results[0], 'durationMs'), false);
    assert.equal(typeof results[1].durationMs, 'number');
  });
}
