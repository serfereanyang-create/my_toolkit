import assert from 'node:assert/strict';
import { test } from 'node:test';
import { extractCompactionSummary, microcompactMessages, restoreMicrocompact, validateCompactionSummary } from '../src/agent/compaction.js';

test('microcompact clears only old large tool results and preserves correlation fields', () => {
  const messages = [
    { role: 'user' as const, content: 'inspect', createdAt: 'u' },
    { role: 'tool' as const, name: 'read_file', providerCallId: 'call-1', content: 'a'.repeat(10_000), createdAt: 't1' },
    { role: 'tool' as const, name: 'read_file', providerCallId: 'call-2', content: 'b'.repeat(10_000), createdAt: 't2' },
  ];
  const result = microcompactMessages(messages, { keepRecentToolResults: 1, minBytes: 1_000 });
  assert.equal(result.cleared.length, 1);
  assert.match(result.messages[1]!.content, /tool result cleared/);
  assert.equal(result.messages[1]!.providerCallId, 'call-1');
  assert.equal(result.messages[2]!.content.length, 10_000);
  const restored = restoreMicrocompact(result.messages, result.cleared);
  assert.equal(restored[1]!.content.length, 10_000);
});

test('compaction summary parser removes analysis and validates tagged summaries', () => {
  assert.equal(extractCompactionSummary('<analysis>draft</analysis><summary>facts</summary>'), 'facts');
  assert.deepEqual(validateCompactionSummary('<summary>facts</summary>'), { ok: true, text: 'facts' });
  assert.deepEqual(validateCompactionSummary(''), { ok: false, reason: 'empty' });
  assert.deepEqual(validateCompactionSummary('<analysis>draft</analysis>'), { ok: false, reason: 'leaked_analysis' });
});
