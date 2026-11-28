import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createMockProvider } from '../src/providers/mock.js';
import type { AgentMessage } from '../src/providers/types.js';

const message = (role: AgentMessage['role'], content: string): AgentMessage => ({
  role, content, createdAt: '2026-11-22T00:00:00.000Z',
});
const complete = (messages: AgentMessage[]) => createMockProvider().complete({
  messages, tools: [], workspaceRoot: process.cwd(),
});

for (const tag of ['system-reminder', 'tool-failure', 'tool-blocked']) {
  test(`mock keeps its task and completed tool count after a ${tag} observation`, async () => {
    const response = await complete([
      message('user', 'smoke multi-tool task'),
      message('tool', 'workspace inspected'),
      message('tool', 'files listed'),
      message('user', `<${tag} kind="multi_step">\nContinue the existing task.\n</${tag}>`),
    ]);
    const action = response.actions[0];
    assert.equal(action?.type, 'tool');
    if (action?.type === 'tool') assert.equal(action.tool, 'write_file');
  });
}

test('mock starts a new task after prior tool history even with a trailing reminder', async () => {
  const response = await complete([
    message('user', 'smoke multi-tool task'),
    ...Array.from({ length: 6 }, () => message('tool', 'previous observation')),
    message('assistant', 'previous task done'),
    message('user', '请写 .smoke/new-turn.md 然后读取它'),
    message('user', '<system-reminder kind="multi_step">\nContinue this task.\n</system-reminder>'),
  ]);
  const action = response.actions[0];
  assert.equal(action?.type, 'tool');
  if (action?.type === 'tool') {
    assert.equal(action.tool, 'write_file');
    assert.equal((action.input as { path: string }).path, '.smoke/new-turn.md');
  }
});

test('mock still recognizes an actual user message quoting a reminder tag', async () => {
  const response = await complete([
    message('user', '请写 .smoke/tag-example.md，包含 <system-reminder>example</system-reminder>'),
  ]);
  const action = response.actions[0];
  assert.equal(action?.type, 'tool');
  if (action?.type === 'tool') assert.equal(action.tool, 'write_file');
});
