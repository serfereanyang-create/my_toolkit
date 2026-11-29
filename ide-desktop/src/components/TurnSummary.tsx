import { useEffect, useState } from 'react';
import {
  Brain, ChevronRight, Clock, FileEdit, FileText, FolderTree, ListTree,
  Search, Settings2, Square, SquareTerminal, Undo2, Wrench, Check, LoaderCircle, CircleAlert, RefreshCw,
} from 'lucide-react';
import type { ChatItem, ToolChatItem } from '../types';
import type { WorkLogEntry } from '../types';
import type { WorkStage } from '../types';
import { ToolCard } from './ToolCard';
import { ToolOutput } from './ToolOutput';
import { elapsedTurnMs, formatWorkDuration, turnStatusLabel } from '../lib/workProgress';
import { baseName, summarizePath } from '../lib/paths';
import { WORK_STAGE_META, WORK_STAGE_ORDER } from '../lib/workStage';

// ZCode renders one quiet outline icon per tool lane (terminal / read /
// think ...). Map our tool ids onto the same vocabulary; unknown tools get a
// generic wrench so nothing ever renders as a bare bullet.
function toolLane(tool: string): { icon: typeof SquareTerminal; label: string } {
  const t = tool.toLowerCase();
  if (/(terminal|shell|exec|command|run_command)/.test(t)) return { icon: SquareTerminal, label: '终端' };
  if (/(think|reason|plan|reflect)/.test(t)) return { icon: Brain, label: '思考' };
  if (/(read|file_info|open|cat)/.test(t)) return { icon: FileText, label: '读取' };
  if (/(list|tree|directory|glob|ls)/.test(t)) return { icon: FolderTree, label: '目录' };
  if (/(search|grep|find_symbol|find_references)/.test(t)) return { icon: Search, label: '搜索' };
  if (/(write|edit|patch|apply)/.test(t)) return { icon: FileEdit, label: '写入' };
  if (/(index|map|stats|config)/.test(t)) return { icon: ListTree, label: '索引' };
  if (/(server|service|setting|lsp|fim)/.test(t)) return { icon: Settings2, label: '服务' };
  return { icon: Wrench, label: '工具' };
}

function formatDuration(ms?: number): string {
  if (!ms) return '';
  if (ms < 1000) return `${ms}ms`;
  return `${(ms / 1000).toFixed(1)}s`;
}

function ActivityRow({ entry }: { entry: WorkLogEntry }) {
  const [expanded, setExpanded] = useState(false);
  const expandable = Boolean(entry.detail || entry.data);
  const icon = entry.type === 'error'
    ? <CircleAlert size={14} />
    : entry.type === 'thinking' || entry.type === 'model'
      ? <Brain size={14} />
      : entry.type === 'recovery'
        ? <RefreshCw size={14} />
      : entry.type === 'approval'
        ? <Settings2 size={14} />
        : <Wrench size={14} />;
  const stateIcon = entry.phase === 'running'
    ? <LoaderCircle size={13} className="turn-spin" />
    : entry.phase === 'failed'
      ? <CircleAlert size={13} />
      : <Check size={13} />;
  return (
    <div className={`activity-row activity-${entry.phase} activity-type-${entry.type}`}>
      <button
        type="button"
        className="activity-row-head"
        onClick={() => expandable && setExpanded((value) => !value)}
        disabled={!expandable}
        aria-expanded={expandable ? expanded : undefined}
      >
        <span className="activity-icon">{icon}</span>
        {entry.stage && <span className={`activity-stage activity-stage-${entry.stage}`}>{WORK_STAGE_META[entry.stage].shortLabel}</span>}
        <span className="activity-title">{entry.title}</span>
        {entry.durationMs != null && <span className="activity-duration">{formatDuration(entry.durationMs)}</span>}
        <span className="activity-state">{stateIcon}</span>
        {expandable && <ChevronRight size={12} className={`activity-caret ${expanded ? 'open' : ''}`} />}
      </button>
      {expanded && (
        <div className="activity-detail">
          {entry.detail && <pre>{entry.detail}</pre>}
          {entry.data !== undefined && <pre>{JSON.stringify(entry.data, null, 2)}</pre>}
        </div>
      )}
    </div>
  );
}

function dirName(path: string): string {
  const normalized = path.replace(/\\/g, '/').replace(/\/$/, '');
  const idx = normalized.lastIndexOf('/');
  return idx >= 0 ? normalized.slice(0, idx + 1) : '';
}

// Classify tool into a category for icon + summary format
type ToolCategory = 'search' | 'read' | 'write' | 'shell' | 'network' | 'think' | 'other';

function categorize(tool: string): ToolCategory {
  const t = tool.toLowerCase();
  if (t.includes('search') || t.includes('grep') || t.includes('find') || t.includes('glob') || t === 'project_index' || t === 'find_symbol' || t === 'find_references') return 'search';
  if (t.includes('read') || t.includes('list') || t === 'head_tail' || t === 'recent_activity' || t === 'project_status' || t.includes('info') || t.includes('stat') || t.includes('probe') || t.includes('diff') || t.includes('preview') || t === 'git_log' || t === 'git_status' || t === 'git_diff') return 'read';
  if (t.includes('write') || t.includes('edit') || t.includes('patch') || t.includes('create') || t.includes('append') || t.includes('rename') || t.includes('delete') || t.includes('copy') || t.includes('mkdir') || t === 'git_add' || t === 'git_commit' || t === 'git_checkout' || t === 'git_reset') return 'write';
  if (t.includes('run') || t.includes('command') || t.includes('bash') || t.includes('shell') || t.includes('script') || t.includes('typecheck') || t.includes('test') || t.includes('lint') || t.includes('install')) return 'shell';
  if (t.includes('fetch') || t.includes('url') || t.includes('web') || t.includes('http') || t.includes('download') || t.includes('link') || t.includes('parse_url') || t.includes('html')) return 'network';
  if (t === 'think' || t === 'reasoning') return 'think';
  return 'other';
}

// Build a one-line summary for a tool step
function stepSummary(step: ToolChatItem): string {
  const input = step.input && typeof step.input === 'object' ? step.input as Record<string, unknown> : {};
  const cat = categorize(step.tool);

  if (cat === 'think') {
    return step.status === 'running' ? '思考中…' : '思考完成';
  }
  if (cat === 'search') {
    const query = input.query ?? input.pattern ?? input.text ?? input.name ?? '';
    const path = input.path ?? input.directory ?? '';
    if (query) return `"${String(query).slice(0, 40)}"`;
    if (path) return String(path);
    return step.tool;
  }
  if (cat === 'read') {
    const path = input.path ?? input.directory ?? input.relativePath ?? '';
    if (path) return summarizePath(String(path));
    return step.tool;
  }
  if (cat === 'write') {
    const path = input.path ?? input.relativePath ?? '';
    const name = path ? baseName(String(path)) : '';
    const dir = path ? dirName(String(path)) : '';
    const changes = step.added || step.removed
      ? ` ${step.added ? `+${step.added}` : ''}${step.removed ? ` -${step.removed}` : ''}`
      : '';
    if (name) return `${name}  ${dir}${changes}`;
    return step.tool + changes;
  }
  if (cat === 'shell') {
    const cmd = input.command ?? '';
    if (cmd) return String(cmd).slice(0, 60);
    const script = input.script ?? input.name ?? '';
    if (script) return String(script);
    return step.tool;
  }
  if (cat === 'network') {
    const url = input.url ?? input.query ?? '';
    if (url) return String(url).slice(0, 60);
    return step.tool;
  }
  return step.tool;
}

/** status/helpers.rs format_tokens_compact: uppercase K/M/B/T, decimals by scale. */
function formatTokensCompact(tokens: number): string {
  if (!Number.isFinite(tokens) || tokens <= 0) return '0';
  if (tokens < 1000) return String(Math.round(tokens));
  const units: Array<[number, string]> = [[1e12, 'T'], [1e9, 'B'], [1e6, 'M'], [1e3, 'K']];
  for (const [scale, suffix] of units) {
    if (tokens >= scale) {
      const scaled = tokens / scale;
      const decimals = scaled < 10 ? 2 : scaled < 100 ? 1 : 0;
      let text = scaled.toFixed(decimals);
      if (text.includes('.')) text = text.replace(/0+$/, '').replace(/\.$/, '');
      return `${text}${suffix}`;
    }
  }
  return String(tokens);
}

// Single collapsible step row — codex exec_cell/render.rs language:
// `[•] Running|Ran <title>` with a blinking bullet while active, green/red
// bullets on completion, dim summary, no per-category icons.
function StepRow({ step, onApprove, expandAll }: {
  step: ToolChatItem;
  onApprove: (requestId: string, decision: 'allow_once' | 'allow_session' | 'deny') => void;
  expandAll?: boolean;
}) {
  const [expanded, setExpanded] = useState(false);
  // Ctrl+O global toggle: follow the app-wide expand state whenever it flips;
  // per-row clicks still work between toggles.
  useEffect(() => {
    if (expandAll !== undefined) setExpanded(expandAll);
  }, [expandAll]);
  const summary = stepSummary(step);
  const dur = formatDuration(step.durationMs);
  const hasDetail = step.input !== undefined || Boolean(step.output || step.screenshot);
  const lane = toolLane(step.tool ?? '');
  const category = categorize(step.tool);
  const stateLabel = step.cancelled ? '停止' : step.incomplete ? '未返回结果' : step.status === 'running' ? '运行中'
    : step.status === 'failed' ? '失败' : category === 'read' || category === 'search' ? '已查看' : '已执行';

  return (
    <div className={`step-row ${step.cancelled ? 'cancelled' : step.incomplete ? 'incomplete' : step.status}`}>
      <button
        type="button"
        className="step-row-head"
        onClick={() => hasDetail && setExpanded((v) => !v)}
        style={{ cursor: hasDetail ? 'pointer' : 'default' }}
        aria-expanded={expanded}
        aria-label={`${lane.label}：${summary}`}
        disabled={!hasDetail}
      >
        {/* ZCode lane row: icon + Chinese lane label + muted detail. */}
        <lane.icon size={14} className={`step-icon ${step.cancelled || step.incomplete ? '' : step.status === 'running' ? 'blink' : step.status === 'failed' ? 'failed' : 'ok'}`} />
        <span className="step-label">{lane.label}</span>
        {step.stage && <span className={`step-stage step-stage-${step.stage}`}>{WORK_STAGE_META[step.stage].shortLabel}</span>}
        {summary && <span className="step-summary">{summary}</span>}
        <span className={`step-state ${step.cancelled ? 'cancelled' : step.incomplete ? 'incomplete' : step.status}`} aria-label={stateLabel}>
          {step.cancelled ? <Square size={12} /> : step.incomplete ? <CircleAlert size={12} /> : step.status === 'running' ? <LoaderCircle size={12} className="turn-spin" /> : step.status === 'failed' ? <CircleAlert size={12} /> : <Check size={12} />}
          {stateLabel}
        </span>
        {dur && step.status !== 'running' && <span className="step-dur">{dur}</span>}
        {(step.added || step.removed) && step.status !== 'running' && (
          <span className="step-changes">
            {step.added ? <span className="turn-add">+{step.added}</span> : null}
            {step.removed ? <span className="turn-del">-{step.removed}</span> : null}
          </span>
        )}
        {hasDetail && (
          <ChevronRight size={12} className={`step-caret ${expanded ? 'open' : ''}`} />
        )}
      </button>
      {!expanded && category !== 'think' && step.output && <ToolOutput text={step.output} compact />}
      {!expanded && category !== 'think' && !step.output && step.status === 'running' && !step.cancelled && (
        <div className="step-output-pending">└ 正在运行，等待输出…</div>
      )}
      {expanded && (
        <div className="step-detail">
          <ToolCard item={step} onApprove={onApprove} />
        </div>
      )}
    </div>
  );
}

export function TurnSummary({ item, onApprove, onUndo, now, onOpenFile, expandAll, activity = [] }: {
  item: Extract<ChatItem, { kind: 'turn' }>;
  onApprove: (requestId: string, decision: 'allow_once' | 'allow_session' | 'deny') => void;
  onUndo: (turnId: string) => void;
  now: number;
  onOpenFile?: (path: string) => void;
  expandAll?: boolean;
  activity?: WorkLogEntry[];
}) {
  const running = item.endedAt === undefined;
  const [collapsed, setCollapsed] = useState(false);
  const [filesOpen, setFilesOpen] = useState(false);
  const elapsed = formatWorkDuration(elapsedTurnMs(item, now));
  const statusLabel = turnStatusLabel(item.steps, running, item.cancelled);
  const failed = !running && !item.cancelled && item.steps.some((step) => step.status === 'failed');
  const files = item.files ?? [];
  const hasFiles = files.length > 0;
  const activityItems = activity
    .filter((entry) => entry.type === 'approval' || (entry.type !== 'tool' && entry.type !== 'model' && entry.type !== 'thinking' && !entry.title.includes('上下文')))
    .map((entry) => ({ kind: 'activity' as const, ts: entry.ts, entry }));
  const stepItems = item.steps.map((step, index) => ({ kind: 'step' as const, ts: step.startedAt ?? item.startedAt + index, step }));
  const timeline = [...activityItems, ...stepItems].sort((left, right) => left.ts - right.ts);
  const hasSteps = item.steps.length > 0;
  const hasTimeline = timeline.length > 0;
  const hasWork = hasSteps || hasTimeline;
  const undoable = files.some((f) => f.checkpointIds.length > 0);
  const undoState = item.undo ?? 'idle';
  const stages = [...new Set([
    ...activity.flatMap((entry) => entry.stage ? [entry.stage] : []),
    ...item.steps.flatMap((step) => step.stage ? [step.stage] : []),
  ])].sort((left, right) => WORK_STAGE_ORDER.indexOf(left as WorkStage) - WORK_STAGE_ORDER.indexOf(right as WorkStage)) as WorkStage[];

  return (
    <section className={`turn-summary ${item.cancelled ? 'cancelled' : running ? 'running' : failed ? 'failed' : 'done'}`} aria-label="执行记录">
      <button type="button" className="turn-head" onClick={() => setCollapsed((value) => !value)} disabled={!hasWork}
        aria-expanded={hasWork ? !collapsed : undefined} aria-label={hasWork ? (collapsed ? '展开执行流程' : '折叠执行流程') : statusLabel}>
        {item.cancelled ? <Square size={14} /> : running ? <LoaderCircle size={14} className="turn-spin" /> : failed ? <CircleAlert size={14} /> : <Check size={14} />}
        <span className="turn-state-label">{statusLabel}</span>
        {/* A restored turn has no recorded duration — its timestamps are only
            when messages were written, which rounds to "0 秒". Showing nothing
            is honest; the step list still says what ran. */}
        {!(item.elapsedUnknown && !running) && (
          <span className="turn-elapsed" title={item.endedAt ? `结束时间 ${new Date(item.endedAt).toLocaleTimeString('zh-CN')}` : undefined}>
            <Clock size={12} />{elapsed}
          </span>
        )}
        {hasWork && <ChevronRight className={`turn-caret ${!collapsed ? 'open' : ''}`} size={14} />}
      </button>
      {stages.length > 0 && (
        <div className="turn-stage-strip" aria-label="任务流程阶段">
          <span className="turn-stage-caption">流程</span>
          {stages.map((stage, index) => (
            <span key={stage} className={`turn-stage turn-stage-${stage}`} title={WORK_STAGE_META[stage].description}>
              {index > 0 && <span className="turn-stage-arrow" aria-hidden="true">›</span>}
              <span className="turn-stage-dot" aria-hidden="true" />
              {WORK_STAGE_META[stage].shortLabel}
            </span>
          ))}
        </div>
      )}
      {/* Step list — default expanded, collapsible. A running turn with no
          steps yet still shows a "thinking" placeholder so the row is never
          an empty dead zone; a finished zero-step turn (transient, endTurn
          drops these) renders nothing and the header is not a toggle. */}
      {!collapsed && (hasWork || running) && (
        <div className="turn-steps-inline">
          {hasWork
            ? timeline.map((entry) => entry.kind === 'activity'
              ? <ActivityRow key={entry.entry.id} entry={entry.entry} />
              : <StepRow key={entry.step.id} step={entry.step} onApprove={onApprove} expandAll={expandAll} />)
            : (
              <div className="step-row running">
                <Brain size={14} className="step-icon blink" />
                <span className="step-label">思考</span>
                <span className="step-summary">思考中…</span>
              </div>
            )}
        </div>
      )}

        {item.ctxTokens ? (
          <span className="turn-ctx" title="本轮真实上下文占用（来自 CLI context_stats 事件）">
            上下文 {formatTokensCompact(item.ctxTokens)} 词元
            {item.cacheRate !== null && item.cacheRate !== undefined ? ` · 缓存 ${item.cacheRate}%` : ''}
          </span>
        ) : null}

      {/* Changed-files bar */}
      {hasFiles && (
        <div className={`turn-changes-bar ${undoState === 'undone' ? 'undone' : ''}`}>
          <button className="turn-changes-head" onClick={() => setFilesOpen((v) => !v)} aria-expanded={filesOpen}>
            <ChevronRight className={`turn-caret ${filesOpen ? 'open' : ''}`} size={14} />
            <FileEdit size={14} />
            <span className="turn-changes-label">{files.length} 个文件已更改</span>
            <span className="turn-changes-totals">
              {item.added > 0 && <span className="turn-add">+{item.added}</span>}
              {item.removed > 0 && <span className="turn-del">−{item.removed}</span>}
            </span>
          </button>
          {undoState === 'undone' ? (
            <span className="turn-undo-done"><Check size={13} /> 已撤销</span>
          ) : undoable ? (
            <button className="turn-undo-btn" disabled={undoState === 'undoing'} onClick={() => onUndo(item.id)}>
              <Undo2 size={13} /> {undoState === 'undoing' ? '撤销中…' : '撤销'}
            </button>
          ) : null}
          {filesOpen && (
            <ul className="turn-file-list">
              {files.map((file) => (
                <li key={file.path}>
                <button type="button" disabled={!onOpenFile}
                  className={`turn-file-row ${onOpenFile ? 'clickable' : ''}`}
                  title={onOpenFile ? `在编辑器中打开 ${file.path}` : file.path}
                  onClick={() => onOpenFile?.(file.path)}
                >
                  <span className="turn-file-copy">
                    <span className="turn-file-name">{baseName(file.path)}</span>
                    <span className="turn-file-path">{dirName(file.path)}</span>
                  </span>
                  <span className="turn-file-stat">
                    {file.added > 0 && <span className="turn-add">+{file.added}</span>}
                    {file.removed > 0 && <span className="turn-del">-{file.removed}</span>}
                  </span>
                </button>
                </li>
              ))}
            </ul>
          )}
          {undoState === 'failed' && <span className="turn-undo-error">撤销失败，请重试</span>}
        </div>
      )}
    </section>
  );
}
