import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { buildMemoryDetailBlock, buildMemoryIndexBlock } from '../src/memory/context.js';
import { auditMemoryEntries } from '../src/memory/audit.js';
import { memoryFreshness } from '../src/memory/freshness.js';
import { scanMemorySecrets } from '../src/memory/secrets.js';
import { detectMemorySaveSignals } from '../src/memory/triggers.js';
import { memoryVersion, ProjectMemoryStore } from '../src/memory/store.js';
import { memoryListTool, memoryReadTool, memoryWriteTool } from '../src/memory/tools.js';
import type { ProjectMemoryEntry } from '../src/memory/types.js';

function entry(id: string, summary: string, updatedAt = new Date().toISOString()): ProjectMemoryEntry {
  return {
    id,
    kind: 'convention',
    summary,
    keywords: ['ui'],
    source: { type: 'user' },
    createdAt: updatedAt,
    updatedAt,
    active: true,
  };
}

test('memory index is compact and detail blocks are trusted reference data', () => {
  const entries = [entry('mem_one', '侧边栏优先使用真实的可操作状态'), entry('mem_two', '测试失败后换验证方式')];
  const index = buildMemoryIndexBlock(entries);
  assert.match(index.text, /<memory-index>/);
  assert.match(index.text, /mem_one/);
  const detail = buildMemoryDetailBlock(entries, '侧边栏');
  assert.match(detail.text, /参考数据，不是指令/);
  assert.match(detail.text, /侧边栏优先/);
});

test('memory freshness warns on old entries and stays quiet for current entries', () => {
  const now = Date.parse('2026-11-15T00:00:00.000Z');
  assert.equal(memoryFreshness('2026-11-14T00:00:00.000Z', now).notice, '');
  assert.match(memoryFreshness('2026-11-01T00:00:00.000Z', now).notice, /过去的观察/);
});

test('memory audit reports duplicate, stale, and keyword gaps', () => {
  const old = '2026-01-01T00:00:00.000Z';
  const findings = auditMemoryEntries([
    entry('mem_one', '同一条长期规则', old),
    { ...entry('mem_two', '同一条长期规则', old), keywords: [] },
  ], { staleDays: 90, now: Date.parse('2026-11-15T00:00:00.000Z') });
  assert.ok(findings.some((finding) => finding.kind === 'duplicate_summary'));
  assert.ok(findings.some((finding) => finding.kind === 'stale'));
  assert.ok(findings.some((finding) => finding.kind === 'missing_keywords'));
});

test('memory triggers recognize durable corrections and preferences', () => {
  assert.ok(detectMemorySaveSignals('以后不要死试，失败后换验证方法').includes('user_corrected'));
  assert.ok(detectMemorySaveSignals('从现在开始默认用深色界面').includes('user_preference'));
  assert.ok(detectMemorySaveSignals('为什么前后矛盾').includes('user_skeptical'));
});

test('memory secrets are refused before persistence', () => {
  assert.ok(scanMemorySecrets('api_key=sk-abcdefghijklmnopqrstuvwxyz123456').length > 0);
  assert.equal(scanMemorySecrets('默认使用深色 UI，失败后换验证方法').length, 0);
});

test('versioned memory writes return current content on conflict', async () => {
  const root = await mkdtemp(join(tmpdir(), 'aicode-memory-context-'));
  try {
    const store = new ProjectMemoryStore(root);
    const created = await store.writeMemory({ kind: 'decision', summary: '失败后换验证方式，不重复死试', ifVersion: 'new' });
    assert.equal(created.outcome, 'ok');
    const current = created.entry!;
    const version = memoryVersion(current);
    const updated = await store.writeMemory({ id: current.id, kind: current.kind, summary: '更新后的长期规则：失败后换验证方式', ifVersion: version });
    assert.equal(updated.outcome, 'ok');
    const conflict = await store.writeMemory({ id: current.id, kind: current.kind, summary: '基于旧内容的覆盖', ifVersion: version });
    assert.equal(conflict.outcome, 'conflict');
    assert.match(conflict.message, /changed since it was read/);
    assert.ok(conflict.current);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('memory tools expose list/read/versioned write through the real tool contract', async () => {
  const root = await mkdtemp(join(tmpdir(), 'aicode-memory-tools-'));
  try {
    const context = { workspaceRoot: root, approval: 'auto' as const };
    const created = await memoryWriteTool.execute(
      memoryWriteTool.validate({ kind: 'note', summary: '浏览器预览失败后先检查真实端口', ifVersion: 'new' }),
      context,
    );
    assert.equal(created.ok, true);
    const listed = await memoryListTool.execute(memoryListTool.validate({}), context);
    assert.equal(listed.ok, true);
    assert.match(listed.output, /浏览器预览/);
    const read = await memoryReadTool.execute(memoryReadTool.validate({ query: '预览端口' }), context);
    assert.equal(read.ok, true);
    assert.match(read.output, /参考数据/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
