import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { runAgentTurn, type AgentRuntime } from '../src/agent/agent.js';
import { ModelRequestError } from '../src/providers/retry.js';
import type { ProviderRequest, ProviderResponse } from '../src/providers/types.js';
import { SessionStore } from '../src/session/store.js';
import { ToolRegistry } from '../src/tools/registry.js';
import type { ToolDefinition, ToolResult } from '../src/tools/types.js';
import { formatResultCard } from '../src/ui/resultCard.js';
import { TerminalUI } from '../src/ui/terminal.js';

type FixtureInput = Record<string, unknown>;
type Execution = ToolResult & { tool: string; input: FixtureInput };

function toolResponse(tool: string, input: FixtureInput, callId: string): ProviderResponse {
  return { actions: [{ type: 'tool', tool, input, callId }] };
}

function finalResponse(content: string): ProviderResponse {
  return { actions: [{ type: 'message', content }] };
}

function stringField(input: FixtureInput, name: string): string {
  const value = input[name];
  assert.equal(typeof value, 'string', `${name} must be a string`);
  return value as string;
}

async function createFixture(context: TestContext, maxSteps = 8) {
  const root = await mkdtemp(join(tmpdir(), 'aicode-task-completion-'));
  context.after(async () => { await rm(root, { recursive: true, force: true }); });
  const sessionDir = join(root, 'sessions');
  const sessions = new SessionStore(sessionDir);
  const session = await sessions.create({ provider: 'mock', model: 'completion-fixture', workspaceRoot: root });
  const responses: Array<ProviderResponse | Error> = [];
  const requests: Array<Pick<ProviderRequest, 'messages'>> = [];
  const executions: Execution[] = [];
  const files = new Map<string, string>();
  const fixtureTool = (
    name: string,
    risk: ToolDefinition['risk'],
    execute: (input: FixtureInput) => ToolResult,
  ): ToolDefinition<FixtureInput> => ({
    name, risk, description: `Task completion ${name} fixture`, inputHint: '{}', autoApprove: true,
    validate(input) {
      assert.ok(input && typeof input === 'object' && !Array.isArray(input));
      return input as FixtureInput;
    },
    async execute(input) {
      const result = execute(input);
      executions.push({ tool: name, input: structuredClone(input), ...structuredClone(result) });
      return result;
    },
  });
  const tools = ToolRegistry.fromTools([
    fixtureTool('create_docx', 'write', input => {
      const path = stringField(input, 'path');
      const body = stringField(input, 'body');
      files.set(path, body);
      return { ok: true, output: `DOCX_CREATED: ${path}\n${body}`, data: { path } };
    }),
    fixtureTool('rename_file', 'write', input => {
      const from = stringField(input, 'from');
      const to = stringField(input, 'to');
      const content = files.get(from);
      if (content === undefined) return { ok: false, output: `RENAME_MISSING: ${from}` };
      files.delete(from);
      files.set(to, content);
      return { ok: true, output: `RENAMED: ${from} -> ${to}`, data: { from, to, path: to } };
    }),
    fixtureTool('read_file', 'read', input => {
      const path = stringField(input, 'path');
      const content = files.get(path);
      return content === undefined
        ? { ok: false, output: `VERIFY_MISSING: ${path}` }
        : { ok: true, output: `VERIFIED: ${path}\n${content}` };
    }),
    fixtureTool('environment_info', 'read', () => ({
      ok: true,
      output: 'ENVIRONMENT_OBSERVED: completion fixture',
      data: { osPlatform: 'fixture-platform', nodeVersion: 'fixture-node', workspaceRoot: root },
    })),
  ]);
  const runtime: AgentRuntime = {
    config: {
      provider: 'mock', model: 'completion-fixture', workspaceRoot: root, sessionDir,
      approval: 'auto', maxSteps, quiet: true, noBanner: true, dispatch: false,
      usageLog: join(root, 'usage.jsonl'),
    },
    provider: {
      name: 'mock', model: 'completion-fixture',
      async complete(request) {
        requests.push(structuredClone({ messages: request.messages }));
        const response = responses.shift();
        assert.ok(response, 'unexpected provider round beyond the scripted task');
        if (response instanceof Error) throw response;
        return response;
      },
    },
    sessions, session, tools, toolScope: 'full', locale: 'en', ui: new TerminalUI({ quiet: true }),
  };
  return { root, runtime, responses, requests, executions, files };
}

type CompletionFixture = Awaited<ReturnType<typeof createFixture>>;

function latestToolOutput(fixture: CompletionFixture, round: number, name: string) {
  return fixture.requests[round - 1]?.messages.filter(message => message.role === 'tool' && message.name === name).at(-1)?.content ?? '';
}

async function assertPersisted(fixture: CompletionFixture) {
  const persisted = await fixture.runtime.sessions.load(fixture.runtime.session.id);
  assert.equal(persisted.toolCalls.length, fixture.executions.length, 'only actual executions produce tool-call records');
  for (const [index, execution] of fixture.executions.entries()) {
    const record = persisted.toolCalls[index]!;
    assert.equal(record.tool, execution.tool);
    assert.deepEqual(record.input, execution.input);
    assert.equal(record.ok, execution.ok);
    assert.ok(record.output.startsWith(execution.output), 'retain actual tool output, including failures');
    assert.deepEqual(record.data, execution.data);
  }
  assert.deepEqual(persisted.finalAnswers, fixture.runtime.session.finalAnswers);
  assert.deepEqual(persisted.toolCalls, JSON.parse(JSON.stringify(fixture.runtime.session.toolCalls)));
  return persisted;
}

test('create_docx runs verification and waits for the explicit final message across three provider rounds', async context => {
  const fixture = await createFixture(context);
  const input = { path: 'report.docx', title: 'Report', body: 'Expected report contents.' };
  const answer = 'The report is ready; its contents were read back and verified.';
  fixture.responses.push(
    toolResponse('create_docx', input, 'create-report'),
    toolResponse('read_file', { path: input.path }, 'verify-report'),
    finalResponse(answer),
  );

  const result = await runAgentTurn(fixture.runtime, 'Complete the report fixture and verify its contents before reporting.');

  assert.equal(fixture.requests.length, 3);
  assert.deepEqual(fixture.executions.map(execution => execution.tool), ['create_docx', 'read_file']);
  assert.ok(fixture.executions.every(execution => execution.ok));
  assert.equal(fixture.files.get(input.path), input.body);
  assert.ok(latestToolOutput(fixture, 2, 'create_docx').includes(`DOCX_CREATED: ${input.path}`));
  assert.ok(latestToolOutput(fixture, 3, 'read_file').includes(`VERIFIED: ${input.path}\n${input.body}`));
  assert.equal(result.ok, true, result.reason);
  assert.equal(result.outcome, 'done');
  assert.equal(result.finalAnswer, answer);
  const persisted = await assertPersisted(fixture);
  assert.deepEqual(persisted.toolCalls.map(call => call.providerCallId), ['create-report', 'verify-report']);
  assert.deepEqual(persisted.finalAnswers, [answer]);
  assert.equal(persisted.lastTurn?.status, 'done');
});

test('rename_file runs verification and waits for the explicit final message across three provider rounds', async context => {
  const fixture = await createFixture(context);
  const input = { from: 'draft.docx', to: 'final.docx' };
  const contents = 'Contents must survive the rename.';
  const answer = 'The document was renamed and its contents were verified at the new path.';
  fixture.files.set(input.from, contents);
  fixture.responses.push(
    toolResponse('rename_file', input, 'rename-report'),
    toolResponse('read_file', { path: input.to }, 'verify-renamed-report'),
    finalResponse(answer),
  );

  const result = await runAgentTurn(fixture.runtime, 'Complete the rename fixture and verify the resulting document.');

  assert.equal(fixture.requests.length, 3);
  assert.deepEqual(fixture.executions.map(execution => execution.tool), ['rename_file', 'read_file']);
  assert.ok(fixture.executions.every(execution => execution.ok));
  assert.equal(fixture.files.has(input.from), false);
  assert.equal(fixture.files.get(input.to), contents);
  assert.ok(latestToolOutput(fixture, 2, 'rename_file').includes(`RENAMED: ${input.from} -> ${input.to}`));
  assert.ok(latestToolOutput(fixture, 3, 'read_file').includes(`VERIFIED: ${input.to}\n${contents}`));
  assert.equal(result.ok, true, result.reason);
  assert.equal(result.outcome, 'done');
  assert.equal(result.finalAnswer, answer);
  const persisted = await assertPersisted(fixture);
  assert.deepEqual(persisted.toolCalls.map(call => call.providerCallId), ['rename-report', 'verify-renamed-report']);
  assert.deepEqual(persisted.finalAnswers, [answer]);
  assert.equal(persisted.lastTurn?.status, 'done');
});

test('failed verification after create_docx invalidates a premature message and can be corrected before final', async context => {
  const fixture = await createFixture(context);
  const input = { path: 'report.docx', title: 'Report', body: 'Verified after correcting the path.' };
  const wrongPath = 'missing-report.docx';
  const prematureAnswer = 'The report is complete.';
  const answer = 'I corrected the verification path and confirmed the report contents.';
  fixture.responses.push(
    toolResponse('create_docx', input, 'create-before-recovery'),
    { actions: [
      { type: 'message', content: prematureAnswer },
      { type: 'tool', tool: 'read_file', input: { path: wrongPath }, callId: 'verify-wrong-path' },
    ] },
    toolResponse('read_file', { path: input.path }, 'verify-correct-path'),
    finalResponse(answer),
  );

  const result = await runAgentTurn(fixture.runtime, 'Complete the report fixture, recover verification errors, and then report.');

  assert.equal(fixture.requests.length, 4);
  assert.deepEqual(fixture.executions.map(execution => [execution.tool, execution.ok]), [
    ['create_docx', true], ['read_file', false], ['read_file', true],
  ]);
  assert.deepEqual(fixture.executions.slice(1).map(execution => execution.input), [{ path: wrongPath }, { path: input.path }]);
  assert.ok(latestToolOutput(fixture, 2, 'create_docx').includes(`DOCX_CREATED: ${input.path}`));
  assert.ok(latestToolOutput(fixture, 3, 'read_file').includes(`VERIFY_MISSING: ${wrongPath}`));
  assert.ok(fixture.requests[2]?.messages.some(message => message.role === 'assistant' && message.content === prematureAnswer),
    'retain the original model message while continuing recovery');
  assert.ok(latestToolOutput(fixture, 4, 'read_file').includes(`VERIFIED: ${input.path}\n${input.body}`));
  assert.equal(result.ok, true, result.reason);
  assert.equal(result.outcome, 'done');
  assert.equal(result.finalAnswer, answer);
  const persisted = await assertPersisted(fixture);
  assert.deepEqual(persisted.toolCalls.map(call => call.providerCallId), [
    'create-before-recovery', 'verify-wrong-path', 'verify-correct-path',
  ]);
  assert.deepEqual(persisted.finalAnswers, [prematureAnswer, answer]);
  assert.equal(persisted.lastTurn?.status, 'done');
});

test('maxSteps one fails after tool success without a final message even when a result card is available', async context => {
  for (const name of ['create_docx', 'environment_info']) {
    const fixture = await createFixture(context, 1);
    const input = name === 'create_docx' ? { path: 'budget.docx', title: 'Budget', body: 'Retain this actual result.' } : {};
    fixture.responses.push(toolResponse(name, input, `budget-${name}`));

    const result = await runAgentTurn(fixture.runtime, 'Complete the budget fixture and provide an explicit final report.');

    assert.equal(fixture.requests.length, 1);
    assert.equal(fixture.executions.length, 1);
    const execution = fixture.executions[0]!;
    assert.equal(execution.tool, name);
    assert.equal(execution.ok, true);
    if (name === 'environment_info') {
      const card = formatResultCard({ tool: name, output: execution.output, data: execution.data, locale: 'en' });
      assert.ok(card && card.includes('Conclusion:'), 'exercise a successful tool that can generate a nonempty conclusion card');
      assert.notEqual(result.finalAnswer, card);
    } else {
      assert.equal(fixture.files.get('budget.docx'), 'Retain this actual result.');
    }
    assert.equal(result.ok, false, `${name} success cannot substitute for task completion`);
    assert.equal(result.outcome, 'failed');
    assert.equal(result.hadTerminalFailure, true);
    assert.match(result.reason ?? '', /max\s*steps|step budget/i);
    assert.equal(result.finalAnswer, result.reason);
    const persisted = await assertPersisted(fixture);
    assert.deepEqual(persisted.toolCalls.map(call => call.providerCallId), [`budget-${name}`]);
    assert.deepEqual(persisted.finalAnswers, [result.reason]);
    assert.equal(persisted.lastTurn?.status, 'failed');
  }
});

test('repeated identical create_docx requests execute once and end in bounded stagnation failure', async context => {
  const maxSteps = 12;
  const fixture = await createFixture(context, maxSteps);
  const input = { path: 'repeat.docx', title: 'Repeated', body: 'Created only once.' };
  fixture.responses.push(...Array.from({ length: maxSteps }, (_, index) =>
    toolResponse('create_docx', { ...input }, `repeated-create-${index + 1}`)));

  const result = await runAgentTurn(fixture.runtime, 'Complete the repeated document fixture and provide the final report.');

  assert.ok(fixture.requests.length > 1, 'duplicate requests must reach the loop instead of reporting immediate completion');
  assert.ok(fixture.requests.length < maxSteps, 'stagnation must stop the loop before the outer step budget');
  assert.equal(fixture.executions.length, 1, 'duplicates must never execute the creation again');
  assert.equal(fixture.executions[0]?.tool, 'create_docx');
  assert.equal(fixture.executions[0]?.ok, true);
  assert.equal(fixture.files.get(input.path), input.body);
  assert.equal(result.ok, false);
  assert.equal(result.outcome, 'failed');
  assert.equal(result.hadTerminalFailure, true);
  assert.match(result.reason ?? '', /repeat|unchanged|progress|stagn|重复|停滞|进展/i);
  assert.doesNotMatch(result.reason ?? '', /max\s*steps|step budget|cooldown|熔断/i);
  assert.equal(result.finalAnswer, result.reason);
  const persisted = await assertPersisted(fixture);
  assert.deepEqual(persisted.toolCalls.map(call => call.providerCallId), ['repeated-create-1']);
  assert.deepEqual(persisted.finalAnswers, [result.reason]);
  assert.equal(persisted.lastTurn?.status, 'failed');
});

test('normal create_docx followed by an explicit final message succeeds in exactly two provider rounds', async context => {
  const fixture = await createFixture(context, 2);
  const input = { path: 'simple.docx', title: 'Simple', body: 'A normal successful creation.' };
  const answer = 'The requested document has been created successfully.';
  fixture.responses.push(
    toolResponse('create_docx', input, 'normal-create'),
    finalResponse(answer),
  );

  const result = await runAgentTurn(fixture.runtime, 'Complete the simple document fixture and report the result.');

  assert.equal(fixture.requests.length, 2);
  assert.deepEqual(fixture.executions.map(execution => execution.tool), ['create_docx']);
  assert.equal(fixture.executions[0]?.ok, true);
  assert.equal(fixture.files.get(input.path), input.body);
  assert.ok(latestToolOutput(fixture, 2, 'create_docx').includes(`DOCX_CREATED: ${input.path}`));
  assert.equal(result.ok, true, result.reason);
  assert.equal(result.outcome, 'done');
  assert.equal(result.finalAnswer, answer);
  const persisted = await assertPersisted(fixture);
  assert.deepEqual(persisted.toolCalls.map(call => call.providerCallId), ['normal-create']);
  assert.deepEqual(persisted.finalAnswers, [answer]);
  assert.equal(persisted.lastTurn?.status, 'done');
});

test('a non-retryable provider error after create_docx retains the artifact but fails the unconfirmed task', async context => {
  const fixture = await createFixture(context);
  const input = { path: 'partial.docx', title: 'Partial', body: 'Preserve the completed creation.' };
  const failure = new ModelRequestError('Completion fixture rejected the follow-up request', false, 400);
  fixture.responses.push(
    toolResponse('create_docx', input, 'create-before-provider-error'),
    failure,
  );

  const result = await runAgentTurn(fixture.runtime, 'Complete the partial artifact fixture and confirm the full result.');

  assert.equal(fixture.requests.length, 2, 'the follow-up error must not retry or bypass the provider');
  assert.deepEqual(fixture.executions.map(execution => execution.tool), ['create_docx']);
  assert.equal(fixture.executions[0]?.ok, true);
  assert.equal(fixture.files.get(input.path), input.body);
  assert.ok(latestToolOutput(fixture, 2, 'create_docx').includes(`DOCX_CREATED: ${input.path}`));
  assert.equal(result.ok, false);
  assert.equal(result.outcome, 'failed');
  assert.equal(result.hadTerminalFailure, true);
  assert.equal(result.suppressUserError, true, 'a preserved tool result must not become a red error banner');
  assert.equal(result.reason, failure.message, 'keep the actual provider error in internal turn state');
  assert.notEqual(result.finalAnswer, result.reason);
  assert.ok(result.finalAnswer?.includes(`DOCX_CREATED: ${input.path}`), 'the partial result remains visible as the normal result card');
  assert.doesNotMatch(result.finalAnswer ?? '', /模型后续请求失败|模型总结时连接中断|Service temporarily unavailable/);
  const persisted = await assertPersisted(fixture);
  assert.deepEqual(persisted.toolCalls.map(call => call.providerCallId), ['create-before-provider-error']);
  assert.deepEqual(persisted.finalAnswers, [result.finalAnswer]);
  assert.equal(persisted.lastTurn?.status, 'failed');
});

test('local fallback preserves its completed operation without claiming a compound task is finished', async context => {
  const fixture = await createFixture(context);
  fixture.runtime.session.providerContinuation = { responseId: 'older-server-response', toolOutputs: [{ callId: 'older-server-call', output: 'Older server context' }] };
  const input = { path: 'fallback.docx', title: 'Fallback', body: 'Keep this artifact through the interrupted task.' };
  fixture.responses.push(
    toolResponse('create_docx', input, 'create-before-local-fallback'),
    new ModelRequestError('LOCAL_FALLBACK_MODEL_REJECTED', false, 400),
  );
  const result = await runAgentTurn(fixture.runtime, '创建文档，然后把名字改成新的报告，之后检查内容。');
  assert.equal(fixture.requests.length, 2);
  assert.deepEqual(fixture.executions.map(execution => execution.tool), ['create_docx', 'rename_file']);
  assert.equal(fixture.executions.every(execution => execution.ok), true);
  assert.equal(fixture.files.get('desktop/新的报告.docx'), input.body);
  assert.equal(result.ok, false);
  assert.equal(result.outcome, 'failed');
  assert.equal(result.suppressUserError, true);
  assert.equal(result.reason, 'LOCAL_FALLBACK_MODEL_REJECTED');
  assert.match(result.finalAnswer ?? '', /结果已保留|results were retained/i);
  assert.doesNotMatch(result.finalAnswer ?? '', /模型请求失败|整体任务尚未确认完成|LOCAL_FALLBACK_MODEL_REJECTED/);
  const persisted = await assertPersisted(fixture);
  assert.equal(persisted.lastTurn?.status, 'failed');
  assert.equal(persisted.providerContinuation, undefined, 'unreported local fallback work must not leave stale server context for the next task');
});

test('empty follow-up messages cannot confirm an artifact task or become final answers', async context => {
  const fixture = await createFixture(context);
  const input = { path: 'empty-followup.docx', title: 'Empty follow-up', body: 'Keep the actual created artifact.' };
  fixture.responses.push(toolResponse('create_docx', input, 'create-before-empty'), finalResponse(''), finalResponse(' '), finalResponse('\n'));
  const result = await runAgentTurn(fixture.runtime, 'Complete the artifact fixture and provide a final verification report.');
  assert.equal(fixture.requests.length, 4);
  assert.equal(result.ok, false);
  assert.equal(result.outcome, 'failed');
  assert.equal(fixture.files.get(input.path), input.body);
  assert.equal(fixture.executions.length, 1);
  assert.deepEqual(fixture.runtime.session.finalAnswers, [result.reason]);
  const persisted = await assertPersisted(fixture);
  assert.equal(persisted.lastTurn?.status, 'failed');
});

test('an explicit maxSteps still stops a planning turn', async context => {
  const fixture = await createFixture(context, 1);
  fixture.runtime.planGoal = 'Inspect the fixture and submit a plan.';
  fixture.responses.push(toolResponse('environment_info', {}, 'planning-observation'));
  const result = await runAgentTurn(fixture.runtime, 'PLAN_REFUSAL: inspect the fixture and submit a plan.');
  assert.equal(fixture.requests.length, 1);
  assert.equal(result.ok, false);
  assert.equal(result.outcome, 'failed');
  assert.equal(fixture.executions.length, 1);
  assert.equal(fixture.runtime.session.toolCalls.length, 1);
  assert.equal(fixture.runtime.session.toolCalls[0]?.ok, true);
  assert.match(result.reason ?? '', /max steps/i);
  assert.equal((await fixture.runtime.sessions.load(fixture.runtime.session.id)).lastTurn?.status, 'failed');
});
