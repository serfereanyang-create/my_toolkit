import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { deflateSync } from 'node:zlib';
import { runAgentTurn, type AgentRuntime } from '../src/agent/agent.js';
import { createOpenAIResponsesProvider } from '../src/providers/openai-responses.js';
import type { AgentMessage, ProviderRequest } from '../src/providers/types.js';
import { SessionStore, type SessionRecord } from '../src/session/store.js';
import { createBackgroundBrowserTools } from '../src/tools/backgroundBrowser.js';
import { ToolRegistry } from '../src/tools/registry.js';
import { TerminalUI } from '../src/ui/terminal.js';

type WirePart = { type: string; text?: string; image_url?: string };
type WireItem = { type?: string; role?: string; call_id?: string; output?: unknown; content?: string | WirePart[] };
type WireBody = { input: WireItem[]; previous_response_id?: string };
type CorrelatedMessage = AgentMessage & { providerCallId?: string };

function pngChunk(type: string, data: Buffer): Buffer {
  const payload = Buffer.concat([Buffer.from(type), data]);
  let checksum = 0xffffffff;
  for (const octet of payload) {
    checksum ^= octet;
    for (let bit = 0; bit < 8; bit += 1) checksum = (checksum >>> 1) ^ ((checksum & 1) ? 0xedb88320 : 0);
  }
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length);
  const trailer = Buffer.alloc(4);
  trailer.writeUInt32BE((checksum ^ 0xffffffff) >>> 0);
  return Buffer.concat([length, payload, trailer]);
}

function syntheticPng(red: number, green: number, blue: number): string {
  const header = Buffer.alloc(13);
  header.writeUInt32BE(1, 0);
  header.writeUInt32BE(1, 4);
  header[8] = 8;
  header[9] = 6;
  return Buffer.concat([
    Buffer.from('89504e470d0a1a0a', 'hex'),
    pngChunk('IHDR', header),
    pngChunk('IDAT', deflateSync(Buffer.from([0, red, green, blue, 255]))),
    pngChunk('IEND', Buffer.alloc(0)),
  ]).toString('base64');
}

const png = syntheticPng(25, 90, 180);
const oldPng = syntheticPng(180, 90, 25);
const userPng = syntheticPng(50, 180, 90);
const imageUrl = `data:image/png;base64,${png}`;
const screenshotPath = '.aicode/screenshots/continuation.png';
const screenshotText = 'VISION_CAPTURE: the blue fixture is visible.';
const inspectText = 'DOM_INSPECT: fixture button is ready.';
const shotCallId = 'call_vision_screenshot';
const inspectCallId = 'call_vision_inspect';
const browserId = 'vision-browser';

function imageUrls(body: WireBody): string[] {
  return body.input.flatMap(item => Array.isArray(item.content)
    ? item.content.filter(part => part.type === 'input_image').map(part => {
      assert.equal(typeof part.image_url, 'string');
      return part.image_url!;
    })
    : []);
}

function screenshotMessage(data: string, providerCallId?: string): CorrelatedMessage {
  return {
    role: 'tool', name: 'background_browser_screenshot', content: screenshotText,
    createdAt: '2026-10-30T00:00:00.000Z',
    ...(providerCallId ? { providerCallId } : {}),
    parts: [{ type: 'image', mediaType: 'image/png', data, path: screenshotPath }],
  };
}

function assertNativeScreenshot(body: WireBody, output: string) {
  assert.equal(body.previous_response_id, 'resp_vision_screenshot');
  const outputIndex = body.input.findIndex(item => item.type === 'function_call_output' && item.call_id === shotCallId);
  assert.ok(outputIndex >= 0, 'the screenshot call must retain its native function output');
  assert.equal(body.input[outputIndex]!.output, output, 'the native output must remain the original string');
  const imageItem = body.input[outputIndex + 1];
  assert.equal(imageItem?.role, 'user', 'the image must immediately follow its corresponding function output');
  assert.ok(Array.isArray(imageItem?.content));
  assert.deepEqual(imageItem.content.filter(part => part.type === 'input_image'), [{ type: 'input_image', image_url: imageUrl }]);
  assert.deepEqual(imageUrls(body), [imageUrl]);
  assert.equal(JSON.stringify(body).split(png).length - 1, 1, 'the screenshot must be serialized exactly once');
}

type AgentFixture = {
  bodies: WireBody[];
  snapshots: SessionRecord[];
  session: SessionRecord;
  persisted: SessionRecord;
  hostCalls: string[];
};

async function withAgentFixture(
  options: { customProvider?: boolean; inspectAfterScreenshot?: boolean },
  verify: (fixture: AgentFixture) => void | Promise<void>,
) {
  const root = await mkdtemp(join(tmpdir(), 'aicode-responses-vision-'));
  const originalFetch = globalThis.fetch;
  try {
    const sessionDir = join(root, 'sessions');
    const sessions = new SessionStore(sessionDir);
    const session = await sessions.create({ provider: 'openai-responses', model: 'vision-fixture', workspaceRoot: root });
    const bodies: WireBody[] = [];
    const snapshots: SessionRecord[] = [];
    const hostCalls: string[] = [];
    const provider = createOpenAIResponsesProvider({
      apiKey: 'local-test-only', model: 'vision-fixture',
      ...(options.customProvider ? { baseUrl: 'https://relay.example.test/v1' } : {}),
    });
    globalThis.fetch = async (url, init) => {
      assert.equal(String(url), options.customProvider ? 'https://relay.example.test/v1/responses' : 'https://api.openai.com/v1/responses');
      assert.equal(init?.method, 'POST');
      assert.equal(typeof init?.body, 'string');
      bodies.push(JSON.parse(String(init?.body)) as WireBody);
      snapshots.push(await sessions.load(session.id));
      assert.ok(bodies.length <= (options.inspectAfterScreenshot ? 3 : 2), 'unexpected provider retry or agent step');
      const tool = bodies.length === 1
        ? { name: 'background_browser_screenshot', callId: shotCallId, responseId: 'resp_vision_screenshot' }
        : options.inspectAfterScreenshot && bodies.length === 2
          ? { name: 'background_browser_inspect', callId: inspectCallId, responseId: 'resp_vision_inspect' }
          : undefined;
      return new Response(JSON.stringify(tool
        ? { id: tool.responseId, output: [{ type: 'function_call', call_id: tool.callId, name: tool.name, arguments: JSON.stringify({ browserId }) }] }
        : { id: 'resp_vision_done', output_text: 'The fixture has been observed.', output: [] }),
      { status: 200, headers: { 'content-type': 'application/json' } });
    };
    const tools = createBackgroundBrowserTools(async (name, input) => {
      hostCalls.push(name);
      assert.deepEqual(input, { browserId });
      if (name === 'background_browser_screenshot') {
        return { ok: true, output: screenshotText, data: { browserId, hidden: true, computerImage: { mediaType: 'image/png', data: png, path: screenshotPath } } };
      }
      assert.equal(name, 'background_browser_inspect');
      return { ok: true, output: inspectText, data: { browserId, hidden: true } };
    }).filter(tool => ['background_browser_screenshot', 'background_browser_inspect'].includes(tool.name));
    const runtime: AgentRuntime = {
      config: {
        provider: 'openai-responses', model: 'vision-fixture', workspaceRoot: root, sessionDir,
        approval: 'auto', maxSteps: 5, quiet: true, noBanner: true, customProvider: options.customProvider,
      },
      provider, sessions, session, tools: ToolRegistry.fromTools(tools), toolScope: 'full', ui: new TerminalUI({ quiet: true }),
    };
    const result = await runAgentTurn(runtime, 'Observe the fixture page, then report what is visible.');
    assert.equal(result.ok, true, result.reason);
    assert.equal(bodies.length, options.inspectAfterScreenshot ? 3 : 2);
    await verify({ bodies, snapshots, session, persisted: await sessions.load(session.id), hostCalls });
  } finally {
    globalThis.fetch = originalFetch;
    await rm(root, { recursive: true, force: true });
  }
}

async function captureProviderBody(
  messages: AgentMessage[],
  options: { baseUrl?: string; customProvider?: boolean; callId?: string; output?: string } = {},
): Promise<WireBody> {
  const originalFetch = globalThis.fetch;
  const bodies: WireBody[] = [];
  globalThis.fetch = async (_url, init) => {
    assert.equal(typeof init?.body, 'string');
    bodies.push(JSON.parse(String(init?.body)) as WireBody);
    return new Response(JSON.stringify({ output_text: 'observed', output: [] }), { status: 200, headers: { 'content-type': 'application/json' } });
  };
  try {
    const request: ProviderRequest = {
      messages, tools: [], workspaceRoot: process.cwd(), reasoningEffort: 'off', customProvider: options.customProvider,
      continuation: { responseId: 'resp_vision_screenshot', toolOutputs: [{ callId: options.callId ?? shotCallId, output: options.output ?? screenshotText }] },
    };
    await createOpenAIResponsesProvider({ apiKey: 'local-test-only', model: 'vision-fixture', baseUrl: options.baseUrl }).complete(request);
    assert.equal(bodies.length, 1);
    return bodies[0]!;
  } finally {
    globalThis.fetch = originalFetch;
  }
}

test('native Responses continuation sends the real browser screenshot once and keeps binary data only on its correlated message', async () => {
  await withAgentFixture({}, ({ bodies, snapshots, session, persisted, hostCalls }) => {
    assert.equal(bodies[0]!.previous_response_id, undefined);
    assert.deepEqual(hostCalls, ['background_browser_screenshot']);
    assert.equal(session.toolCalls.length, 1);
    const record = session.toolCalls[0]!;
    assert.equal(record.providerCallId, shotCallId);
    assert.ok(record.output.includes(screenshotText));
    assertNativeScreenshot(bodies[1]!, record.output);
    assert.deepEqual(snapshots[1]!.providerContinuation, {
      responseId: 'resp_vision_screenshot', toolOutputs: [{ callId: shotCallId, output: record.output }],
    });
    for (const state of [...snapshots, session, persisted]) {
      assert.equal(JSON.stringify(state.toolCalls).includes(png), false, 'ToolCallRecord must not retain image data');
      assert.equal(JSON.stringify(state.providerContinuation ?? {}).includes(png), false, 'continuation must remain text only');
    }
    for (const state of [session, persisted]) {
      const messages = state.messages.filter(message => message.parts?.some(part => part.type === 'image')) as CorrelatedMessage[];
      assert.equal(messages.length, 1);
      assert.equal(messages[0]!.providerCallId, shotCallId);
      assert.equal(messages[0]!.role, 'tool');
      assert.equal(messages[0]!.name, 'background_browser_screenshot');
      assert.equal(messages[0]!.content, record.output);
      assert.deepEqual(messages[0]!.parts?.filter(part => part.type === 'image'), [{ type: 'image', mediaType: 'image/png', data: png, path: screenshotPath }]);
      assert.equal(JSON.stringify(state.messages).split(png).length - 1, 1);
      assert.deepEqual((state.toolCalls[0]!.data as { computerImage: unknown }).computerImage, { mediaType: 'image/png', path: screenshotPath });
    }
  });
});

test('native text-only inspect continuation does not resend the preceding browser screenshot', async () => {
  await withAgentFixture({ inspectAfterScreenshot: true }, ({ bodies, session, hostCalls }) => {
    assert.deepEqual(hostCalls, ['background_browser_screenshot', 'background_browser_inspect']);
    assertNativeScreenshot(bodies[1]!, session.toolCalls[0]!.output);
    assert.equal(bodies[2]!.previous_response_id, 'resp_vision_inspect');
    const outputs = bodies[2]!.input.filter(item => item.type === 'function_call_output');
    assert.deepEqual(outputs, [{ type: 'function_call_output', call_id: inspectCallId, output: session.toolCalls[1]!.output }]);
    assert.ok(String(outputs[0]!.output).includes(inspectText));
    assert.deepEqual(imageUrls(bodies[2]!), []);
    assert.equal(JSON.stringify(bodies[2]).includes(png), false);
    assert.equal(session.messages.filter(message => message.parts?.some(part => part.type === 'image')).length, 1, 'the old screenshot still exists in history');
  });
});

test('custom Responses endpoint replays the real browser screenshot without server continuation', async () => {
  await withAgentFixture({ customProvider: true }, ({ bodies, session }) => {
    assert.equal(bodies[1]!.previous_response_id, undefined);
    assert.equal(bodies[1]!.input.some(item => item.type === 'function_call_output'), false);
    assert.ok(bodies[1]!.input.some(item => typeof item.content === 'string' && item.content.includes(session.toolCalls[0]!.output)));
    assert.deepEqual(imageUrls(bodies[1]!), [imageUrl]);
    assert.equal(JSON.stringify(bodies[1]).split(png).length - 1, 1);
  });
});

test('native continuation binds only the current call image and excludes old calls and unrelated user images', async () => {
  const unrelatedUser: CorrelatedMessage = {
    role: 'user', content: 'Unrelated user attachment', createdAt: '2026-10-30T00:00:00.000Z', providerCallId: shotCallId,
    parts: [{ type: 'image', mediaType: 'image/png', data: userPng }],
  };
  const body = await captureProviderBody([
    screenshotMessage(oldPng, 'call_old_screenshot'),
    screenshotMessage(png, shotCallId),
    unrelatedUser,
  ]);
  assertNativeScreenshot(body, screenshotText);
  assert.equal(body.input.filter(item => item.type === 'function_call_output').length, 1);
  assert.equal(JSON.stringify(body).includes(oldPng), false);
  assert.equal(JSON.stringify(body).includes(userPng), false);
  assert.equal(JSON.stringify(body).includes('Unrelated user attachment'), false);
});

test('legacy screenshot messages without providerCallId fall back to full replay and preserve vision', async () => {
  const body = await captureProviderBody([screenshotMessage(png)]);
  assert.equal(body.previous_response_id, undefined);
  assert.equal(body.input.some(item => item.type === 'function_call_output'), false);
  assert.ok(body.input.some(item => typeof item.content === 'string' && item.content.includes(screenshotText)));
  assert.deepEqual(imageUrls(body), [imageUrl]);
  assert.equal(JSON.stringify(body).split(png).length - 1, 1);
});

test('an OpenAI lookalike origin must replay images without previous_response_id even when customProvider is false', async () => {
  const body = await captureProviderBody([screenshotMessage(png, shotCallId)], {
    baseUrl: 'https://api.openai.com.example.test/v1', customProvider: false,
  });
  assert.equal(body.previous_response_id, undefined);
  assert.equal(body.input.some(item => item.type === 'function_call_output'), false);
  assert.ok(body.input.some(item => typeof item.content === 'string' && item.content.includes(screenshotText)));
  assert.deepEqual(imageUrls(body), [imageUrl]);
});
