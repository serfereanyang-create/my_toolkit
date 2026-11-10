import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { runAgentTurn, type AgentRuntime } from '../src/agent/agent.js';
import type { MessagePart, Provider } from '../src/providers/types.js';
import { SessionStore } from '../src/session/store.js';
import { createBackgroundBrowserTools } from '../src/tools/backgroundBrowser.js';
import { ToolRegistry } from '../src/tools/registry.js';
import type { ToolDefinition } from '../src/tools/types.js';
import { TerminalUI } from '../src/ui/terminal.js';

type ObservationInput = { candidate: string };
type ObservationTool = ToolDefinition<ObservationInput>;

function observationTool(name: string, execute: ObservationTool['execute']): ObservationTool {
  return {
    name,
    description: 'Observation progress regression fixture',
    inputHint: '{"candidate":"string"}',
    risk: 'read',
    validate(input) {
      if (!input || typeof input !== 'object' || !('candidate' in input) || typeof input.candidate !== 'string') {
        throw new Error('candidate must be a string');
      }
      return { candidate: input.candidate };
    },
    execute,
  };
}

async function makeRuntime(root: string, provider: Provider, tools: ToolDefinition[]): Promise<AgentRuntime> {
  const sessionDir = join(root, 'sessions');
  const sessions = new SessionStore(sessionDir);
  const session = await sessions.create({ provider: 'openai', model: 'test-model', workspaceRoot: root });
  return {
    config: {
      workspaceRoot: root,
      sessionDir,
      provider: 'openai',
      model: 'test-model',
      approval: 'auto',
      maxSteps: 12,
      noBanner: true,
      quiet: true,
    },
    provider,
    sessions,
    session,
    tools: ToolRegistry.fromTools(tools),
    ui: new TerminalUI({ quiet: true }),
    toolScope: 'full',
    locale: 'en',
  };
}

async function assertPersisted(runtime: AgentRuntime) {
  const persisted = await runtime.sessions.load(runtime.session.id);
  assert.deepEqual(persisted.toolCalls, JSON.parse(JSON.stringify(runtime.session.toolCalls)));
  assert.deepEqual(persisted.finalAnswers, runtime.session.finalAnswers);
}

test('identical successful reads execute and persist four times before three unchanged observations stop the turn', async () => {
  const root = await mkdtemp(join(tmpdir(), 'aicode-observation-fixed-'));
  const input = { candidate: root };
  const executed: ObservationInput[] = [];
  const tool = observationTool('observation_progress_fixed_read', async (candidate) => {
    executed.push(candidate);
    return { ok: true, output: 'The fixture remains unchanged.', data: { revision: 1 } };
  });
  let providerCalls = 0;
  const provider: Provider = {
    name: 'openai',
    model: 'test-model',
    async complete() {
      providerCalls += 1;
      return { actions: [{ type: 'tool', tool: tool.name, input, callId: `fixed-${providerCalls}` }] };
    },
  };

  try {
    const runtime = await makeRuntime(root, provider, [tool]);
    const result = await runAgentTurn(runtime, 'Observe the fixture candidate until it changes.');
    assert.equal(providerCalls, 4, 'the first observation is progress; only the next three are unchanged');
    assert.deepEqual(executed, Array.from({ length: 4 }, () => input), 'every read must really execute');
    assert.deepEqual(runtime.session.toolCalls.map((call) => ({
      tool: call.tool, input: call.input, ok: call.ok, output: call.output, providerCallId: call.providerCallId,
    })), Array.from({ length: 4 }, (_, index) => ({
      tool: tool.name, input, ok: true, output: 'The fixture remains unchanged.', providerCallId: `fixed-${index + 1}`,
    })));
    assert.equal(new Set(runtime.session.toolCalls.map((call) => call.id)).size, 4);
    assert.equal(runtime.session.messages.filter((message) => message.role === 'tool' && message.name === tool.name).length, 4);
    assert.equal(result.ok, false);
    assert.equal(result.outcome, 'failed');
    assert.equal(result.hadTerminalFailure, true);
    assert.match(result.reason ?? '', /repeat|unchanged|progress|stagn|重复|停滞|进展/i);
    assert.doesNotMatch(result.reason ?? '', /max\s*steps|step budget|cooldown|熔断/i);
    assert.equal(result.finalAnswer, result.reason);
    assert.deepEqual(runtime.session.finalAnswers, [result.reason]);
    await assertPersisted(runtime);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('same-input reads with five changing observations keep executing and reach the final answer', async () => {
  const root = await mkdtemp(join(tmpdir(), 'aicode-observation-changing-'));
  const input = { candidate: root };
  const executed: ObservationInput[] = [];
  const observedOutputs: string[] = [];
  const tool = observationTool('observation_progress_changing_read', async (candidate) => {
    executed.push(candidate);
    return { ok: true, output: `Fixture revision ${executed.length}.`, data: { revision: executed.length } };
  });
  const finalAnswer = 'Observed all five fixture revisions.';
  let providerCalls = 0;
  const provider: Provider = {
    name: 'openai',
    model: 'test-model',
    async complete(request) {
      providerCalls += 1;
      const latest = request.messages.filter((message) => message.role === 'tool' && message.name === tool.name).at(-1);
      if (latest) observedOutputs.push(latest.content);
      if (providerCalls <= 5) {
        return { actions: [{ type: 'tool', tool: tool.name, input, callId: `changing-${providerCalls}` }] };
      }
      return { actions: [{ type: 'message', content: finalAnswer }] };
    },
  };

  try {
    const runtime = await makeRuntime(root, provider, [tool]);
    const result = await runAgentTurn(runtime, 'Observe five revisions of the fixture candidate and report.');
    assert.equal(providerCalls, 6);
    assert.deepEqual(executed, Array.from({ length: 5 }, () => input));
    assert.deepEqual(observedOutputs, Array.from({ length: 5 }, (_, index) => `Fixture revision ${index + 1}.`));
    assert.deepEqual(runtime.session.toolCalls.map((call) => ({ input: call.input, ok: call.ok, output: call.output, providerCallId: call.providerCallId })),
      Array.from({ length: 5 }, (_, index) => ({ input, ok: true, output: `Fixture revision ${index + 1}.`, providerCallId: `changing-${index + 1}` })));
    assert.equal(result.ok, true);
    assert.equal(result.outcome, 'done');
    assert.equal(result.reason, undefined);
    assert.equal(result.finalAnswer, finalAnswer);
    assert.deepEqual(runtime.session.finalAnswers, [finalAnswer]);
    await assertPersisted(runtime);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('identical screenshot PNGs at new paths remain unchanged observations through the real image-parts conversion', async () => {
  const root = await mkdtemp(join(tmpdir(), 'aicode-observation-screenshot-'));
  const input = { browserId: `observation-browser-${root}` };
  const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';
  const paths: string[] = [];
  const seenImages: MessagePart[] = [];
  const tool = createBackgroundBrowserTools(async (name, candidate) => {
    assert.equal(name, 'background_browser_screenshot');
    assert.deepEqual(candidate, input);
    const path = `.aicode/screenshots/observation-${paths.length + 1}.png`;
    paths.push(path);
    return {
      ok: true,
      output: `Captured screenshot ${path}.`,
      data: { browserId: input.browserId, hidden: true, computerImage: { mediaType: 'image/png', data: png, path } },
    };
  }).find((candidate) => candidate.name === 'background_browser_screenshot');
  assert.ok(tool);
  let providerCalls = 0;
  const provider: Provider = {
    name: 'openai',
    model: 'test-model',
    async complete(request) {
      providerCalls += 1;
      const latest = request.messages.filter((message) => message.role === 'tool' && message.name === tool.name).at(-1);
      if (latest) {
        const image = latest.parts?.find((part) => part.type === 'image');
        assert.ok(image, 'the real agent must attach the screenshot to the follow-up provider request');
        seenImages.push({ ...image });
      }
      return { actions: [{ type: 'tool', tool: tool.name, input, callId: `screenshot-${providerCalls}` }] };
    },
  };

  try {
    const runtime = await makeRuntime(root, provider, [tool]);
    const result = await runAgentTurn(runtime, 'Observe the hidden fixture page until its image changes.');
    assert.equal(providerCalls, 4);
    assert.deepEqual(paths, Array.from({ length: 4 }, (_, index) => `.aicode/screenshots/observation-${index + 1}.png`));
    assert.deepEqual(seenImages, paths.slice(0, 3).map((path) => ({ type: 'image', mediaType: 'image/png', data: png, path })));
    assert.deepEqual(runtime.session.toolCalls.map((call) => ({
      input: call.input, ok: call.ok, output: call.output, data: call.data, providerCallId: call.providerCallId,
    })), paths.map((path, index) => ({
      input, ok: true, output: `Captured screenshot ${path}.`,
      data: { browserId: input.browserId, hidden: true, computerImage: { mediaType: 'image/png', path } },
      providerCallId: `screenshot-${index + 1}`,
    })));
    const latest = runtime.session.messages.filter((message) => message.role === 'tool' && message.name === tool.name).at(-1);
    assert.deepEqual(latest?.parts?.find((part) => part.type === 'image'), {
      type: 'image', mediaType: 'image/png', data: png, path: paths[3],
    });
    assert.equal(result.ok, false);
    assert.equal(result.outcome, 'failed');
    assert.match(result.reason ?? '', /repeat|unchanged|progress|stagn|重复|停滞|进展/i);
    assert.doesNotMatch(result.reason ?? '', /max\s*steps|step budget|cooldown|熔断/i);
    await assertPersisted(runtime);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('an immediate nonretryable provider failure in a new turn cannot recover an older successful observation', async () => {
  const root = await mkdtemp(join(tmpdir(), 'aicode-observation-old-turn-'));
  const input = { candidate: root };
  const oldOutput = 'OLD_TURN_ONLY_OBSERVATION';
  const oldAnswer = 'The previous fixture task finished.';
  const failure = Object.assign(new Error('OBSERVATION_NEW_TURN_PROVIDER_REJECTED'), { retryable: false });
  let executions = 0;
  let providerCalls = 0;
  const tool = observationTool('observation_progress_old_turn_read', async () => {
    executions += 1;
    return { ok: true, output: oldOutput };
  });
  const provider: Provider = {
    name: 'openai',
    model: 'test-model',
    async complete() {
      providerCalls += 1;
      if (providerCalls === 1) return { actions: [{ type: 'tool', tool: tool.name, input, callId: 'old-only-1' }] };
      if (providerCalls === 2) return { actions: [{ type: 'message', content: oldAnswer }] };
      throw failure;
    },
  };

  try {
    const runtime = await makeRuntime(root, provider, [tool]);
    const previous = await runAgentTurn(runtime, 'Observe the previous fixture candidate and report.');
    assert.equal(previous.ok, true);
    assert.equal(previous.finalAnswer, oldAnswer);
    const previousCalls = structuredClone(runtime.session.toolCalls);
    assert.equal(previousCalls.length, 1);
    const result = await runAgentTurn(runtime, 'Inspect a separate candidate for a new fixture task.');
    assert.equal(providerCalls, 3, 'a nonretryable provider error must not be retried');
    assert.equal(executions, 1, 'no tool ran during the new turn');
    assert.deepEqual(runtime.session.toolCalls, previousCalls);
    assert.equal(result.ok, false);
    assert.equal(result.outcome, 'failed');
    assert.equal(result.hadTerminalFailure, true);
    assert.ok(result.finalAnswer?.includes(failure.message));
    assert.ok(!result.finalAnswer?.includes(oldOutput), 'an old successful observation cannot become the new task conclusion');
    assert.ok(!result.finalAnswer?.includes(oldAnswer));
    assert.equal(result.finalAnswer, result.reason);
    assert.deepEqual(runtime.session.finalAnswers, [oldAnswer, result.finalAnswer]);
    await assertPersisted(runtime);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('provider failure retains the successful current-turn result without marking the task complete or mixing older observations', async () => {
  const root = await mkdtemp(join(tmpdir(), 'aicode-observation-current-turn-'));
  const oldInput = { candidate: `${root}-old` };
  const currentInput = { candidate: `${root}-current` };
  const oldOutput = 'OLD_OBSERVATION_MUST_STAY_IN_HISTORY';
  const currentOutput = 'CURRENT_TURN_VERIFIED_OBSERVATION';
  const oldAnswer = 'The earlier fixture task finished.';
  const failure = Object.assign(new Error('OBSERVATION_FOLLOWUP_PROVIDER_REJECTED'), { retryable: false });
  const executed: ObservationInput[] = [];
  let providerCalls = 0;
  const tool = observationTool('observation_progress_current_turn_read', async (input) => {
    executed.push(input);
    return { ok: true, output: input.candidate === currentInput.candidate ? currentOutput : oldOutput };
  });
  const provider: Provider = {
    name: 'openai',
    model: 'test-model',
    async complete() {
      providerCalls += 1;
      if (providerCalls === 1) return { actions: [{ type: 'tool', tool: tool.name, input: oldInput, callId: 'history-1' }] };
      if (providerCalls === 2) return { actions: [{ type: 'message', content: oldAnswer }] };
      if (providerCalls === 3) return { actions: [{ type: 'tool', tool: tool.name, input: currentInput, callId: 'current-1' }] };
      throw failure;
    },
  };

  try {
    const runtime = await makeRuntime(root, provider, [tool]);
    const previous = await runAgentTurn(runtime, 'Observe the earlier fixture candidate and report.');
    assert.equal(previous.ok, true);
    const previousCalls = structuredClone(runtime.session.toolCalls);
    const result = await runAgentTurn(runtime, 'Observe the current fixture candidate and report its result.');
    assert.equal(providerCalls, 4);
    assert.deepEqual(executed, [oldInput, currentInput]);
    assert.deepEqual(runtime.session.toolCalls.slice(0, previousCalls.length), previousCalls);
    assert.deepEqual(runtime.session.toolCalls.map((call) => ({ input: call.input, ok: call.ok, output: call.output, providerCallId: call.providerCallId })), [
      { input: oldInput, ok: true, output: oldOutput, providerCallId: 'history-1' },
      { input: currentInput, ok: true, output: currentOutput, providerCallId: 'current-1' },
    ]);
    assert.equal(result.ok, false);
    assert.equal(result.outcome, 'failed');
    assert.ok(result.finalAnswer?.includes(currentOutput));
    assert.ok(result.finalAnswer?.includes(failure.message));
    assert.ok(!result.finalAnswer?.includes(oldOutput));
    assert.ok(!result.finalAnswer?.includes(oldAnswer));
    assert.deepEqual(runtime.session.finalAnswers, [oldAnswer, result.finalAnswer]);
    await assertPersisted(runtime);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('a final answer after repeated stable reads is not overwritten by the stagnation guard', async () => {
  const root = await mkdtemp(join(tmpdir(), 'aicode-observation-conclusion-'));
  let executions = 0;
  let providerCalls = 0;
  const tool = observationTool('observation_progress_conclusion', async () => {
    executions += 1;
    return { ok: true, output: 'Stable observation' };
  });
  const provider: Provider = {
    name: 'openai', model: 'test-model', async complete() {
      providerCalls += 1;
      return providerCalls <= 3
        ? { actions: [{ type: 'tool', tool: tool.name, input: { candidate: 'same' } }] }
        : { actions: [{ type: 'message', content: 'The observation remained stable; verification is complete.' }] };
    },
  };
  try {
    const runtime = await makeRuntime(root, provider, [tool]);
    const result = await runAgentTurn(runtime, 'Verify the fixture observation and then report its stable state.');
    assert.equal(result.ok, true, result.reason);
    assert.equal(providerCalls, 4);
    assert.equal(executions, 3);
    assert.match(result.finalAnswer ?? '', /verification is complete/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('native stagnation stop retains the latest completed function output for the next turn', async () => {
  const root = await mkdtemp(join(tmpdir(), 'aicode-observation-continuation-'));
  let providerCalls = 0;
  const tool = observationTool('observation_progress_continuation', async () => ({ ok: true, output: 'UNCHANGED_NATIVE_VALUE' }));
  const provider: Provider = {
    name: 'openai-responses', model: 'test-model', async complete() {
      providerCalls += 1;
      return {
        actions: [{ type: 'tool', tool: tool.name, input: { candidate: 'same' }, callId: `observation-${providerCalls}` }],
        continuation: { responseId: `observation-response-${providerCalls}` },
      };
    },
  };
  try {
    const runtime = await makeRuntime(root, provider, [tool]);
    runtime.config.provider = 'openai-responses';
    const result = await runAgentTurn(runtime, 'Inspect the unchanged native observation.');
    assert.equal(result.ok, false);
    assert.equal(providerCalls, 4);
    assert.deepEqual(runtime.session.providerContinuation, {
      responseId: 'observation-response-4', toolOutputs: [{ callId: 'observation-4', output: 'UNCHANGED_NATIVE_VALUE' }],
    });
    assert.deepEqual((await runtime.sessions.load(runtime.session.id)).providerContinuation, runtime.session.providerContinuation);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
