import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import type { AgentMessage, MessagePart, ResponsesContinuation } from '../src/providers/types.js';
import { SessionStore, type SessionRecord } from '../src/session/store.js';

async function createFixture(context: TestContext) {
  const workspace = await mkdtemp(join(tmpdir(), 'aicode-session-call-identity-'));
  context.after(() => rm(workspace, { recursive: true, force: true }));
  const directory = join(workspace, 'sessions');
  const store = new SessionStore(directory);
  const session = await store.create({ provider: 'openai-responses', model: 'test-model', workspaceRoot: workspace });
  const readSaved = async (): Promise<SessionRecord> => JSON.parse(await readFile(store.filePath(session.id), 'utf8'));
  return { directory, store, session, readSaved };
}

const toolMessage: AgentMessage = {
  role: 'tool',
  name: 'computer_screenshot',
  content: 'Screenshot captured',
  createdAt: '2026-10-30T00:00:00.000Z',
};

test('appendToolCall preserves providerCallId on the tool message through save and reload', async (context) => {
  const { directory, store, session, readSaved } = await createFixture(context);
  const record = await store.appendToolCall(session, {
    tool: toolMessage.name!, input: {}, ok: true, output: toolMessage.content, providerCallId: 'call_saved',
  });

  assert.equal(record.providerCallId, 'call_saved');
  assert.equal(session.messages[0].providerCallId, 'call_saved');
  assert.equal((await readSaved()).messages[0].providerCallId, 'call_saved');
  const reloaded = await new SessionStore(directory).load(session.id);
  assert.deepEqual(reloaded.messages, session.messages);
  assert.equal(reloaded.toolCalls[0].providerCallId, 'call_saved');
  await store.save(reloaded);
  assert.equal((await store.load(session.id)).messages.length, 1);
});

test('legacy tool messages keep their missing ID even when the call record has one', async (context) => {
  const { directory, store, session, readSaved } = await createFixture(context);
  session.messages.push({ ...toolMessage });
  session.toolCalls.push({
    id: 'tool_legacy', tool: toolMessage.name!, input: {}, ok: true, output: toolMessage.content,
    providerCallId: 'call_record_only', createdAt: toolMessage.createdAt,
  });
  await writeFile(store.filePath(session.id), JSON.stringify(session), 'utf8');

  const reloaded = await new SessionStore(directory).load(session.id);
  assert.deepEqual(reloaded.messages, [toolMessage]);
  assert.equal(Object.hasOwn(reloaded.messages[0], 'providerCallId'), false);
  await store.save(reloaded);
  assert.deepEqual((await readSaved()).messages, [toolMessage]);

  const record = await store.appendToolCall(reloaded, { tool: 'read_file', input: {}, ok: true, output: 'legacy output' });
  assert.equal(Object.hasOwn(record, 'providerCallId'), false);
  const saved = await store.load(session.id);
  assert.equal(saved.messages.length, 2);
  assert.equal(saved.messages.every((message) => !Object.hasOwn(message, 'providerCallId')), true);
  assert.deepEqual(saved.messages[0], toolMessage);
});

test('saving identical tool messages at one timestamp retains distinct provider call IDs', async (context) => {
  const { store, session, readSaved } = await createFixture(context);
  const messages = ['call_first', 'call_second'].map((providerCallId) => ({ ...toolMessage, providerCallId }));
  session.messages.push(...messages);

  await store.save(session);
  assert.deepEqual(session.messages, messages);
  assert.deepEqual((await readSaved()).messages, messages);
  const reloaded = await store.load(session.id);
  assert.deepEqual(reloaded.messages, messages);
  await store.save(reloaded);
  assert.deepEqual((await store.load(session.id)).messages, messages);
});

test('stale store copies merge identical tool results by provider call ID without duplicating a replay', async (context) => {
  const { directory, store, session } = await createFixture(context);
  const otherStore = new SessionStore(directory);
  const first = await store.load(session.id);
  const second = await otherStore.load(session.id);
  const messages = ['call_first', 'call_second'].map((providerCallId) => ({ ...toolMessage, providerCallId }));
  first.messages.push(messages[0]);
  second.messages.push(messages[1]);

  await store.save(first);
  await otherStore.save(second);
  assert.deepEqual(second.messages, messages);
  assert.deepEqual((await store.load(session.id)).messages, messages);
  await store.save(first);
  await otherStore.save(second);
  assert.deepEqual((await store.load(session.id)).messages, messages);
});

test('an identified tool message does not replace an otherwise identical legacy message', async (context) => {
  const { store, session } = await createFixture(context);
  session.messages.push({ ...toolMessage });
  await store.save(session);
  session.messages.push({ ...toolMessage, providerCallId: 'call_identified' });
  await store.save(session);

  const reloaded = await store.load(session.id);
  assert.deepEqual(reloaded.messages, [toolMessage, { ...toolMessage, providerCallId: 'call_identified' }]);
  assert.equal(Object.hasOwn(reloaded.messages[0], 'providerCallId'), false);
});

test('screenshot parts persist only on the identified message, outside call records and continuation', async (context) => {
  const { directory, store, session, readSaved } = await createFixture(context);
  const imageData = Buffer.from('screenshot payload belongs only to the message').toString('base64');
  const parts: MessagePart[] = [
    { type: 'text', text: 'Screenshot captured' },
    { type: 'image', mediaType: 'image/png', data: imageData, path: 'screen.png' },
  ];
  const continuation: ResponsesContinuation = {
    responseId: 'resp_screenshot',
    pendingCalls: [{ callId: 'call_screenshot', name: toolMessage.name! }],
    toolOutputs: [{ callId: 'call_screenshot', output: toolMessage.content }],
    status: 'ready',
  };
  session.providerContinuation = structuredClone(continuation);

  await store.appendToolCall(session, {
    tool: toolMessage.name!, input: {}, ok: true, output: toolMessage.content, providerCallId: 'call_screenshot',
  }, { parts });

  for (const saved of [await readSaved(), await new SessionStore(directory).load(session.id)]) {
    assert.equal(saved.messages[0].providerCallId, 'call_screenshot');
    assert.deepEqual(saved.messages[0].parts, parts);
    assert.equal(Object.hasOwn(saved.toolCalls[0], 'parts'), false);
    assert.equal(JSON.stringify(saved.toolCalls).includes(imageData), false);
    assert.deepEqual(saved.providerContinuation, continuation);
    assert.equal(JSON.stringify(saved.providerContinuation).includes(imageData), false);
    assert.equal(JSON.stringify(saved).split(imageData).length - 1, 1);
  }
});

test('new screenshots still replace historical images with placeholders and text-only tools keep the current image', async (context) => {
  const { store, session, readSaved } = await createFixture(context);
  const userImage = Buffer.from('older user image').toString('base64');
  const firstImage = Buffer.from('older screenshot').toString('base64');
  const latestImage = Buffer.from('latest screenshot').toString('base64');
  await store.appendMessage(session, {
    role: 'user', content: 'Inspect this image', parts: [{ type: 'image', mediaType: 'image/jpeg', data: userImage }],
  });
  await store.appendToolCall(session, {
    tool: toolMessage.name!, input: {}, ok: true, output: toolMessage.content, providerCallId: 'call_old_image',
  }, { parts: [
    { type: 'text', text: 'Old screenshot description' },
    { type: 'image', mediaType: 'image/png', data: firstImage, path: 'old-screen.png' },
  ] });
  await store.appendToolCall(session, { tool: 'read_file', input: {}, ok: true, output: 'text-only result' });
  assert.deepEqual((await store.load(session.id)).messages[1].parts, [
    { type: 'text', text: 'Old screenshot description' },
    { type: 'image', mediaType: 'image/png', data: firstImage, path: 'old-screen.png' },
  ]);
  const latestParts: MessagePart[] = [{ type: 'image', mediaType: 'image/png', data: latestImage }];
  await store.appendToolCall(session, {
    tool: toolMessage.name!, input: {}, ok: true, output: toolMessage.content, providerCallId: 'call_latest_image',
  }, { parts: latestParts });
  await store.save(session);

  for (const saved of [await readSaved(), await store.load(session.id)]) {
    assert.equal(saved.messages.length, 4);
    assert.deepEqual(saved.messages[0].parts, [{ type: 'text', text: '[screenshot omitted: image/jpeg]' }]);
    assert.deepEqual(saved.messages[1].parts, [
      { type: 'text', text: 'Old screenshot description' },
      { type: 'text', text: '[screenshot omitted: old-screen.png]' },
    ]);
    assert.equal(saved.messages[1].providerCallId, 'call_old_image');
    assert.equal(saved.messages[2].parts, undefined);
    assert.equal(saved.messages[3].providerCallId, 'call_latest_image');
    assert.deepEqual(saved.messages[3].parts, latestParts);
    assert.equal(saved.messages.flatMap((message) => message.parts ?? []).filter((part) => part.type === 'image').length, 1);
    assert.equal(JSON.stringify(saved).includes(firstImage), false);
    assert.equal(JSON.stringify(saved).includes(userImage), false);
  }
});
