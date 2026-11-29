import { describe, expect, it, vi } from 'vitest';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { initialState } from '../lib/state';
import type { AppState, ChatItem } from '../types';

// `lib/ipc` reads `window.zcodeDesktop` at module scope, so the bridge has to
// exist before the component graph is imported.
vi.stubGlobal('window', {
  zcodeDesktop: {
    fs: { write: async () => ({ ok: true }) },
    agent: { taskBoardAction: async () => ({ ok: true }) },
  },
});

const { ConversationStream } = await import('./ConversationStream');
const { TaskStatus } = await import('./TaskStatus');

/** A turn that is still running: the progress row only exists in this shape. */
const runningTurn: ChatItem = {
  id: 'turn-live', kind: 'turn', startedAt: Date.now() - 4000,
  steps: [{ id: 'step-live', kind: 'tool', status: 'running', tool: 'run_command', input: { command: 'npm run build' }, startedAt: Date.now() - 3900 }],
  files: [], added: 0, removed: 0,
};

function renderStream(chat: ChatItem[], agentStatus: AppState['agentStatus'] = 'running') {
  const state = { ...initialState, chat, agentStatus } as AppState;
  return renderToStaticMarkup(createElement(ConversationStream, {
    state,
    dispatch: () => {},
    onApprove: () => {},
    onEditUser: () => {},
    onUndo: () => {},
    onOpenFile: () => {},
  }));
}

function renderStatus(chat: ChatItem[]) {
  return renderToStaticMarkup(createElement(TaskStatus, { state: { ...initialState, chat, agentStatus: 'running' }, dispatch: () => {} }));
}

describe('streaming conversation feedback', () => {
  it('keeps every section of a long live reply after a completed code block', () => {
    const text = '# 长报告\n\n```html\n' + '<div>原始代码</div>\n'.repeat(900)
      + '```\n\n## 后续分析\n\n| 项目 | 结论 |\n| --- | --- |\n| 解析 | 通过 |\n\n```ts\nconst second = true;\n```\n\n完整尾段。\n';
    const markup = renderStream([runningTurn, { id: 'assistant-live', kind: 'assistant', text }]);
    expect(markup).toContain('后续分析');
    expect(markup).toContain('完整尾段。');
    expect(markup).toContain('const second = true;');
    expect(markup).toContain('class="md-table"');
    expect(markup).toContain('class="md-heading md-h1"');
    expect(markup).not.toContain('复制整条回复');
  });

  it('gives tilde code blocks the same actions as backtick code blocks', () => {
    const markup = renderStream([{ id: 'a', kind: 'assistant', text: '~~~ts\nconst a = 1;\n~~~' }], 'ready');
    expect(markup).toContain('code-block-header');
    expect(markup).toContain('const a = 1;');
  });

  it('shows how much text has arrived and how fast while a reply streams', () => {
    const markup = renderStatus([
      { id: 'u1', kind: 'user', text: '把结论展开讲一遍' },
      runningTurn,
      { id: 'assistant-live', kind: 'assistant', text: '正在生成的这一段话'.repeat(20) },
    ]);
    // 180 个字符已经在气泡里，指示条要把这个数字说出来，而不是只转个圈。
    expect(markup).toContain('生成中 180 字');
    expect(markup).toMatch(/生成中 180 字 · \d+ 字\/秒/);
  });

  it('keeps the throughput out of the progress row when nothing is streaming', () => {
    const markup = renderStatus([
      { id: 'u1', kind: 'user', text: '把结论展开讲一遍' },
      runningTurn,
      { id: 'a1', kind: 'assistant', text: '这一段已经写完了。' },
    ]);
    expect(markup).toContain('正在执行');
    expect(markup).not.toContain('生成中');
  });

  it('marks the live bubble and keeps a caret on it until the reply finalises', () => {
    const streaming = renderStream([runningTurn, { id: 'assistant-live', kind: 'assistant', text: '半句话' }]);
    expect(streaming).toContain('msg-assistant streaming');
    expect(streaming).toContain('msg-stream-caret');

    const finished = renderStream([{ id: 'assistant-1', kind: 'assistant', text: '写完了。' }]);
    expect(finished).not.toContain('msg-stream-caret');
  });

  it('keeps incomplete markdown outside the rendered transcript', () => {
    const markup = renderStream([runningTurn, { id: 'assistant-live', kind: 'assistant', text: '# 完整标题\n未完成 **内容' }]);
    expect(markup).toContain('完整标题');
    expect(markup).not.toContain('未完成 **内容');
    expect(markup).not.toContain('class="workflow-progress"');
  });

  it('shows the entire final tail even if the provider omits a final message event', () => {
    const markup = renderStream([{ ...runningTurn, endedAt: Date.now() }, { id: 'assistant-live', kind: 'assistant', text: '末尾没有换行' }], 'ready');
    expect(markup).toContain('末尾没有换行');
    expect(markup).toContain('复制整条回复');
    expect(markup).toContain('final-message-separator');
    expect(markup).not.toContain('msg-stream-caret');
  });

  it('uses one heading cursor across prose and code blocks', () => {
    const markup = renderStream([{ id: 'a', kind: 'assistant', text: '# 相同\n```js\na()\n```\n# 相同\n' }], 'ready');
    expect(markup).toContain('id="m-a--相同"');
    expect(markup).toContain('id="m-a--相同-1"');
  });
});
