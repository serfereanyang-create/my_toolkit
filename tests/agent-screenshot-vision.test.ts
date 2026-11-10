import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { test } from 'node:test';
import { runAgentTurn, type AgentRuntime } from '../src/agent/agent.js';
import { SessionStore } from '../src/session/store.js';
import { ToolRegistry } from '../src/tools/registry.js';
import { TerminalUI } from '../src/ui/terminal.js';
import type { Provider, ProviderRequest } from '../src/providers/types.js';
import { createBackgroundBrowserTools } from '../src/tools/backgroundBrowser.js';

test('a screenshot tool result reaches the next provider request as an image part', async () => {
  const root = await mkdtemp(join(tmpdir(), 'aicode-agent-screenshot-'));
  const sessionDir = join(root, 'sessions');
  const sessions = new SessionStore(sessionDir);
  const session = await sessions.create({ provider: 'openai', model: 'test-model', workspaceRoot: root });
  const png = Buffer.from('agent-visible-png').toString('base64');
  const requests: ProviderRequest[] = [];
  const screenshotTool = createBackgroundBrowserTools(async tool => {
    assert.equal(tool, 'background_browser_screenshot');
    return {
      ok: true,
      output: '已截取后台网页真实画面。',
      data: { browserId: 'browser-1', hidden: true, computerImage: { mediaType: 'image/png', data: png, path: '.aicode/screenshots/browser.png' } },
    };
  }).find(tool => tool.name === 'background_browser_screenshot')!;
  const provider: Provider = {
    name: 'openai',
    model: 'test-model',
    async complete(request) {
      requests.push(request);
      if (requests.length === 1) return { actions: [{ type: 'tool', tool: 'background_browser_screenshot', input: { browserId: 'browser-1' }, callId: 'shot-1' }] };
      return { actions: [{ type: 'message', content: '我看到了截图。' }] };
    },
  };
  const runtime: AgentRuntime = {
    config: { provider: 'openai', model: 'test-model', approval: 'auto', workspaceRoot: root, sessionDir, maxSteps: 4, noBanner: true, quiet: true },
    provider,
    tools: ToolRegistry.fromTools([screenshotTool]),
    sessions,
    session,
    ui: new TerminalUI({ quiet: true }),
    toolScope: 'full',
  };
  try {
    const result = await runAgentTurn(runtime, '请看一下后台页面');
    assert.equal(result.ok, true);
    assert.equal(requests.length, 2);
    const toolMessage = requests[1]?.messages.find(message => message.role === 'tool' && message.name === 'background_browser_screenshot');
    assert.ok(toolMessage, 'the follow-up request must contain the screenshot tool message');
    const image = toolMessage.parts?.find(part => part.type === 'image');
    assert.deepEqual(image, { type: 'image', mediaType: 'image/png', data: png, path: '.aicode/screenshots/browser.png' });
    const record = session.toolCalls[0] as unknown as { data?: { computerImage?: { data?: string; path?: string } } };
    assert.equal(record.data?.computerImage?.data, undefined, 'base64 must stay out of the persisted tool record');
    assert.equal(record.data?.computerImage?.path, '.aicode/screenshots/browser.png');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
