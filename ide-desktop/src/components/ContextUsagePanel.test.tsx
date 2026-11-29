import { describe, expect, it } from 'vitest';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { ContextUsagePanel } from './ContextUsagePanel';
import type { ContextStats } from '../types';

const baseStats: ContextStats = {
  provider: 'fixture',
  model: 'fixture-model',
  contextWindow: 100_000,
  autoCompactLimit: 90_000,
  inputTokens: 40_000,
  outputTokens: 300,
  providerCacheReported: true,
  cacheReadTokens: 10_000,
  cacheCreationTokens: 0,
  predictedPromptCacheRate: null,
  categories: { messages: 20_000, systemTools: 10_000, mcpTools: 8_000, skills: 1_000, systemPrompt: 5_000, other: 6_000 },
  localCache: { totalHits: 2, totalMisses: 1, totalLookups: 3, hitRate: 2 / 3, buckets: [{ name: 'prompt', hits: 2, misses: 1 }] },
};

describe('ContextUsagePanel', () => {
  it('renders a real capacity grid with used, buffer, and free rows', () => {
    const html = renderToStaticMarkup(createElement(ContextUsagePanel, { stats: baseStats }));
    expect(html).toContain('data-context-sidebar');
    expect(html).toContain('data-context-grid');
    expect((html.match(/context-grid-cell/g) ?? []).length).toBe(100);
    expect(html).toContain('压缩缓冲');
    expect(html).toContain('可用空间');
    expect(html).toContain('fixture-model');
    expect(html).toContain('50% used');
  });

  it('does not invent a capacity grid when the runtime did not report a window', () => {
    const { contextWindow: _contextWindow, ...statsWithoutWindow } = baseStats;
    const html = renderToStaticMarkup(createElement(ContextUsagePanel, { stats: statsWithoutWindow }));
    expect(html).not.toContain('data-context-grid');
    expect(html).toContain('暂不绘制容量网格');
    expect(html).toContain('窗口未知');
  });
});
