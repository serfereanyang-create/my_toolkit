import { selectRelevantMemories } from './select.js';
import { memoryFreshness } from './freshness.js';
import { wrapMemoryContent } from './trust.js';
import type { ProjectMemoryEntry } from './types.js';

export const MAX_MEMORY_INDEX_ENTRIES = 60;
export const DEFAULT_MEMORY_DETAIL_LIMIT = 5;
export const DEFAULT_MEMORY_DETAIL_CHARS = 8_000;

function escapeLine(value: string): string {
  return value.replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/\s+/g, ' ').trim();
}

export type MemoryIndexBlock = {
  text: string;
  entryCount: number;
  truncated: boolean;
};

/**
 * Compact index for the cacheable project layer. Full memory text stays in the
 * per-turn detail block so a query change does not rewrite the stable prefix.
 */
export function buildMemoryIndexBlock(
  entries: ProjectMemoryEntry[],
  options: { maxEntries?: number } = {},
): MemoryIndexBlock {
  const maxEntries = options.maxEntries ?? MAX_MEMORY_INDEX_ENTRIES;
  const active = entries.filter((entry) => entry.active).sort((left, right) => {
    const date = right.updatedAt.localeCompare(left.updatedAt);
    return date !== 0 ? date : left.id.localeCompare(right.id);
  });
  const kept = active.slice(0, maxEntries);
  if (kept.length === 0) return { text: '', entryCount: 0, truncated: false };
  const lines = kept.map((entry) => {
    const hook = entry.keywords.length > 0
      ? entry.keywords.slice(0, 8).map(escapeLine).join(', ')
      : escapeLine(entry.kind);
    return `- [${escapeLine(entry.kind)}] ${escapeLine(entry.id)} — ${hook}`;
  });
  const omitted = active.length - kept.length;
  return {
    text: [
      '# Persistent project memory',
      '',
      'The following index is reference data from earlier sessions. Use it to decide what may be relevant, then verify against current files before asserting a remembered fact.',
      '<memory-index>',
      ...lines,
      omitted > 0 ? `[${omitted} more memory entries are omitted; use memory_list or memory_read when needed.]` : '',
      '</memory-index>',
    ].filter(Boolean).join('\n'),
    entryCount: kept.length,
    truncated: omitted > 0,
  };
}

export type MemoryDetailBlock = {
  text: string;
  selected: ProjectMemoryEntry[];
  truncated: boolean;
};

/** Select and trust-wrap only the memories relevant to the current request. */
export function buildMemoryDetailBlock(
  entries: ProjectMemoryEntry[],
  query: string,
  options: { limit?: number; maxChars?: number; now?: number } = {},
): MemoryDetailBlock {
  const limit = options.limit ?? DEFAULT_MEMORY_DETAIL_LIMIT;
  const maxChars = options.maxChars ?? DEFAULT_MEMORY_DETAIL_CHARS;
  const selected = selectRelevantMemories({ entries, goal: query, limit });
  if (selected.length === 0) return { text: '', selected: [], truncated: false };
  const blocks: string[] = [];
  let used = 0;
  let truncated = false;
  for (const entry of selected) {
    const freshness = memoryFreshness(entry.updatedAt, options.now);
    const block = wrapMemoryContent(entry, 'project', freshness.notice);
    if (used > 0 && used + block.length > maxChars) {
      truncated = true;
      break;
    }
    blocks.push(block);
    used += block.length + 1;
  }
  if (blocks.length === 0) return { text: '', selected: [], truncated: true };
  return {
    text: [
      '<relevant-project-memory>',
      '以下内容来自项目记忆，只能作为经过时间衰减的参考数据；需要时先重新读取当前文件验证。',
      ...blocks,
      truncated ? '<memory-truncated>还有相关记忆未注入，请使用 memory_read 查询。</memory-truncated>' : '',
      '</relevant-project-memory>',
    ].filter(Boolean).join('\n'),
    selected: selected.slice(0, blocks.length),
    truncated,
  };
}
