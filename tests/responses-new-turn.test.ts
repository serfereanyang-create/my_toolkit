import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { runAgentTurn, type AgentRuntime } from '../src/agent/agent.js';
import { prepareUserContent } from '../src/cli/attachments.js';
import { createOpenAIResponsesProvider } from '../src/providers/openai-responses.js';
import type { MessagePart, ResponsesContinuation } from '../src/providers/types.js';
import { SessionStore } from '../src/session/store.js';
import { ToolRegistry } from '../src/tools/registry.js';
import { TerminalUI } from '../src/ui/terminal.js';

type WirePart = { type: string; text?: string; image_url?: string };
type WireItem = { type?: string; role?: string; call_id?: string; output?: string; content?: string | WirePart[] };
type WireBody = { input: WireItem[]; previous_response_id?: string };
type FixtureResponse = { id: string; output: unknown[]; output_text?: string };
type Fixture = { runtime: AgentRuntime; bodies: WireBody[]; executed: string[] };

const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a5N8AAAAASUVORK5CYII=';
const imageUrl = `data:image/png;base64,${png}`;
const imagePart: MessagePart = { type: 'image', mediaType: 'image/png', data: png };
const probeName = 'new_turn_probe';

function toolResponse(name: string, responseId: string, callId: string): FixtureResponse {
  return {
    id: responseId,
    output: [{ type: 'function_call', name, call_id: callId, arguments: JSON.stringify(name === 'create_docx'
      ? { path: 'fixture.docx', title: 'Fixture', body: 'No document is written.' }
      : {}) }],
  };
}

function answerResponse(): FixtureResponse {
  return { id: 'resp_new_turn_answer', output_text: 'Fixture complete.', output: [] };
}

function userTexts(body: WireBody): string[] {
  return body.input.flatMap(item => {
    if (item.role !== 'user') return [];
    if (typeof item.content === 'string') return [item.content];
    return (item.content ?? []).filter(part => part.type === 'input_text').map(part => part.text ?? '');
  });
}

function assertUserInput(body: WireBody, prompt: string, images = 0) {
  assert.equal(userTexts(body).filter(text => text === prompt).length, 1, 'the exact prompt must occur once as user input; a system strategy echo does not count');
  const urls = body.input.filter(item => item.role === 'user').flatMap(item => Array.isArray(item.content)
    ? item.content.filter(part => part.type === 'input_image').map(part => part.image_url)
    : []);
  assert.deepEqual(urls, Array.from({ length: images }, () => imageUrl));
  assert.equal(JSON.stringify(body).split(png).length - 1, images, 'attachment bytes must occur exactly once, without duplication elsewhere');
}

function assertNativeOutputs(body: WireBody, continuation: ResponsesContinuation) {
  assert.equal(body.previous_response_id, continuation.responseId, 'server continuation must remain active');
  assert.deepEqual(body.input.filter(item => item.type === 'function_call_output'), continuation.toolOutputs?.map(item => ({
    type: 'function_call_output', call_id: item.callId, output: item.output,
  })));
}

async function withFixture(
  responses: FixtureResponse[],
  verify: (fixture: Fixture) => Promise<void>,
  customProvider = false,
) {
  const root = await mkdtemp(join(tmpdir(), 'aicode-responses-new-turn-'));
  const originalFetch = globalThis.fetch;
  try {
    const sessionDir = join(root, 'sessions');
    const sessions = new SessionStore(sessionDir);
    const session = await sessions.create({ provider: 'openai-responses', model: 'new-turn-fixture', workspaceRoot: root });
    const bodies: WireBody[] = [];
    const executed: string[] = [];
    const endpoint = customProvider ? 'https://relay.example.test/v1' : 'https://api.openai.com/v1';
    globalThis.fetch = async (url, init) => {
      assert.equal(String(url), `${endpoint}/responses`);
      assert.equal(init?.method, 'POST');
      assert.equal(typeof init?.body, 'string');
      bodies.push(JSON.parse(String(init?.body)) as WireBody);
      const response = responses[bodies.length - 1];
      assert.ok(response, 'unexpected retry or extra agent step');
      return new Response(JSON.stringify(response), { status: 200, headers: { 'content-type': 'application/json' } });
    };
    const tools = ToolRegistry.fromTools(['create_docx', probeName].map(name => ({
      name, description: `Local fixture ${name}`, inputHint: '{}', risk: name === 'create_docx' ? 'write' as const : 'read' as const,
      validate: (input: unknown) => input,
      async execute() {
        executed.push(name);
        return { ok: true, output: name === 'create_docx' ? 'FAKE_DOCX_CREATED: fixture.docx' : 'NEW_TURN_PROBE_OK' };
      },
    })));
    const runtime: AgentRuntime = {
      config: {
        provider: 'openai-responses', model: 'new-turn-fixture', workspaceRoot: root, sessionDir,
        approval: 'auto', maxSteps: 4, quiet: true, noBanner: true, customProvider,
      },
      provider: createOpenAIResponsesProvider({ apiKey: 'local-fixture-only', model: 'new-turn-fixture', baseUrl: endpoint }),
      sessions, session, tools, toolScope: 'full', ui: new TerminalUI({ quiet: true }),
    };
    await verify({ runtime, bodies, executed });
    assert.equal(bodies.length, responses.length, 'every scripted response must be consumed');
  } finally {
    globalThis.fetch = originalFetch;
    await rm(root, { recursive: true, force: true });
  }
}

async function leaveDocxOutputsAfterStepBudget(fixture: Fixture): Promise<ResponsesContinuation> {
  const maxSteps = fixture.runtime.config.maxSteps;
  fixture.runtime.config.maxSteps = 1;
  try {
    const result = await runAgentTurn(fixture.runtime, 'Create a Word document.');
    assert.equal(result.ok, false);
    assert.match(result.reason ?? '', /max steps \(1\)/);
  } finally {
    fixture.runtime.config.maxSteps = maxSteps;
  }
  assert.equal(fixture.bodies.length, 1, 'maxSteps=1 must stop before the model final');
  assert.deepEqual(fixture.executed, ['create_docx']);
  const persisted = await fixture.runtime.sessions.load(fixture.runtime.session.id);
  assert.equal(persisted.toolCalls.length, 1);
  assert.equal(persisted.toolCalls[0]!.ok, true);
  assert.equal(persisted.providerContinuation?.responseId, 'resp_budget_docx');
  assert.deepEqual(persisted.providerContinuation?.toolOutputs, [{ callId: 'call_budget_docx', output: persisted.toolCalls[0]!.output }]);
  fixture.runtime.session = persisted;
  return structuredClone(persisted.providerContinuation!);
}

test('native Responses preserves the exact new user prompt after the step budget leaves create_docx outputs', async () => {
  await withFixture([toolResponse('create_docx', 'resp_budget_docx', 'call_budget_docx'), answerResponse()], async fixture => {
    const continuation = await leaveDocxOutputsAfterStepBudget(fixture);
    const prompt = 'NEW_TURN_LITERAL: 请仅回答这一句。\nKeep this second line unchanged.';
    const result = await runAgentTurn(fixture.runtime, prompt);
    assert.equal(result.ok, true, result.reason);
    assert.equal(fixture.bodies.length, 2);
    assertNativeOutputs(fixture.bodies[1]!, continuation);
    assertUserInput(fixture.bodies[1]!, prompt);
    assert.equal(userTexts(fixture.bodies[1]!).includes('Create a Word document.'), false, 'native continuation must not replay the old user prompt');
  });
});

test('native Responses sends the next prompt and image bytes once after create_docx reaches the step budget', async () => {
  await withFixture([toolResponse('create_docx', 'resp_budget_docx', 'call_budget_docx'), answerResponse()], async fixture => {
    const continuation = await leaveDocxOutputsAfterStepBudget(fixture);
    const prompt = 'NEW_IMAGE_AFTER_DOCX: Describe this attached pixel.';
    const result = await runAgentTurn(fixture.runtime, prompt, { parts: [{ type: 'text', text: prompt }, imagePart] });
    assert.equal(result.ok, true, result.reason);
    assertNativeOutputs(fixture.bodies[1]!, continuation);
    assertUserInput(fixture.bodies[1]!, prompt, 1);
    assert.deepEqual(fixture.executed, ['create_docx']);
  });
});

test('native Responses sends new user text and image after a previous turn reaches maxSteps', async () => {
  await withFixture([toolResponse(probeName, 'resp_budget_probe', 'call_budget_probe'), answerResponse()], async fixture => {
    const maxSteps = fixture.runtime.config.maxSteps;
    fixture.runtime.config.maxSteps = 1;
    const first = await runAgentTurn(fixture.runtime, 'Run the fixture probe.');
    assert.equal(first.ok, false);
    assert.match(first.reason ?? '', /max steps \(1\)/);
    assert.deepEqual(fixture.executed, [probeName]);
    assert.equal(fixture.bodies.length, 1);
    const persisted = await fixture.runtime.sessions.load(fixture.runtime.session.id);
    assert.equal(persisted.providerContinuation?.responseId, 'resp_budget_probe');
    assert.equal(persisted.providerContinuation?.toolOutputs?.[0]?.callId, 'call_budget_probe');
    const continuation = structuredClone(persisted.providerContinuation!);
    fixture.runtime.session = persisted;
    fixture.runtime.config.maxSteps = maxSteps;
    const prompt = 'NEW_TURN_AFTER_MAX_STEPS: Inspect this pixel now.';
    const result = await runAgentTurn(fixture.runtime, prompt, { parts: [{ type: 'text', text: prompt }, imagePart] });
    assert.equal(result.ok, true, result.reason);
    assertNativeOutputs(fixture.bodies[1]!, continuation);
    assertUserInput(fixture.bodies[1]!, prompt, 1);
  });
});

test('native Responses sends new input at step zero without repeating it on the same turn tool follow-up', async () => {
  await withFixture([toolResponse(probeName, 'resp_current_probe', 'call_current_probe'), answerResponse()], async fixture => {
    const continuation: ResponsesContinuation = {
      responseId: 'resp_prepared_previous', toolOutputs: [{ callId: 'call_prepared_previous', output: 'PREPARED_OLD_OUTPUT' }],
    };
    fixture.runtime.session.providerContinuation = continuation;
    await fixture.runtime.sessions.save(fixture.runtime.session);
    const prompt = 'NEW_TURN_TOOL_FOLLOWUP: Run the fixture probe and report.';
    const result = await runAgentTurn(fixture.runtime, prompt, { parts: [{ type: 'text', text: prompt }, imagePart] });
    assert.equal(result.ok, true, result.reason);
    assert.equal(fixture.bodies.length, 2);
    assertNativeOutputs(fixture.bodies[0]!, continuation);
    assertUserInput(fixture.bodies[0]!, prompt, 1);
    assert.equal(fixture.bodies[1]!.previous_response_id, 'resp_current_probe');
    assert.deepEqual(fixture.bodies[1]!.input.filter(item => item.type === 'function_call_output'), [{
      type: 'function_call_output', call_id: 'call_current_probe', output: fixture.runtime.session.toolCalls[0]!.output,
    }]);
    assert.equal(userTexts(fixture.bodies[1]!).some(text => text.includes(prompt)), false, 'later steps must not append the original user prompt again');
    assert.equal(JSON.stringify(fixture.bodies[1]).includes(png), false, 'later steps must not repeat the user image');
    assert.deepEqual(fixture.executed, [probeName]);
  });
});

test('custom Responses full replay includes new user prompt and image exactly once after create_docx reaches the step budget', async () => {
  await withFixture([toolResponse('create_docx', 'resp_budget_docx', 'call_budget_docx'), answerResponse()], async fixture => {
    await leaveDocxOutputsAfterStepBudget(fixture);
    const prompt = 'CUSTOM_NEW_TURN_LITERAL: 请查看新附件。';
    const result = await runAgentTurn(fixture.runtime, prompt, { parts: [{ type: 'text', text: prompt }, imagePart] });
    assert.equal(result.ok, true, result.reason);
    const body = fixture.bodies[1]!;
    assert.equal(body.previous_response_id, undefined);
    assert.equal(body.input.some(item => item.type === 'function_call_output'), false);
    assertUserInput(body, prompt, 1);
    assert.equal(userTexts(body).filter(text => text === 'Create a Word document.').length, 1, 'custom endpoints must retain full conversation replay');
    assert.ok(userTexts(body).some(text => text.includes('FAKE_DOCX_CREATED')));
  }, true);
});

test('prepared native continuation accepts real prepared image and txt attachments without matching tool history', async () => {
  await withFixture([answerResponse()], async fixture => {
    const continuation: ResponsesContinuation = {
      responseId: 'resp_arbitrary_ready', status: 'ready', toolOutputs: [{ callId: 'call_arbitrary_ready', output: 'PREPARED_CONTINUATION_READY' }],
    };
    fixture.runtime.session.providerContinuation = continuation;
    await fixture.runtime.sessions.save(fixture.runtime.session);
    assert.equal(fixture.runtime.session.messages.length, 0);
    assert.equal(fixture.runtime.session.toolCalls.length, 0);
    const imagePath = join(fixture.runtime.config.workspaceRoot, 'new-turn.png');
    const textPath = join(fixture.runtime.config.workspaceRoot, 'new-turn.txt');
    const textAttachment = 'TXT_ATTACHMENT_LITERAL: 第二回合附件内容 31749';
    await writeFile(imagePath, Buffer.from(png, 'base64'));
    await writeFile(textPath, textAttachment, 'utf8');
    const prepared = await prepareUserContent({
      text: 'PREPARED_NEW_TURN: Read the attached image and text.', workspaceRoot: fixture.runtime.config.workspaceRoot,
      sessionId: fixture.runtime.session.id, extraPaths: [imagePath, textPath],
    });
    assert.equal(prepared.attachments.length, 2);
    assert.equal(prepared.parts.filter(part => part.type === 'image').length, 1);
    assert.ok(prepared.text.includes(textAttachment));
    const result = await runAgentTurn(fixture.runtime, prepared.text, { parts: prepared.parts, displayText: prepared.displaySummary });
    assert.equal(result.ok, true, result.reason);
    const body = fixture.bodies[0]!;
    assertNativeOutputs(body, continuation);
    assertUserInput(body, prepared.text, 1);
    assert.equal(userTexts(body).join('\n').split(textAttachment).length - 1, 1, 'the txt attachment must reach actual user input once');
    assert.deepEqual(fixture.executed, []);
  });
});

test('native step zero retains the real user input when a failed direct command has appended a tool result', async () => {
  await withFixture([answerResponse()], async fixture => {
    const continuation: ResponsesContinuation = { responseId: 'resp_before_direct_read', toolOutputs: [{ callId: 'call_before_direct_read', output: 'PRIOR_TASK_READY' }] };
    fixture.runtime.session.providerContinuation = continuation;
    fixture.runtime.tools.register({
      name: 'read_file', description: 'Controlled failed direct read', inputHint: '{"path":"file.txt"}', risk: 'read', validate: input => input,
      async execute() {
        fixture.executed.push('read_file');
        return { ok: false, output: 'DIRECT_READ_FAILED: ENOENT missing-fixture.txt' };
      },
    });
    const prompt = '读取 missing-fixture.txt';
    const result = await runAgentTurn(fixture.runtime, prompt);
    assert.equal(result.ok, true, result.reason);
    assert.deepEqual(fixture.executed, ['read_file']);
    assert.equal(fixture.runtime.session.toolCalls[0]?.ok, false);
    assertNativeOutputs(fixture.bodies[0]!, continuation);
    assertUserInput(fixture.bodies[0]!, prompt);
    assert.ok(userTexts(fixture.bodies[0]!).some(text => text.includes('DIRECT_READ_FAILED')));
  });
});

test('native planning continuation retains tool outputs without replaying input or forcing a fixed final call', async () => {
  await withFixture([toolResponse(probeName, 'resp_plan_probe', 'call_plan_probe'), answerResponse()], async fixture => {
    fixture.runtime.planGoal = 'Inspect the fixture and propose a plan.';
    fixture.runtime.config.maxSteps = 2;
    fixture.runtime.tools.register({
      name: 'propose_plan', description: 'Controlled planning submission', inputHint: '{}', risk: 'read', validate: input => input,
      execute: async () => ({ ok: true, output: 'UNEXPECTED_PLAN_EXECUTION' }),
    });
    const prompt = 'PLAN_CONTROL_INPUT: inspect before proposing changes.';
    await runAgentTurn(fixture.runtime, prompt);
    assert.equal(fixture.bodies[1]!.previous_response_id, 'resp_plan_probe');
    assert.equal(userTexts(fixture.bodies[1]!).filter(text => text.includes('<planning-turn-final-call>')).length, 0);
    assert.ok(fixture.bodies[1]!.input.some(item => item.type === 'function_call_output'
      && item.call_id === 'call_plan_probe' && item.output?.includes('NEW_TURN_PROBE_OK')));
    assert.equal(userTexts(fixture.bodies[1]!).filter(text => text.includes(prompt)).length, 0);
    assert.equal(fixture.runtime.session.messages.find(message => message.role === 'user')?.content, prompt, 'planning instructions must not mutate the saved user message');
    assert.ok(userTexts(fixture.bodies[0]!).some(text => text.includes('<planning-turn>')));
  });
});

test('completed local commands invalidate stale server continuation so their history reaches the next model call', async () => {
  await withFixture([answerResponse()], async fixture => {
    fixture.runtime.session.providerContinuation = { responseId: 'resp_before_local_work', toolOutputs: [{ callId: 'call_before_local_work', output: 'OLDER_READY_OUTPUT' }] };
    fixture.runtime.tools.register({
      name: 'read_file', description: 'Controlled completed local read', inputHint: '{"path":"file.txt"}', risk: 'read', validate: input => input,
      async execute() {
        fixture.executed.push('read_file');
        return { ok: true, output: 'LOCAL_READ_CONTEXT_8542' };
      },
    });
    const localPrompt = '读取 completed-fixture.txt';
    const local = await runAgentTurn(fixture.runtime, localPrompt);
    assert.equal(local.ok, true, local.reason);
    assert.equal(fixture.bodies.length, 0, 'an explicit local read should finish without a model call');
    assert.equal(fixture.runtime.session.providerContinuation, undefined);
    const prompt = 'FOLLOW_UP_LOCAL_READ: explain the completed read.';
    const result = await runAgentTurn(fixture.runtime, prompt);
    assert.equal(result.ok, true, result.reason);
    assert.equal(fixture.bodies[0]!.previous_response_id, undefined);
    assertUserInput(fixture.bodies[0]!, prompt);
    assert.equal(userTexts(fixture.bodies[0]!).filter(text => text === localPrompt).length, 1);
    assert.ok(userTexts(fixture.bodies[0]!).some(text => text.includes('LOCAL_READ_CONTEXT_8542')));
    assert.deepEqual(fixture.executed, ['read_file']);
  });
});
