import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { runAgentTurn, type AgentRuntime } from '../src/agent/agent.js';
import type { AgentAction, ProviderName, ProviderRequest, ProviderResponse } from '../src/providers/types.js';
import { SessionStore } from '../src/session/store.js';
import { ToolRegistry } from '../src/tools/registry.js';
import type { ToolDefinition, ToolResult } from '../src/tools/types.js';
import { TerminalUI } from '../src/ui/terminal.js';

type FixtureInput = Record<string, unknown>;
type Execution = { tool: string; input: FixtureInput; output: string };

function toolAction(tool: string, input: FixtureInput, callId: string): AgentAction {
  return { type: 'tool', tool, input, callId };
}

function answer(content = 'Fixture complete.'): ProviderResponse {
  return { actions: [{ type: 'message', content }] };
}

function field(input: FixtureInput, name: string): string {
  const value = input[name];
  assert.equal(typeof value, 'string', `${name} must be a string`);
  return value as string;
}

async function createFixture(context: TestContext, providerName: ProviderName = 'mock') {
  const root = await mkdtemp(join(tmpdir(), 'aicode-turn-reexecution-'));
  context.after(async () => { await rm(root, { recursive: true, force: true }); });
  const sessionDir = join(root, 'sessions');
  const sessions = new SessionStore(sessionDir);
  const session = await sessions.create({ provider: providerName, model: 'reexecution-fixture', workspaceRoot: root });
  const responses: ProviderResponse[] = [];
  const requests: Array<Pick<ProviderRequest, 'messages' | 'continuation'>> = [];
  const executions: Execution[] = [];
  const documents = new Map<string, string>();
  const browser = { clicks: 0, fills: 0, value: '' };
  const fixtureTool = (
    name: string,
    risk: ToolDefinition['risk'],
    execute: (input: FixtureInput) => Promise<ToolResult>,
  ): ToolDefinition<FixtureInput> => ({
    name, risk, description: `Controlled ${name} fixture`, inputHint: '{}',
    autoApprove: true,
    validate(input) {
      assert.ok(input && typeof input === 'object' && !Array.isArray(input));
      return input as FixtureInput;
    },
    async execute(input) {
      const result = await execute(input);
      executions.push({ tool: name, input: structuredClone(input), output: result.output });
      return result;
    },
  });
  const tools = ToolRegistry.fromTools([
    fixtureTool('create_docx', 'write', async input => {
      const path = field(input, 'path');
      const body = field(input, 'body');
      documents.set(path, body);
      return { ok: true, output: `DOCX_FIXTURE_CREATED: ${path}\n${body}` };
    }),
    fixtureTool('read_file', 'read', async input => ({
      ok: true, output: await readFile(join(root, field(input, 'path')), 'utf8'),
    })),
    fixtureTool('write_file', 'write', async input => {
      await writeFile(join(root, field(input, 'path')), field(input, 'content'), 'utf8');
      return { ok: true, output: 'FIXTURE_FILE_UPDATED' };
    }),
    fixtureTool('background_browser_inspect', 'read', async () => ({
      ok: true, output: JSON.stringify(browser),
    })),
    fixtureTool('background_browser_click', 'shell', async () => {
      browser.clicks += 1;
      return { ok: true, output: `FIXTURE_CLICK_${browser.clicks}` };
    }),
    fixtureTool('background_browser_fill', 'shell', async input => {
      browser.fills += 1;
      browser.value = field(input, 'value');
      return { ok: true, output: `FIXTURE_FILL_${browser.fills}: ${browser.value}` };
    }),
  ]);
  const runtime: AgentRuntime = {
    config: {
      provider: providerName, model: 'reexecution-fixture', workspaceRoot: root, sessionDir,
      approval: 'auto', maxSteps: 6, quiet: true, noBanner: true, dispatch: false,
      usageLog: join(root, 'usage.jsonl'),
    },
    provider: {
      name: providerName, model: 'reexecution-fixture',
      async complete(request) {
        requests.push(structuredClone({ messages: request.messages, continuation: request.continuation }));
        const response = responses.shift();
        assert.ok(response, 'unexpected provider call beyond the scripted responses');
        return response;
      },
    },
    sessions, session, tools, toolScope: 'full', ui: new TerminalUI({ quiet: true }),
  };
  return { root, runtime, responses, requests, executions, documents, browser };
}

async function assertExecutions(fixture: Awaited<ReturnType<typeof createFixture>>, names: string[]) {
  assert.deepEqual(fixture.executions.map(execution => execution.tool), names, 'count real fixture executions');
  const persisted = await fixture.runtime.sessions.load(fixture.runtime.session.id);
  assert.deepEqual(persisted.toolCalls.map(call => ({ tool: call.tool, input: call.input, output: call.output })), fixture.executions,
    'persist exactly one ToolCallRecord per real execution, including repeated reads and actions');
  assert.ok(persisted.toolCalls.every(call => call.ok));
  return persisted;
}

test('new turns execute create_docx again for the same path and apply the new body', async context => {
  const fixture = await createFixture(context);
  const original = { path: 'report.docx', title: 'Report', body: 'Original body' };
  const updated = { ...original, body: 'Updated body: 新回合内容' };
  fixture.responses.push(
    { actions: [toolAction('create_docx', original, 'docx-turn-one')] }, answer(),
    { actions: [toolAction('create_docx', updated, 'docx-turn-two')] }, answer(updated.body),
  );
  const first = await runAgentTurn(fixture.runtime, 'Complete fixture phase one.');
  assert.equal(first.ok, true, first.reason);
  assert.equal(fixture.documents.get(original.path), original.body);
  fixture.runtime.session = await fixture.runtime.sessions.load(fixture.runtime.session.id);
  const second = await runAgentTurn(fixture.runtime, 'Complete fixture phase two.');
  assert.equal(second.ok, true, second.reason);
  assert.equal(fixture.documents.get(updated.path), updated.body, 'the second turn must replace the body');
  const persisted = await assertExecutions(fixture, ['create_docx', 'create_docx']);
  assert.deepEqual(persisted.toolCalls.map(call => call.input), [original, updated]);
  assert.equal(fixture.requests.length, 4);
  assert.match(second.finalAnswer ?? '', /Updated body: 新回合内容/);
});

test('same-turn create_docx calls with the same path and different bodies both execute', async context => {
  const fixture = await createFixture(context);
  const original = { path: 'report.docx', title: 'Report', body: 'First version' };
  const updated = { ...original, body: 'Second version' };
  fixture.responses.push(
    { actions: [
      toolAction('create_docx', original, 'docx-body-one'),
      toolAction('create_docx', updated, 'docx-body-two'),
    ] },
    answer(updated.body),
  );
  const result = await runAgentTurn(fixture.runtime, 'Complete the document fixture.');
  assert.equal(result.ok, true, result.reason);
  assert.equal(fixture.documents.get(updated.path), updated.body);
  await assertExecutions(fixture, ['create_docx', 'create_docx']);
  assert.equal(fixture.requests.length, 2);
  assert.match(result.finalAnswer ?? '', /Second version/);
});

test('same-turn exact create_docx input executes once even when object keys are reordered', async context => {
  const fixture = await createFixture(context);
  const original = { path: 'report.docx', title: 'Report', body: 'Only body', format: { font: 'SimSun', size: '小四' } };
  const reordered = { format: { size: '小四', font: 'SimSun' }, body: original.body, title: original.title, path: original.path };
  assert.notEqual(JSON.stringify(original), JSON.stringify(reordered));
  assert.deepEqual(original, reordered);
  fixture.responses.push(
    { actions: [
      toolAction('create_docx', original, 'docx-exact-one'),
      toolAction('create_docx', reordered, 'docx-exact-two'),
    ] },
    answer(),
  );
  const result = await runAgentTurn(fixture.runtime, 'Complete the duplicate document fixture.');
  assert.equal(result.ok, true, result.reason);
  assert.equal(fixture.documents.get(original.path), original.body);
  const persisted = await assertExecutions(fixture, ['create_docx']);
  assert.deepEqual(persisted.toolCalls.map(call => call.providerCallId), ['docx-exact-one']);
  assert.equal(fixture.requests.length, 2);
});

test('identical read_file input in a later turn observes an external file update', async context => {
  const fixture = await createFixture(context);
  const input = { path: 'state.txt' };
  const path = join(fixture.root, input.path);
  await writeFile(path, 'BEFORE_EXTERNAL_UPDATE', 'utf8');
  fixture.responses.push(
    { actions: [toolAction('read_file', input, 'read-turn-one')] }, answer(),
    { actions: [toolAction('read_file', { ...input }, 'read-turn-two')] }, answer(),
  );
  const first = await runAgentTurn(fixture.runtime, 'Complete fixture phase one.');
  assert.equal(first.ok, true, first.reason);
  assert.equal(fixture.executions[0]?.output, 'BEFORE_EXTERNAL_UPDATE');
  await writeFile(path, 'AFTER_EXTERNAL_UPDATE', 'utf8');
  fixture.runtime.session = await fixture.runtime.sessions.load(fixture.runtime.session.id);
  const second = await runAgentTurn(fixture.runtime, 'Complete fixture phase two.');
  assert.equal(second.ok, true, second.reason);
  const persisted = await assertExecutions(fixture, ['read_file', 'read_file']);
  assert.deepEqual(persisted.toolCalls.map(call => call.output), ['BEFORE_EXTERNAL_UPDATE', 'AFTER_EXTERNAL_UPDATE']);
  assert.equal(fixture.requests.length, 4);
  assert.equal(fixture.requests[3]?.messages.filter(message => message.role === 'tool').at(-1)?.content, 'AFTER_EXTERNAL_UPDATE');
});

test('read then write then identical read in one turn observes the new file state', async context => {
  const fixture = await createFixture(context);
  const input = { path: 'state.txt' };
  await writeFile(join(fixture.root, input.path), 'BEFORE_WRITE', 'utf8');
  fixture.responses.push(
    { actions: [toolAction('read_file', input, 'state-read-one')] },
    { actions: [toolAction('write_file', { ...input, content: 'AFTER_WRITE' }, 'state-write')] },
    { actions: [toolAction('read_file', { ...input }, 'state-read-two')] },
    answer(),
  );
  const result = await runAgentTurn(fixture.runtime, 'Complete the state transition fixture.');
  assert.equal(result.ok, true, result.reason);
  const persisted = await assertExecutions(fixture, ['read_file', 'write_file', 'read_file']);
  assert.deepEqual(persisted.toolCalls.filter(call => call.tool === 'read_file').map(call => call.output), ['BEFORE_WRITE', 'AFTER_WRITE']);
  assert.equal(await readFile(join(fixture.root, input.path), 'utf8'), 'AFTER_WRITE');
  assert.equal(fixture.requests.length, 4);
  assert.equal(fixture.requests[3]?.messages.filter(message => message.role === 'tool').at(-1)?.content, 'AFTER_WRITE');
});

test('same-turn repeated browser inspections, clicks and identical input actions really execute', async context => {
  const fixture = await createFixture(context);
  const inspect = { browserId: 'fixture-browser' };
  const click = { browserId: 'fixture-browser', selector: '#increment' };
  const fill = { browserId: 'fixture-browser', selector: '#value', value: 'Repeated input' };
  fixture.responses.push(
    { actions: [toolAction('background_browser_inspect', inspect, 'inspect-one'), toolAction('background_browser_click', click, 'click-one')] },
    { actions: [toolAction('background_browser_inspect', { ...inspect }, 'inspect-two'), toolAction('background_browser_click', { ...click }, 'click-two'), toolAction('background_browser_fill', fill, 'fill-one')] },
    { actions: [toolAction('background_browser_fill', { ...fill }, 'fill-two')] },
    answer(),
  );
  const result = await runAgentTurn(fixture.runtime, 'Complete the browser fixture sequence.');
  assert.equal(result.ok, true, result.reason);
  assert.deepEqual(fixture.browser, { clicks: 2, fills: 2, value: fill.value });
  const persisted = await assertExecutions(fixture, [
    'background_browser_inspect', 'background_browser_click', 'background_browser_inspect',
    'background_browser_click', 'background_browser_fill', 'background_browser_fill',
  ]);
  assert.deepEqual(persisted.toolCalls.filter(call => call.tool === 'background_browser_inspect').map(call => JSON.parse(call.output)), [
    { clicks: 0, fills: 0, value: '' }, { clicks: 1, fills: 0, value: '' },
  ]);
  assert.equal(fixture.requests.length, 4);
});

test('native Responses preserves outputs for both duplicate callIds with only one execution record', async context => {
  const fixture = await createFixture(context, 'openai-responses');
  const original = { path: 'report.docx', title: 'Report', body: 'Native duplicate body' };
  const reordered = { body: original.body, path: original.path, title: original.title };
  fixture.responses.push(
    { actions: [toolAction('create_docx', original, 'native-docx-one'), toolAction('create_docx', reordered, 'native-docx-two')], continuation: { responseId: 'resp-native-duplicates' } },
    answer(),
  );
  const result = await runAgentTurn(fixture.runtime, 'Complete the native document fixture.');
  assert.equal(result.ok, true, result.reason);
  assert.equal(fixture.requests.length, 2);
  const persisted = await assertExecutions(fixture, ['create_docx']);
  const output = fixture.executions[0]!.output;
  const expectedOutputs = [{ callId: 'native-docx-one', output }, { callId: 'native-docx-two', output }];
  assert.deepEqual(persisted.toolCalls.map(call => call.providerCallId), ['native-docx-one']);
  assert.equal(fixture.requests[1]?.continuation?.responseId, 'resp-native-duplicates');
  assert.deepEqual(fixture.requests[1]?.continuation?.toolOutputs, expectedOutputs, 'both function outputs must reach the next native provider request');
  await assertExecutions(fixture, ['create_docx']);
});
