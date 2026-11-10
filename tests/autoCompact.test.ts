import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  AUTO_COMPACT_KEEP_RECENT_USER,
  COMPACT_USER_MESSAGE_MAX_TOKENS,
  SUMMARY_PREFIX,
  SUMMARIZATION_PROMPT,
  buildCompactRequestMessages,
  estimateTokens,
  maybeAutoCompact,
  resolveContextWindowTokens,
  selectRecentUserMessages,
  shouldAutoCompact,
} from '../src/agent/autoCompact.js';
import { FALLBACK_CONTEXT_WINDOW_TOKENS } from '../src/agent/modelWindows.js';

test('estimateTokens uses the upstream bytes/4 heuristic', () => {
  assert.equal(estimateTokens('abcd'), 1);
  assert.equal(estimateTokens('a'.repeat(40_000)), 10_000);
  // CJK is 3 bytes per char in UTF-8: 4 chars = 12 bytes = 3 tokens.
  assert.equal(estimateTokens('中文中文'), 3);
});

test('resolveContextWindowTokens never returns "unknown"', () => {
  // The regression: an unset AICODE_CONTEXT_WINDOW returned undefined, and
  // shouldAutoCompact answers false for an undefined window — so compaction was
  // silently off for every session. Since the desktop's provider settings
  // carried no contextWindow, the variable was never set and this never ran.
  const previous = process.env.AICODE_CONTEXT_WINDOW;
  try {
    delete process.env.AICODE_CONTEXT_WINDOW;
    const fallback = resolveContextWindowTokens('some-unknown-model');
    assert.ok(fallback > 0, 'an unknown model must still yield a usable window');
    assert.equal(fallback, FALLBACK_CONTEXT_WINDOW_TOKENS);

    process.env.AICODE_CONTEXT_WINDOW = '128000';
    assert.equal(resolveContextWindowTokens('gpt-5.5'), 128_000, 'the explicit override wins');

    // A junk override must fall back to the table, not to "no window".
    process.env.AICODE_CONTEXT_WINDOW = 'nope';
    assert.equal(resolveContextWindowTokens('gpt-5.5'), 272_000);
    process.env.AICODE_CONTEXT_WINDOW = '-5';
    assert.equal(resolveContextWindowTokens('gpt-5.5'), 272_000);
  } finally {
    if (previous === undefined) delete process.env.AICODE_CONTEXT_WINDOW;
    else process.env.AICODE_CONTEXT_WINDOW = previous;
  }
});

test('shouldAutoCompact fires at 90% of the window regardless of message count', () => {
  assert.equal(shouldAutoCompact(89_000, 100_000, 20), false, 'below the 90% line');
  assert.equal(shouldAutoCompact(90_000, 100_000, 20), true, 'exactly at the limit');
  assert.equal(shouldAutoCompact(95_000, 100_000, 4), true, 'codex has no message-count floor');
  assert.equal(shouldAutoCompact(95_000, 100_000, 1), true, 'one oversized message still compacts');
  assert.equal(shouldAutoCompact(95_000, undefined, 20), false, 'no window → never');
});

test('buildCompactRequestMessages appends the summarization prompt as a user message', () => {
  const messages = [
    { role: 'user' as const, content: 'fix the tests', createdAt: 't1' },
    { role: 'assistant' as const, content: 'working on it', createdAt: 't2' },
  ];
  const request = buildCompactRequestMessages(messages);
  assert.equal(request.length, 3);
  assert.equal(request[2].role, 'user');
  assert.equal(request[2].content, SUMMARIZATION_PROMPT);
  // Original history must be carried verbatim (compact.rs: summary request
  // includes the full conversation).
  assert.equal(request[0], messages[0]);
});

test('handoff retains the newest user messages within codex 20k-token window', () => {
  assert.equal(COMPACT_USER_MESSAGE_MAX_TOKENS, 20_000);
  assert.equal(AUTO_COMPACT_KEEP_RECENT_USER, 2, 'legacy count constant stays for compatibility');
  const messages = Array.from({ length: 5 }, () => ({
    role: 'user' as const,
    content: 'x'.repeat(400), // 100 tokens each
    createdAt: 't',
  }));
  // 250 tokens: keeps the newest two whole, truncates the next one to the
  // remaining 50-token budget and drops everything older.
  const kept = selectRecentUserMessages(messages, 250);
  assert.equal(kept.length, 3);
  assert.match(kept[0]!.content, /tokens truncated/);
  assert.equal(kept[1], messages[3]);
  assert.equal(kept[2], messages[4]);
});

test('handoff excludes a previous compaction summary from retained user messages', () => {
  const messages = [
    { role: 'user' as const, content: `${SUMMARY_PREFIX}\nold handoff`, createdAt: 't0' },
    { role: 'assistant' as const, content: 'old answer', createdAt: 't1' },
    { role: 'user' as const, content: 'real question', createdAt: 't2' },
  ];
  const kept = selectRecentUserMessages(messages, 20_000);
  assert.deepEqual(kept.map((message) => message.content), ['real question']);
});

/** Minimal runtime that triggers auto-compact (window 100 tokens, ≥8 msgs). */
function makeCompactRuntime(complete: () => Promise<any>) {
  const emitted: any[] = [];
  const messages = Array.from({ length: 10 }, (_, i) => ({
    role: i % 2 === 0 ? ('user' as const) : ('assistant' as const),
    content: 'x'.repeat(60),
    createdAt: 't',
  }));
  const runtime: any = {
    session: { id: 's', messages, finalAnswers: [] },
    config: { workspaceRoot: '.' },
    provider: { complete },
    ui: { info: () => {} },
    compactEmit: (payload: any) => emitted.push(payload),
  };
  return { runtime, emitted };
}

test('maybeAutoCompact emits started → completed with real message counts', async () => {
  const previous = process.env.AICODE_CONTEXT_WINDOW;
  process.env.AICODE_CONTEXT_WINDOW = '150';
  try {
    const { runtime, emitted } = makeCompactRuntime(async () => ({
      actions: [{ type: 'message', content: 'handoff summary here' }],
    }));
    await maybeAutoCompact(runtime);
    assert.deepEqual(emitted.map((e) => e.phase), ['started', 'completed']);
    assert.equal(emitted[0].auto, true);
    assert.equal(emitted[0].before, 10);
    assert.equal(emitted[1].before, 10);
    assert.equal(emitted[1].after, runtime.session.messages.length);
    assert.ok(emitted[1].after < 10, 'history actually shrank');
    assert.equal(runtime.session.messages[0]!.content, `${SUMMARY_PREFIX}\nhandoff summary here`);
  } finally {
    if (previous === undefined) delete process.env.AICODE_CONTEXT_WINDOW;
    else process.env.AICODE_CONTEXT_WINDOW = previous;
  }
});

test('failed compaction emits a failed phase and keeps the full history', async () => {
  const previous = process.env.AICODE_CONTEXT_WINDOW;
  process.env.AICODE_CONTEXT_WINDOW = '150';
  try {
    const { runtime, emitted } = makeCompactRuntime(async () => {
      throw new Error('provider exploded');
    });
    await maybeAutoCompact(runtime);
    assert.deepEqual(emitted.map((e) => e.phase), ['started', 'failed']);
    assert.match(emitted[1].reason, /provider exploded/);
    assert.equal(runtime.session.messages.length, 10, 'history untouched on failure');
  } finally {
    if (previous === undefined) delete process.env.AICODE_CONTEXT_WINDOW;
    else process.env.AICODE_CONTEXT_WINDOW = previous;
  }
});

test('no compaction events fire when the threshold is not reached', async () => {
  const previous = process.env.AICODE_CONTEXT_WINDOW;
  process.env.AICODE_CONTEXT_WINDOW = '100000';
  try {
    const { runtime, emitted } = makeCompactRuntime(async () => ({ actions: [] }));
    await maybeAutoCompact(runtime);
    assert.deepEqual(emitted, []);
  } finally {
    if (previous === undefined) delete process.env.AICODE_CONTEXT_WINDOW;
    else process.env.AICODE_CONTEXT_WINDOW = previous;
  }
});
