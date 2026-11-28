import assert from 'node:assert/strict';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { isAbsolute, join, relative } from 'node:path';
import { test } from 'node:test';
import { flushBackgroundWrites, supervisorFor, type AgentRuntime } from '../src/agent/agent.js';
import type { Provider, ProviderRequest, ProviderResponse } from '../src/providers/types.js';
import { SessionStore } from '../src/session/store.js';
import { liveSubagentCount, MAX_LIVE_SUBAGENTS, reserveSubagentSlot } from '../src/subagent/budget.js';
import { runSubAgentBatch } from '../src/subagent/orchestrator.js';
import { runSubAgent } from '../src/subagent/runner.js';
import type { SubAgentResult, SubAgentSpec } from '../src/subagent/types.js';
import { ToolRegistry } from '../src/tools/registry.js';
import type { ToolDefinition } from '../src/tools/types.js';
import { TerminalUI } from '../src/ui/terminal.js';

// These suites run the real scheduler, runner, agent turns and session store.
// Only the provider and one harmless read tool are deterministic local fixtures.
const task = (id: string, patch: Partial<SubAgentSpec> = {}): SubAgentSpec => ({
  id, expert: 'general', goal: `FIXTURE_TASK:${id}`, maxSteps: 3, ...patch,
});
const reply = (content: string): ProviderResponse => ({ actions: [{ type: 'message', content }] });
const taskId = (request: ProviderRequest): string => {
  const prompt = request.messages.filter(message => message.role === 'user').map(message => message.content).join('\n');
  const match = [...prompt.matchAll(/FIXTURE_TASK:([\w-]+)/g)].at(-1);
  assert.ok(match, 'fixture provider must receive a child task');
  return match[1]!;
};
function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>(done => { resolve = done; });
  return { promise, resolve };
}
async function waitUntil(predicate: () => boolean, label: string) {
  const deadline = Date.now() + 5_000;
  while (!predicate()) {
    assert.ok(Date.now() < deadline, label);
    await new Promise<void>(resolve => setTimeout(resolve, 2));
  }
}
async function fixture(complete: Provider['complete'] = async request => reply(`done:${taskId(request)}`)) {
  const root = await mkdtemp(join(tmpdir(), 'yoy-subagent-multiround-'));
  const sessions = new SessionStore(join(root, 'sessions'));
  const session = await sessions.create({ provider: 'mock', model: 'fixture', workspaceRoot: root });
  const tools = new ToolRegistry();
  const read: ToolDefinition = {
    name: 'read_file', description: 'Read fixture data', inputHint: '{}', risk: 'read',
    validate: () => ({}), execute: async () => ({ ok: true, output: 'fixture read completed' }),
  };
  tools.register(read);
  const runtime: AgentRuntime = {
    config: {
      provider: 'mock', model: 'fixture', approval: 'auto', workspaceRoot: root,
      sessionDir: join(root, 'sessions'), noBanner: true, quiet: true, noInput: true,
      json: true, maxSteps: 3,
    },
    provider: { name: 'mock', model: 'fixture', complete },
    tools, allTools: tools, sessions, session, ui: new TerminalUI({ quiet: true }),
    toolScope: 'standard', resolvedToolScope: 'standard', sessionToolScopeFloor: 'standard',
    cancelRequested: () => false,
  };
  supervisorFor(runtime);
  const events: Array<Parameters<NonNullable<AgentRuntime['subagentEmit']>>[0]> = [];
  runtime.subagentEmit = event => events.push(event);
  return {
    root, runtime, events,
    async close() {
      await flushBackgroundWrites();
      const absolute = await realpath(root);
      const inside = relative(await realpath(tmpdir()), absolute);
      assert.ok(inside && !inside.startsWith('..') && !isAbsolute(inside));
      await rm(absolute, { recursive: true, force: true });
    },
  };
}
function assertIdle(runtime: AgentRuntime) {
  assert.equal(liveSubagentCount(), 0, 'all process-wide slots must be released');
  assert.equal(supervisorFor(runtime).snapshot().running, 0, 'no stale running supervisor entries');
}

test('real concurrent tasks execute tool/model rounds and release write locks before the next batch', async () => {
  const gates = new Map(['first', 'other'].map(id => [id, deferred()]));
  const entered = new Set<string>();
  const f = await fixture(async request => {
    const id = taskId(request);
    if (!request.messages.some(message => message.role === 'tool')) {
      entered.add(id);
      await gates.get(id)?.promise;
      return { actions: [{ type: 'tool', tool: 'read_file', input: {} }] };
    }
    return reply(`done:${id}`);
  });
  const before = { tools: f.runtime.tools, allTools: f.runtime.allTools, scope: f.runtime.sessionToolScopeFloor };
  let work: Promise<SubAgentResult[]> | undefined;
  try {
    work = runSubAgentBatch({ concurrency: 3, subagents: [
      task('first', { writePaths: ['src/shared'] }),
      task('nested', { writePaths: ['src/shared/file.ts'] }),
      task('other', { writePaths: ['src/other.ts'] }),
    ] }, f.runtime);
    await waitUntil(() => entered.has('first') && entered.has('other'), 'independent tasks did not overlap');
    assert.equal(entered.has('nested'), false);
    assert.equal(liveSubagentCount(), 2);
    assert.equal(supervisorFor(f.runtime).snapshot().running, 2);
    gates.get('other')!.resolve();
    gates.get('first')!.resolve();
    const results = await work;
    assert.deepEqual(results.map(result => result.id), ['first', 'nested', 'other']);
    for (const result of results) {
      assert.equal(result.ok, true);
      assert.equal(result.steps, 2);
      const saved = await f.runtime.sessions.sibling('sessions-subagents').load(result.sessionId);
      assert.equal(saved.toolCalls.length, 1);
      assert.equal(saved.toolCalls[0]!.tool, 'read_file');
    }
    assert.equal(f.runtime.session.messages.length, 0, 'children must not write into the parent session');
    assert.equal(f.runtime.tools, before.tools);
    assert.equal(f.runtime.allTools, before.allTools);
    assert.equal(f.runtime.sessionToolScopeFloor, before.scope);
    assertIdle(f.runtime);
    assert.equal((await runSubAgentBatch({ subagents: [task('first', { writePaths: ['src/shared'] })] }, f.runtime))[0]!.ok, true);
    assertIdle(f.runtime);
  } finally {
    for (const gate of gates.values()) gate.resolve();
    await work?.catch(() => undefined);
    await f.close();
  }
});

test('session creation failure closes its supervisor entry and does not poison a new task or reused ID', async () => {
  const f = await fixture();
  const store = f.runtime.sessions.sibling('sessions-subagents');
  const create = store.create.bind(store);
  let fail = true;
  store.create = async input => {
    if (fail) { fail = false; throw new Error('fixture session create failed'); }
    return create(input);
  };
  f.runtime.sessions.sibling = () => store;
  try {
    const first = await runSubAgentBatch({ subagents: [task('broken'), task('blocked', { dependsOn: ['broken'] }), task('sibling')] }, f.runtime);
    assert.equal(first[0]!.ok, false);
    assert.match(first[0]!.answer, /fixture session create failed/);
    assert.deepEqual(first[1]!.blockedBy, ['broken']);
    assert.equal(first[2]!.ok, true);
    const afterFailure = supervisorFor(f.runtime).snapshot();
    const second = await runSubAgentBatch({ subagents: [task('next')] }, f.runtime);
    assert.equal(second[0]!.ok, true);
    const afterNext = supervisorFor(f.runtime).snapshot();
    assert.equal((await runSubAgentBatch({ subagents: [task('broken')] }, f.runtime))[0]!.ok, true);
    assertIdle(f.runtime);
    assert.equal(afterFailure.running, 0, 'failed session setup must not leave a running entry');
    assert.equal(afterNext.running, 0, 'a new task must not inherit a stale running entry');
    assert.match(afterFailure.units.find(unit => unit.id === 'broken')?.error ?? '', /fixture session create failed/);
  } finally { await f.close(); }
});

test('provider failure blocks only its DAG descendants and a later batch with the same IDs succeeds', async () => {
  let fail = true;
  const f = await fixture(async request => {
    const id = taskId(request);
    if (fail && id === 'bad') throw new Error('fixture permanent provider failure');
    return reply(`done:${id}`);
  });
  const subagents = [task('bad'), task('after', { dependsOn: ['bad'] }), task('good')];
  try {
    const first = await runSubAgentBatch({ subagents, concurrency: 2 }, f.runtime);
    assert.equal(first[0]!.ok, false);
    assert.match(first[0]!.answer, /fixture permanent provider failure/);
    assert.deepEqual(first[1]!.blockedBy, ['bad']);
    assert.equal(first[2]!.ok, true);
    assertIdle(f.runtime);
    fail = false;
    const second = await runSubAgentBatch({ subagents, concurrency: 2 }, f.runtime);
    assert.ok(second.every(result => result.ok));
    assertIdle(f.runtime);
  } finally { await f.close(); }
});

test('parent cancellation stops queued work, releases slots and allows the next round', async () => {
  let cancelled = false;
  const entered = deferred();
  const release = deferred();
  const f = await fixture(async request => {
    entered.resolve();
    await release.promise;
    return reply(`done:${taskId(request)}`);
  });
  f.runtime.cancelRequested = () => cancelled;
  let work: Promise<SubAgentResult[]> | undefined;
  try {
    work = runSubAgentBatch({ concurrency: 1, subagents: [task('active'), task('queued'), task('dependent', { dependsOn: ['active'] })] }, f.runtime);
    await entered.promise;
    cancelled = true;
    release.resolve();
    const results = await work;
    assert.ok(results.every(result => result.cancelled && !result.ok));
    assert.equal(f.events.filter(event => event.phase === 'started').length, 1);
    assertIdle(f.runtime);
    const stopped = supervisorFor(f.runtime).snapshot().units.find(unit => unit.id === 'active');
    cancelled = false;
    assert.equal((await runSubAgentBatch({ subagents: [task('active')] }, f.runtime))[0]!.ok, true);
    assertIdle(f.runtime);
    assert.equal(stopped?.status, 'cancelled', 'supervisor must classify parent cancellation');
  } finally { release.resolve(); await work?.catch(() => undefined); await f.close(); }
});

test('an aborted parent request signal does not create child sessions or leave queued tasks as generic failures', async () => {
  let calls = 0;
  const f = await fixture(async () => { calls += 1; return reply('unreachable'); });
  const controller = new AbortController();
  f.runtime.requestSignal = controller.signal;
  controller.abort();
  try {
    const results = await runSubAgentBatch({ subagents: [task('one'), task('two')] }, f.runtime);
    assert.equal(calls, 0);
    assert.ok(results.every(result => result.cancelled && !result.ok));
    assert.ok(results.every(result => result.sessionId === ''));
    assert.equal(f.events.filter(event => event.phase === 'started').length, 0);
    assertIdle(f.runtime);
    f.runtime.requestSignal = undefined;
    f.runtime.provider.complete = async request => reply(`done:${taskId(request)}`);
    assert.equal((await runSubAgentBatch({ subagents: [task('one')] }, f.runtime))[0]!.ok, true);
    assertIdle(f.runtime);
  } finally { await f.close(); }
});

test('timeout finishes the real runner and frees its path and slot for the next batch', async () => {
  const f = await fixture(async request => {
    await new Promise<void>(resolve => setTimeout(resolve, 35));
    return reply(`done:${taskId(request)}`);
  });
  try {
    const results = await runSubAgentBatch({ concurrency: 1, timeoutMs: 10, subagents: [task('slow', { writePaths: ['src/shared'] }), task('blocked', { dependsOn: ['slow'] })] }, f.runtime);
    assert.equal(results[0]!.timedOut, true);
    assert.deepEqual(results[1]!.blockedBy, ['slow']);
    assertIdle(f.runtime);
    f.runtime.provider.complete = async request => reply(`done:${taskId(request)}`);
    assert.equal((await runSubAgentBatch({ subagents: [task('slow', { writePaths: ['src/shared'] })] }, f.runtime))[0]!.ok, true);
    assertIdle(f.runtime);
  } finally { await f.close(); }
});

test('global budget refuses immediately at its ceiling and release is idempotent across rounds', async () => {
  const releases: Array<() => void> = [];
  const f = await fixture();
  try {
    assert.equal(liveSubagentCount(), 0);
    for (let index = 0; index < MAX_LIVE_SUBAGENTS; index += 1) {
      const slot = reserveSubagentSlot();
      assert.equal(slot.ok, true);
      if (slot.ok) releases.push(slot.release);
    }
    const refusal = reserveSubagentSlot();
    assert.deepEqual(refusal, { ok: false, live: MAX_LIVE_SUBAGENTS, limit: MAX_LIVE_SUBAGENTS });
    const refused = await runSubAgent(task('refused'), f.runtime, new Map());
    assert.equal(refused.ok, false);
    assert.match(refused.answer, /全局子代理并发上限/);
    assert.equal(liveSubagentCount(), MAX_LIVE_SUBAGENTS);
    releases.pop()!();
    const next = await runSubAgent(task('allowed'), f.runtime, new Map());
    assert.equal(next.ok, true);
    assert.equal(liveSubagentCount(), MAX_LIVE_SUBAGENTS - 1);
  } finally {
    for (const release of releases) { release(); release(); }
    assertIdle(f.runtime);
    await f.close();
  }
});

test('a start hook exception releases the acquired slot and the next task can run', async () => {
  const f = await fixture();
  f.runtime.subagentEmit = event => { if (event.phase === 'started') throw new Error('fixture start hook failure'); };
  try {
    const result = await runSubAgentBatch({ subagents: [task('hook-failure')] }, f.runtime);
    assert.equal(result[0]!.ok, false);
    assert.match(result[0]!.answer, /fixture start hook failure/);
    assertIdle(f.runtime);
    f.runtime.subagentEmit = event => f.events.push(event);
    assert.equal((await runSubAgentBatch({ subagents: [task('retry')] }, f.runtime))[0]!.ok, true);
    assertIdle(f.runtime);
  } finally { await f.close(); }
});

test('new runtime from a reopened parent session inherits neither cancellation nor running work', async () => {
  const f = await fixture();
  try {
    const first = await runSubAgentBatch({ subagents: [task('before-restart')] }, f.runtime);
    assert.equal(first[0]!.ok, true);
    await f.runtime.sessions.save(f.runtime.session);
    const reopened = await f.runtime.sessions.load(f.runtime.session.id);
    const { supervisor: _supervisor, ...base } = f.runtime;
    const restarted: AgentRuntime = { ...base, session: reopened, requestSignal: undefined, cancelCurrentTurn: undefined, cancelRequested: () => false };
    assert.equal(supervisorFor(restarted).snapshot().running, 0);
    assert.equal((await runSubAgentBatch({ subagents: [task('before-restart')] }, restarted))[0]!.ok, true);
    assertIdle(restarted);
    assertIdle(f.runtime);
    assert.equal(restarted.session.messages.length, 0);
  } finally { await f.close(); }
});

test('a supervisor observer exception during start cannot leave a running unit after the runner exits', async () => {
  const f = await fixture();
  supervisorFor(f.runtime).onChange = () => { throw new Error('fixture supervisor observer failure'); };
  try {
    const first = await runSubAgentBatch({ subagents: [task('observer-failure')] }, f.runtime);
    assert.equal(first[0]!.ok, false);
    assert.match(first[0]!.answer, /fixture supervisor observer failure/);
    const afterFailure = supervisorFor(f.runtime).snapshot();
    supervisorFor(f.runtime).onChange = undefined;
    assert.equal((await runSubAgentBatch({ subagents: [task('next')] }, f.runtime))[0]!.ok, true);
    assertIdle(f.runtime);
    assert.equal(afterFailure.running, 0);
  } finally { supervisorFor(f.runtime).onChange = undefined; await f.close(); }
});

test('direct runner cancellation between rollover segments does not open another session', async () => {
  let cancelled = false;
  let calls = 0;
  const f = await fixture(async request => {
    calls += 1;
    // The first segment uses its single step on a tool. The next call is its
    // handoff summary, after which the parent cancels before another segment.
    if (request.tools.length === 0) { cancelled = true; return reply('fixture handoff summary'); }
    return { actions: [{ type: 'tool', tool: 'read_file', input: {} }] };
  });
  f.runtime.cancelRequested = () => cancelled;
  const store = f.runtime.sessions.sibling('sessions-subagents');
  const create = store.create.bind(store);
  let sessionsCreated = 0;
  store.create = async input => { sessionsCreated += 1; return create(input); };
  f.runtime.sessions.sibling = () => store;
  try {
    const result = await runSubAgent(task('rollover-cancel', { maxSteps: 1 }), f.runtime, new Map());
    assert.equal(result.ok, false);
    assert.equal(result.cancelled, true);
    assert.equal(sessionsCreated, 1);
    assert.equal(calls, 2);
    assertIdle(f.runtime);
    cancelled = false;
    f.runtime.provider.complete = async request => reply(`done:${taskId(request)}`);
    assert.equal((await runSubAgent(task('rollover-cancel'), f.runtime, new Map())).ok, true);
    assertIdle(f.runtime);
  } finally { await f.close(); }
});

test('global slots cover simultaneous real batches and a refused task can start after they finish', async () => {
  const release = deferred();
  const f = await fixture(async request => { await release.promise; return reply(`done:${taskId(request)}`); });
  const batches: Array<Promise<SubAgentResult[]>> = [];
  try {
    for (let batch = 0; batch < 2; batch += 1) {
      batches.push(runSubAgentBatch({ concurrency: 16, subagents: Array.from({ length: 16 }, (_, index) => task(`batch-${batch}-${index}`)) }, f.runtime));
    }
    await waitUntil(() => liveSubagentCount() === MAX_LIVE_SUBAGENTS, 'real batches did not fill the global budget');
    const refused = await runSubAgentBatch({ subagents: [task('overflow')] }, f.runtime);
    assert.equal(refused[0]!.ok, false);
    assert.match(refused[0]!.answer, /全局子代理并发上限/);
    assert.equal(liveSubagentCount(), MAX_LIVE_SUBAGENTS);
    release.resolve();
    const completed = (await Promise.all(batches)).flat();
    assert.equal(completed.length, 32);
    assert.ok(completed.every(result => result.ok));
    assertIdle(f.runtime);
    assert.equal((await runSubAgentBatch({ subagents: [task('overflow')] }, f.runtime))[0]!.ok, true);
    assertIdle(f.runtime);
  } finally { release.resolve(); await Promise.allSettled(batches); await f.close(); }
});
