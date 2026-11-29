import { useEffect, useMemo, useState } from 'react';
import { BarChart3 } from 'lucide-react';
import { desktop } from '../../lib/ipc';
import type { UsageSummary, UsageModelStats, UsageSource } from '../../lib/ipc';
import { Segmented, EmptyState } from './controls';

/*
 * 用量统计 — real token usage, aggregated from the CLI's usage ledger
 * (~/.aicode/usage.jsonl). Every number here comes from genuine provider-
 * reported token counts; there is no synthetic or estimated data. When no real
 * usage has been recorded yet, the page shows an empty state rather than mock
 * history.
 *
 * Two views over the selected window (7, 30, or 90 days):
 *   - 活跃热力图: per-day intensity grid, exactly covering the selected range.
 *   - 按天 Token 趋势: per-day stacked bars, one color segment per provider/model.
 *
 * Cache fields retain their provenance in the IPC payload. Provider-reported
 * counts are real API fields; local-estimate is only the CLI's prediction and
 * is never added to token totals.
 */

// Deterministic, colorblind-friendly-ish palette. Assigned by model rank so the
// same model keeps the same color across the legend, bars, and tooltip.
const PALETTE = [
  '#2f81f7', // blue
  '#238636', // green
  '#a371f7', // purple
  '#f85149', // red
  '#db6d28', // orange
  '#1f9c8f', // teal
  '#d29922', // gold
  '#bf4b8a', // magenta
  '#57606a', // grey
];

function colorForIndex(index: number): string {
  return PALETTE[index % PALETTE.length];
}

function formatTokens(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(n % 1_000_000 === 0 ? 0 : 1)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(n % 1_000 === 0 ? 0 : 1)}K`;
  return String(n);
}

// Chinese-unit token formatting for the model donut (亿 = 1e8, 万 = 1e4),
// matching how large real totals read naturally in the usage panel.
function formatTokensCN(n: number): string {
  if (n >= 100_000_000) return `${(n / 100_000_000).toFixed(n % 100_000_000 === 0 ? 0 : 1)}亿`;
  if (n >= 10_000) return `${(n / 10_000).toFixed(n % 10_000 === 0 ? 0 : 1)}万`;
  return String(n);
}

function formatPct(value: number, total: number): string {
  if (total <= 0) return '0%';
  const pct = (value / total) * 100;
  // Whole numbers stay clean (45%); small shares keep one decimal (3.8%).
  return pct >= 10 || Number.isInteger(pct) ? `${Math.round(pct)}%` : `${pct.toFixed(1)}%`;
}

function shortDate(date: string): string {
  // date is YYYY-MM-DD; render as M月D日.
  const [, m, d] = date.split('-');
  return `${Number(m)}月${Number(d)}日`;
}

export function UsageSettings({ activeProviderId }: { activeProviderId?: string }) {
  const [days, setDays] = useState<7 | 30 | 90>(7);
  const [summary, setSummary] = useState<UsageSummary | null>(null);
  const [loading, setLoading] = useState(true);
  // A failed ledger read used to land on `summary = null`, which renders
  // exactly like "you have used nothing yet". Both summary reads keep their
  // error so the page can say which of the two failed and offer a retry.
  const [summaryError, setSummaryError] = useState('');
  const [summaryReloadTick, setSummaryReloadTick] = useState(0);
  

  // Load daily summary
  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setSummaryError('');
    desktop.usage.summary(days)
      .then((result) => { if (!cancelled) { setSummary(result); setSummaryError(''); } })
      .catch((error: unknown) => {
        if (cancelled) return;
        setSummary(null);
        setSummaryError(error instanceof Error ? error.message : String(error ?? '未知错误'));
      })
      .finally(() => { if (!cancelled) setLoading(false); });
    return () => { cancelled = true; };
  }, [days, summaryReloadTick]);


  const colorByModel = useMemo(() => {
    const map = new Map<string, string>();
    groupUsageModels(summary?.models ?? []).forEach((m, index) => {
      const key = usageKey(m);
      map.set(key, colorForIndex(index));
    });
    return map;
  }, [summary]);
  const displayModels = useMemo(() => groupUsageModels(summary?.models ?? []), [summary]);
  const hasData = Boolean(summary && summary.totals.tokens > 0);


  return (
    <div className="settings-page usage-settings">
      <div className="usage-header">
        <div>
          <h1 className="settings-page-title">用量统计</h1>
          <p className="settings-page-subtitle">
            真实词元用量，来自本地用量账本。仅统计供应商实际返回的词元，不含估算。
          </p>
          <p className="usage-settings-source-note">
            缓存字段来源：{summary?.source === 'provider-reported' ? '供应商实报' : summary?.source === 'local-estimate' ? '本地估算（不计入词元总量）' : '未提供'}
          </p>
        </div>
        <Segmented<'7' | '30' | '90'>
          value={String(days) as '7' | '30' | '90'}
          onChange={(next) => setDays(next === '90' ? 90 : next === '30' ? 30 : 7)}
          options={[{ value: '7', label: '7 天' }, { value: '30', label: '30 天' }, { value: '90', label: '90 天' }]}
        />
      </div>

      {(summaryError) && (
        <div className="settings-error-row" role="alert">
          <span>用量数据加载失败：{summaryError}</span>
          <button type="button" onClick={() => setSummaryReloadTick((tick) => tick + 1)}>重试</button>
        </div>
      )}

      {loading ? (
        <EmptyState title="正在加载用量数据…" loading />
      ) : !hasData ? (
        <EmptyState
          icon={<BarChart3 size={22} />}
          title="暂无真实用量数据"
          description="发起对话后在这里查看每日用量"
        />
      ) : (
        <>
          <UsageTotals summary={summary!} modelCount={displayModels.length} />
          <ModelDonut models={displayModels} colorByModel={colorByModel} />
          <Heatmap summary={summary!} />
          <TrendChart summary={summary!} />
          <Legend models={displayModels} colorByModel={colorByModel} />
        </>
      )}



    </div>
  );
}

function usageKey(model: UsageModelStats): string {
  return model.key ?? model.model;
}

function usageLabel(model: UsageModelStats): string {
  const value = model.model.trim();
  const slash = value.lastIndexOf('/');
  return slash >= 0 ? value.slice(slash + 1) : value;
}

function groupUsageModels(models: UsageModelStats[]): UsageModelStats[] {
  const grouped = new Map<string, UsageModelStats>();
  for (const model of models) {
    const name = usageLabel(model);
    const previous = grouped.get(name);
    if (!previous) {
      grouped.set(name, { ...model, key: `model:${name}`, model: name, provider: undefined, baseUrl: undefined });
      continue;
    }
    const source: UsageSource | undefined = previous.source === 'provider-reported' || model.source === 'provider-reported'
      ? 'provider-reported'
      : previous.source ?? model.source;
    grouped.set(name, {
      ...previous,
      total: previous.total + model.total,
      input: previous.input + model.input,
      output: previous.output + model.output,
      cacheRead: previous.cacheRead + model.cacheRead,
      cacheCreation: previous.cacheCreation + model.cacheCreation,
      rounds: previous.rounds + model.rounds,
      lastUsed: Math.max(previous.lastUsed ?? 0, model.lastUsed ?? 0) || undefined,
      ...(source ? { source } : {}),
    });
  }
  return [...grouped.values()].sort((a, b) => (b.total + b.cacheRead + b.cacheCreation) - (a.total + a.cacheRead + a.cacheCreation));
}

function UsageTotals({ summary, modelCount }: { summary: UsageSummary; modelCount: number }) {
  // 总 tokens = input + output + cacheRead + cacheCreation
  const totalWithCache = summary.totals.tokens + summary.totals.cacheRead + summary.totals.cacheCreation;
  return (
    <div className="usage-totals">
      <div className="usage-total-card">
        <span className="usage-total-value">{formatTokens(totalWithCache)}</span>
        <span className="usage-total-label">
          词元总量
          {summary.totals.autoCompact ? (
            <span
              className="usage-mode-badge usage-auto-compact-badge"
              title={`其中自动上下文压缩 ${summary.totals.autoCompact.calls} 次：输入 ${formatTokens(summary.totals.autoCompact.input)} / 输出 ${formatTokens(summary.totals.autoCompact.output)}（已包含在总量里）`}
            >压缩</span>
          ) : null}
        </span>
      </div>
      <div className="usage-total-card">
        <span className="usage-total-value">{summary.totals.rounds}</span>
        <span className="usage-total-label">对话轮数</span>
      </div>
      <div className="usage-total-card">
        <span className="usage-total-value">{modelCount}</span>
        <span className="usage-total-label">使用模型</span>
      </div>
    </div>
  );
}

// Ring "模型用量" donut: an SVG stroke-dasharray ring plus a per-model list
// with share percentages. All values are real provider-reported totals. Models
// beyond the top 5 collapse into a single "其他模型" slice so the ring stays
// readable while the total stays exact.
const DONUT_TOP_N = 5;
const OTHER_COLOR = '#1f9c8f';

function ModelDonut({ models, colorByModel }: { models: UsageModelStats[]; colorByModel: Map<string, string> }) {
  // 每个 provider+baseUrl+model bucket 的总 tokens = total + cacheRead + cacheCreation
  const modelsWithCache = models.map(m => ({
    ...m,
    totalWithCache: m.total + m.cacheRead + m.cacheCreation,
  }));
  const total = modelsWithCache.reduce((sum, m) => sum + m.totalWithCache, 0);
  const sorted = [...modelsWithCache].sort((a, b) => b.totalWithCache - a.totalWithCache);
  const top = sorted.slice(0, DONUT_TOP_N);
  const restTotal = sorted.slice(DONUT_TOP_N).reduce((sum, m) => sum + m.totalWithCache, 0);

  const rows: { key: string; model: string; total: number; color: string }[] = top.map((m) => ({
    key: usageKey(m),
    model: usageLabel(m),
    total: m.totalWithCache,
    color: colorByModel.get(usageKey(m)) ?? colorForIndex(0),
  }));
  if (restTotal > 0) rows.push({ key: 'other', model: '其他模型', total: restTotal, color: OTHER_COLOR });

  // SVG ring geometry. circumference drives the dasharray segment lengths.
  const radius = 70;
  const circumference = 2 * Math.PI * radius;
  let offset = 0;
  const segments = rows.map((row) => {
    const fraction = total > 0 ? row.total / total : 0;
    const seg = { color: row.color, dash: fraction * circumference, offset };
    offset += fraction * circumference;
    return seg;
  });

  return (
    <div className="usage-block">
      <div className="usage-block-head">
        <span className="usage-block-title">模型用量</span>
      </div>
      <div className="usage-donut">
        <div className="usage-donut-chart">
          <svg viewBox="0 0 180 180" role="img" aria-label="模型用量占比">
            <g transform="rotate(-90 90 90)">
              <circle cx="90" cy="90" r={radius} className="usage-donut-track" />
              {segments.map((seg, i) => (
                <circle
                  key={i}
                  cx="90"
                  cy="90"
                  r={radius}
                  className="usage-donut-seg"
                  stroke={seg.color}
                  strokeDasharray={`${seg.dash} ${circumference - seg.dash}`}
                  strokeDashoffset={-seg.offset}
                />
              ))}
            </g>
            <text x="90" y="84" className="usage-donut-total">{formatTokensCN(total)}</text>
            <text x="90" y="104" className="usage-donut-unit">词元</text>
          </svg>
        </div>
        <div className="usage-donut-list">
          {rows.map((row) => (
            <div key={row.key} className="usage-donut-row">
              <span className="usage-donut-name">
                <span className="usage-legend-dot" style={{ background: row.color }} />
                {row.model}
              </span>
              <span className="usage-donut-pct">{formatPct(row.total, total)}</span>
              <span className="usage-donut-tokens">{formatTokensCN(row.total)} 词元</span>
            </div>
          ))}
        </div>
      </div>
    </div>
  );
}

function Heatmap({ summary }: { summary: UsageSummary }) {
  const [hover, setHover] = useState<{ date: string; total: number; rounds: number; input: number; output: number; cacheRead: number; cacheCreation: number } | null>(null);
  const max = Math.max(1, ...summary.daily.map((d) => d.total));

  function bucket(total: number): number {
    if (total <= 0) return 0;
    const ratio = total / max;
    if (ratio > 0.75) return 4;
    if (ratio > 0.5) return 3;
    if (ratio > 0.25) return 2;
    return 1;
  }

  const label = hover
    ? `${shortDate(hover.date)}：${formatTokens(hover.total)} 词元（输入 ${formatTokens(hover.input)} · 输出 ${formatTokens(hover.output)} · 缓存读 ${formatTokens(hover.cacheRead)} · 缓存写 ${formatTokens(hover.cacheCreation)}）· ${hover.rounds} 轮`
    : '悬停查看某天用量';

  return (
    <div className="usage-block usage-heatmap-block">
      <div className="usage-block-head usage-heatmap-head">
        <span className="usage-block-title">活跃热力图（{summary.days} 天）</span>
        <span className="usage-heatmap-readout">{label}</span>
        <span className="usage-heatmap-scale">
          <span className="usage-scale-label">较少</span>
          {[0, 1, 2, 3, 4].map((b) => <span key={b} className={`usage-cell b${b}`} />)}
          <span className="usage-scale-label">较多</span>
        </span>
      </div>
      <div className="usage-heatmap-grid" style={{ gridTemplateRows: 'repeat(7, 13px)' }}>
        {summary.daily.map((cell) => (
          <span
            key={cell.date}
            className={`usage-cell b${bucket(cell.total)}`}
            title={`${shortDate(cell.date)}：${cell.total > 0 ? `${formatTokens(cell.total)} 词元（输入 ${formatTokens(cell.input)} · 输出 ${formatTokens(cell.output)} · 缓存读 ${formatTokens(cell.cacheRead)} · 缓存写 ${formatTokens(cell.cacheCreation)}）· ${cell.rounds} 轮` : '无记录'}`}
            onMouseEnter={() => setHover(cell.total > 0 ? { date: cell.date, total: cell.total, rounds: cell.rounds, input: cell.input, output: cell.output, cacheRead: cell.cacheRead, cacheCreation: cell.cacheCreation } : null)}
            onMouseLeave={() => setHover(null)}
          />
        ))}
      </div>
    </div>
  );
}

// ── Daily area line chart (replaces bar chart) ───────────────────────────────
// Renders Input / Output / Cache Creation / Cache Read as filled area lines,
// plus a Cache Hit Rate dashed line on a right-axis percentage scale.
const LINE_SERIES = [
  { key: 'input',        label: '输入',          color: '#60a5fa' },
  { key: 'output',       label: '输出',          color: '#4ade80' },
  { key: 'cacheCreation',label: '缓存写入',  color: '#fbbf24' },
  { key: 'cacheRead',    label: '缓存读取',       color: '#22d3ee' },
] as const;
const HIT_RATE_COLOR = '#a78bfa';

function TrendChart({ summary }: { summary: UsageSummary }) {
  const [hoverIdx, setHoverIdx] = useState<number | null>(null);
  const data = summary.daily;
  const n = data.length;
  if (n === 0) return null;

  // Left axis: max across all token series
  const tokenMax = Math.max(1, ...data.flatMap((d) => [
    d.input, d.output, d.cacheCreation, d.cacheRead,
  ]));

  // Hit rate per day: cacheRead / (input + cacheRead)
  const hitRates = data.map((d) => {
    const denom = d.input + d.cacheRead;
    return denom > 0 ? d.cacheRead / denom : 0;
  });

  const W = 800; const H = 200; const PAD_L = 54; const PAD_R = 54; const PAD_T = 12; const PAD_B = 32;
  const chartW = W - PAD_L - PAD_R;
  const chartH = H - PAD_T - PAD_B;

  function xOf(i: number) { return PAD_L + (i / Math.max(n - 1, 1)) * chartW; }
  function yOfToken(v: number) { return PAD_T + chartH - (v / tokenMax) * chartH; }
  function yOfRate(r: number) { return PAD_T + chartH - r * chartH; }

  function polyline(pts: [number, number][]) {
    return pts.map(([x, y]) => `${x},${y}`).join(' ');
  }
  function area(pts: [number, number][]) {
    if (pts.length === 0) return '';
    const base = PAD_T + chartH;
    return `M${pts[0][0]},${base} ` +
      pts.map(([x, y]) => `L${x},${y}`).join(' ') +
      ` L${pts[pts.length - 1][0]},${base} Z`;
  }

  // Y-axis label formatting
  function fmtY(v: number) {
    if (v >= 1_000_000) return `${(v / 1_000_000).toFixed(0)}M`;
    if (v >= 1_000) return `${(v / 1_000).toFixed(0)}K`;
    return String(v);
  }
  const yTicks = [0, 0.25, 0.5, 0.75, 1].map((t) => ({ frac: t, val: tokenMax * t }));

  // X-axis: show ~6 labels
  const labelStep = Math.max(1, Math.ceil(n / 6));
  const hoverDay = hoverIdx !== null ? data[hoverIdx] : null;

  return (
    <div className="usage-block">
      <div className="usage-block-head">
        <span className="usage-block-title">词元使用趋势</span>
        {hoverDay && (
          <span className="usage-heatmap-readout">
            {shortDate(hoverDay.date)}：{formatTokens(hoverDay.input + hoverDay.output + hoverDay.cacheRead + hoverDay.cacheCreation)} 词元 · {hoverDay.rounds} 轮
          </span>
        )}
      </div>

      {/* Legend */}
      <div className="trend-legend">
        {LINE_SERIES.map((s) => (
          <span key={s.key} className="trend-legend-item">
            <span className="trend-legend-circle" style={{ background: s.color }} />
            {s.label}
          </span>
        ))}
        <span className="trend-legend-item">
          <span className="trend-legend-dash" style={{ borderColor: HIT_RATE_COLOR }} />
          缓存命中率
        </span>
      </div>

      {/* SVG chart */}
      <div className="trend-svg-wrap">
        <svg viewBox={`0 0 ${W} ${H}`} className="trend-svg" preserveAspectRatio="none"
          onMouseLeave={() => setHoverIdx(null)}>

          {/* Grid lines */}
          {yTicks.map(({ frac }) => {
            const y = PAD_T + chartH - frac * chartH;
            return <line key={frac} x1={PAD_L} x2={PAD_L + chartW} y1={y} y2={y} className="trend-grid" />;
          })}

          {/* Area fills */}
          {LINE_SERIES.map((s) => {
            const pts: [number, number][] = data.map((d, i) => [xOf(i), yOfToken(d[s.key])]);
            return (
              <path key={s.key + '-area'} d={area(pts)}
                fill={s.color} fillOpacity={0.15} stroke="none" />
            );
          })}

          {/* Lines */}
          {LINE_SERIES.map((s) => {
            const pts: [number, number][] = data.map((d, i) => [xOf(i), yOfToken(d[s.key])]);
            return (
              <polyline key={s.key + '-line'} points={polyline(pts)}
                fill="none" stroke={s.color} strokeWidth="2" strokeLinejoin="round" strokeLinecap="round" />
            );
          })}

          {/* Cache hit rate dashed line */}
          {(() => {
            const pts: [number, number][] = hitRates.map((r, i) => [xOf(i), yOfRate(r)]);
            return (
              <polyline points={polyline(pts)}
                fill="none" stroke={HIT_RATE_COLOR} strokeWidth="1.5"
                strokeDasharray="5,4" strokeLinejoin="round" strokeLinecap="round" />
            );
          })()}

          {/* Hover vertical line + dots */}
          {hoverIdx !== null && (() => {
            const x = xOf(hoverIdx);
            return (
              <>
                <line x1={x} x2={x} y1={PAD_T} y2={PAD_T + chartH} className="trend-hover-line" />
                {LINE_SERIES.map((s) => (
                  <circle key={s.key} cx={x} cy={yOfToken(data[hoverIdx][s.key])}
                    r="3.5" fill={s.color} stroke="#fff" strokeWidth="1.5" />
                ))}
                <circle cx={x} cy={yOfRate(hitRates[hoverIdx])}
                  r="3.5" fill={HIT_RATE_COLOR} stroke="#fff" strokeWidth="1.5" />
              </>
            );
          })()}

          {/* Invisible hover targets */}
          {data.map((_, i) => (
            <rect key={i} x={xOf(i) - chartW / n / 2} y={PAD_T}
              width={chartW / n} height={chartH}
              fill="transparent" onMouseEnter={() => setHoverIdx(i)} />
          ))}

          {/* Left Y-axis labels */}
          {yTicks.map(({ frac, val }) => (
            <text key={frac} x={PAD_L - 6} y={PAD_T + chartH - frac * chartH + 4}
              className="trend-axis-label" textAnchor="end">{fmtY(val)}</text>
          ))}

          {/* Right Y-axis labels (%) */}
          {[0, 0.25, 0.5, 0.75, 1].map((t) => (
            <text key={t} x={PAD_L + chartW + 6} y={PAD_T + chartH - t * chartH + 4}
              className="trend-axis-label trend-axis-right" textAnchor="start"
              fill={HIT_RATE_COLOR}>{Math.round(t * 100)}%</text>
          ))}

          {/* X-axis labels */}
          {data.map((d, i) => i % labelStep === 0 ? (
            <text key={d.date} x={xOf(i)} y={H - 4}
              className="trend-axis-label" textAnchor="middle">{shortDate(d.date)}</text>
          ) : null)}
        </svg>
      </div>
    </div>
  );
}

function Legend({ models, colorByModel }: { models: UsageModelStats[]; colorByModel: Map<string, string> }) {
  return (
    <div className="usage-legend">
      {models.map((m) => {
        const key = usageKey(m);
        return (
          <span key={key} className="usage-legend-item">
            <span className="usage-legend-dot" style={{ background: colorByModel.get(key) }} />
            <span className="usage-legend-name">{usageLabel(m)}</span>
            <span className="usage-legend-value">{formatTokens(m.total)}</span>
          </span>
        );
      })}
    </div>
  );
}

// ── Hourly stats cards ────────────────────────────────────────────────────────
