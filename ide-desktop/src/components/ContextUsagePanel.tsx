import { ChevronRight, Database, Gauge, Layers3, RefreshCw, Server, Wrench } from 'lucide-react';
import type { ContextCompactionState, ContextStats } from '../types';

type UsageRow = {
  id: string;
  label: string;
  tokens: number;
  color: string;
  kind: 'used' | 'buffer' | 'free';
};

const CATEGORY_ROWS: Array<{ id: keyof ContextStats['categories']; label: string; color: string }> = [
  { id: 'mcpTools', label: 'MCP 工具', color: '#5ca9e6' },
  { id: 'systemTools', label: '系统工具', color: '#7db8ed' },
  { id: 'systemPrompt', label: '系统提示词', color: '#9fc8ee' },
  { id: 'messages', label: '消息', color: '#8b7cf6' },
  { id: 'skills', label: '技能', color: '#e1a35b' },
  { id: 'other', label: '其他', color: '#6c7785' },
];

function formatTokens(value: number): string {
  const safe = Math.max(0, Math.round(value));
  if (safe >= 1_000_000) return `${(safe / 1_000_000).toFixed(safe % 1_000_000 === 0 ? 0 : 1)}M`;
  if (safe >= 1_000) return `${(safe / 1_000).toFixed(safe % 1_000 === 0 ? 0 : 1)}k`;
  return String(safe);
}

function formatPercent(value: number, total: number): string {
  if (total <= 0) return '0.0%';
  return `${((value / total) * 100).toFixed(1)}%`;
}

function gridCounts(rows: UsageRow[], capacity: number): number[] {
  if (rows.length === 0 || capacity <= 0) return [];
  const counts = rows.map((row) => row.tokens > 0 ? Math.max(1, Math.floor((row.tokens / capacity) * 100)) : 0);
  let total = counts.reduce((sum, count) => sum + count, 0);
  while (total > 100) {
    const index = counts.reduce((best, count, current) => count > counts[best]! && count > 1 ? current : best, 0);
    if (counts[index]! <= 1) break;
    counts[index]!--;
    total--;
  }
  while (total < 100) {
    const index = rows.reduce((best, row, current) => row.tokens > rows[best]!.tokens ? current : best, 0);
    counts[index]++;
    total++;
  }
  return counts;
}

function ContextGrid({ rows, capacity }: { rows: UsageRow[]; capacity: number }) {
  const counts = gridCounts(rows, capacity);
  const cells: Array<{ row: UsageRow; index: number }> = [];
  rows.forEach((row, rowIndex) => {
    for (let index = 0; index < counts[rowIndex]!; index++) cells.push({ row, index });
  });
  return (
    <div className="context-grid" role="img" aria-label="上下文窗口占用网格" data-context-grid>
      {cells.slice(0, 100).map((cell, index) => (
        <span
          key={`${cell.row.id}-${cell.index}`}
          className={`context-grid-cell ${cell.row.kind}`}
          style={{ background: cell.row.color }}
          title={`${cell.row.label} · 第 ${index + 1} 格`}
        />
      ))}
    </div>
  );
}

function SummaryRow({ row, capacity }: { row: UsageRow; capacity: number }) {
  return (
    <div className="context-sidebar-row">
      <span className="context-sidebar-swatch" style={{ background: row.color }} aria-hidden="true" />
      <span className="context-sidebar-row-label">{row.label}</span>
      <span className="context-sidebar-row-tokens">{formatTokens(row.tokens)}</span>
      <span className="context-sidebar-row-percent">{row.kind === 'free' ? '—' : formatPercent(row.tokens, capacity)}</span>
    </div>
  );
}

export function ContextUsagePanel({ stats, compaction }: {
  stats: ContextStats | null;
  compaction?: ContextCompactionState | null;
}) {
  if (!stats) {
    return (
      <div className="context-sidebar-empty" data-context-sidebar>
        <Gauge size={22} />
        <strong>还没有上下文统计</strong>
        <span>完成一次真实模型请求后，这里会显示实际发送的词元、窗口余量和缓存状态。</span>
      </div>
    );
  }

  const used = Math.max(0, stats.inputTokens + stats.cacheReadTokens);
  const capacity = stats.contextWindow && stats.contextWindow > 0 ? stats.contextWindow : null;
  const buffer = capacity && stats.autoCompactLimit !== undefined
    ? Math.max(0, capacity - stats.autoCompactLimit)
    : 0;
  const free = capacity ? Math.max(0, capacity - used - buffer) : 0;
  const rows: UsageRow[] = [
    ...CATEGORY_ROWS.map((category) => ({
      id: category.id,
      label: category.label,
      tokens: Math.max(0, stats.categories[category.id]),
      color: category.color,
      kind: 'used' as const,
    })),
    ...(buffer > 0 ? [{ id: 'buffer', label: '压缩缓冲', tokens: buffer, color: '#56606d', kind: 'buffer' as const }] : []),
    ...(capacity && free > 0 ? [{ id: 'free', label: '可用空间', tokens: free, color: '#252b33', kind: 'free' as const }] : []),
  ].filter((row) => row.tokens > 0);
  const usedRows = rows.filter((row) => row.kind === 'used');
  const usedTotal = usedRows.reduce((sum, row) => sum + row.tokens, 0);
  const displayRows = capacity ? rows : usedRows;
  const contextPercent = capacity ? Math.min(100, (used / capacity) * 100) : null;
  const cacheRate = stats.providerCacheReported && used > 0 ? (stats.cacheReadTokens / used) * 100 : null;

  return (
    <div className="context-sidebar" data-context-sidebar>
      <section className="context-sidebar-hero">
        <div className="context-sidebar-title-row">
          <div>
            <div className="context-sidebar-kicker">Context window</div>
            <h2>{formatTokens(used)}{capacity ? ` / ${formatTokens(capacity)}` : ''}</h2>
          </div>
          <span className="context-sidebar-percent">{contextPercent === null ? '窗口未知' : `${Math.round(contextPercent)}% used`}</span>
        </div>
        <div className="context-sidebar-progress" aria-label="上下文窗口占用"><span style={{ width: `${contextPercent ?? 0}%` }} /></div>
        <div className="context-sidebar-meta">
          <span title={stats.model}><Server size={12} />{stats.model}</span>
          <span><Layers3 size={12} />{formatTokens(usedTotal)} 已分配</span>
        </div>
      </section>

      {capacity ? <ContextGrid rows={rows} capacity={capacity} /> : <div className="context-sidebar-unknown">当前模型没有报告上下文窗口，暂不绘制容量网格。</div>}

      <section className="context-sidebar-section">
        <div className="context-sidebar-section-head"><strong>占用明细</strong><span>词元</span><span>占比</span></div>
        <div className="context-sidebar-rows">{displayRows.map((row) => <SummaryRow key={row.id} row={row} capacity={capacity ?? used} />)}</div>
      </section>

      <section className="context-sidebar-section context-sidebar-cache">
        <div className="context-sidebar-section-title"><Database size={14} /><strong>缓存与压缩</strong></div>
        <div className="context-sidebar-stat"><span>供应商缓存命中</span><strong>{cacheRate === null ? '未提供' : `${cacheRate.toFixed(1)}%`}</strong></div>
        <div className="context-sidebar-subline">{cacheRate === null ? '当前 provider 没有返回 cache_read token。' : `${formatTokens(stats.cacheReadTokens)} 个输入词元来自缓存。`}</div>
        {stats.autoCompactLimit !== undefined && <div className="context-sidebar-stat"><span>自动压缩阈值</span><strong>{formatTokens(stats.autoCompactLimit)}</strong></div>}
        {compaction && <div className={`context-sidebar-compaction ${compaction.tier}`}><RefreshCw size={13} />{compaction.tier === 'hard' ? '已执行硬压缩' : compaction.tier === 'soft' ? '已执行软压缩' : '上下文已整理'} · 清理 {compaction.messagesDropped} 条消息</div>}
      </section>

      <details className="context-sidebar-details">
        <summary><ChevronRight size={13} /><Wrench size={13} />本地缓存探针</summary>
        {stats.localCache.buckets.length === 0 ? <div className="context-sidebar-subline">本轮没有可展开的缓存桶。</div> : (
          <div className="context-sidebar-cache-buckets">{stats.localCache.buckets.map((bucket) => <div className="context-sidebar-bucket" key={bucket.name}><span>{bucket.name}</span><span>{bucket.hits} 命中 · {bucket.misses} 未命中</span></div>)}</div>
        )}
      </details>

      <div className="context-sidebar-footnote">分类来自 CLI 实际发送上下文的分摊结果；未报告的明细不会被补成假数字。</div>
    </div>
  );
}
