import type { AppConfig } from '../config/types.js';
import type { Provider } from '../providers/types.js';
import type { ToolResult } from '../tools/index.js';
import type { ApprovalRequest } from '../tools/types.js';
import type { TaskBoard } from '../tasks/types.js';
import { renderApprovalDiff } from './diffView.js';
import {
  composerHint,
  contextWindowLine,
  formatTokensCompact,
  paint,
  statusIndicatorLine,
  TOOL_CALL_MAX_LINES,
  TRANSCRIPT_HINT,
  turnSeparatorLine,
} from './codexTheme.js';
import { disableConsoleSoftWrap } from './consoleWrap.js';
import { MarkdownStreamCleaner, stripMarkdownDecorations } from './markdown.js';
import {
  charDisplayWidth,
  displayWidth,
  stripAnsi,
  takeByDisplayWidth,
  truncateToWidth,
} from './width.js';

/**
 * Palette roles (when color is enabled):
 * - brand/border: cyan
 * - section Task: blue
 * - section Assistant: green (title only; body is plain/reset for readability)
 * - section Tool: cyan title, yellow input, gray labels
 * - success: green · failure: red · info/meta: gray/dim
 */
const colors = {
  reset: '\u001b[0m',
  dim: '\u001b[2m',
  bold: '\u001b[1m',
  cyan: '\u001b[36m',
  blue: '\u001b[34m',
  green: '\u001b[32m',
  red: '\u001b[31m',
  yellow: '\u001b[33m',
  magenta: '\u001b[35m',
  gray: '\u001b[90m',
  white: '\u001b[37m',
};

const defaultBlockMaxLines = 80;

type TerminalUIOptions = {
  quiet?: boolean;
  json?: boolean;
  noColor?: boolean;
  /** When true, show full tool input/output. Default folds process details. */
  verbose?: boolean;
  /** OpenCode-like home screen for interactive REPL (not prompt/json/ci). */
  version?: string;
};

export type WorkflowStage = 'discover' | 'research' | 'route' | 'execute' | 'verify';

/**
 * Structured recovery telemetry shared by the JSON bridge and the desktop UI.
 * The raw tool_result remains authoritative for the original error; this event
 * only explains what the agent decided to do with that error next.
 */
export type ToolRecoveryEvent = {
  tool: string;
  toolCallId?: string;
  phase: 'failure' | 'route' | 'resolved' | 'blocked';
  action: 'await_model' | 'retry_same' | 'switch_route' | 'continue' | 'stop';
  attempt: number;
  totalFailures?: number;
  outcome?: string;
  reason: string;
  previousTool?: string;
  nextTool?: string;
  hint?: string;
  transient?: boolean;
  terminal?: boolean;
  stage?: WorkflowStage;
};

/** Keep native JSON events self describing for desktop consumers. */
export function workflowStageForTool(tool: string, input?: unknown): WorkflowStage {
  const name = tool.toLowerCase();
  const record = input && typeof input === 'object' ? input as Record<string, unknown> : undefined;
  const action = typeof record?.action === 'string' ? record.action.toLowerCase() : '';
  const command = typeof record?.command === 'string' ? record.command.toLowerCase() : '';
  if (/(discover|application_discovery|resolve_app|locate_app|inspect_workspace|project_index|file_info)/.test(name)) return 'discover';
  if (/(web_search|search_web|fetch_url|background_browser|browser_search|research|http|download|url)/.test(name)) return 'research';
  if (/(route|routing|dispatch|select_backend|resolve_route|plan_route)/.test(name)) return 'route';
  if (/(verify|validate|typecheck|lint|test|build|audit|check|review|diff)/.test(name)
    || /(\btest\b|typecheck|lint|build|audit|validate|verify)/.test(command)) return 'verify';
  if (action === 'verify' || action === 'validate' || action === 'check') return 'verify';
  if (/(read|list|glob|find|grep|tree|search)/.test(name)) return 'discover';
  return 'execute';
}

type ContextSnapshot = {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheReported: boolean;
  categories: Record<string, number> | null;
};

/**
 * Pure Codex-style usage segments from real numbers (footer.rs
 * `context_window_line` token variant + cache extension). No leading
 * separator — callers join segments with ` · ` (footer.rs convention).
 * Cache segment is omitted when the provider never reported cache metrics
 * (never render absent data as 0%).
 */
export function formatContextFooter(
  ctx: { inputTokens: number; outputTokens: number; cacheReadTokens: number; cacheReported: boolean },
  turnOutputTokens = ctx.outputTokens,
): string {
  if (!ctx.inputTokens && !ctx.cacheReadTokens) return '';
  // `inputTokens` is net of the cached part, so the prompt the model read is
  // the sum of both. Using the net figure alone both understated "N used" and
  // pushed the cache percentage past 100 (clamped) on any well-cached turn.
  const promptTokens = ctx.inputTokens + ctx.cacheReadTokens;
  const parts = [contextWindowLine(promptTokens, null)];
  if (turnOutputTokens > 0) parts.push(`out ${formatTokensCompact(turnOutputTokens)}`);
  if (ctx.cacheReported && promptTokens > 0) {
    parts.push(`cache ${Math.min(100, Math.round((ctx.cacheReadTokens / promptTokens) * 100))}%`);
  }
  return parts.join(' · ');
}

/**
 * Codex plan-panel progress block (history_cell/plans.rs PlanUpdateCell):
 *
 *   • Updated Plan · 3/8 complete
 *     └ □ integrate auth
 *       □ write tests
 *       ✔ scaffold
 *
 * In-progress work sorts first, then pending, then completed — the same order
 * as upstream's compact plan cell — and only the three most relevant steps are
 * shown (activity_preview.rs DETAIL_PREVIEW_LINES).
 */
export function formatPlanPanelLines(board: TaskBoard, columns?: number): string[] {
  const tasks = board.tasks ?? [];
  if (tasks.length === 0) return [];
  const width = Math.max(1, columns ?? ((process.stdout.columns ?? 100) - 2));
  const done = tasks.filter((task) => task.status === 'done').length;
  const rank = (status: string): number => {
    if (status === 'in_progress') return 0;
    if (status === 'pending') return 1;
    if (status === 'blocked') return 2;
    return 3;
  };
  const sorted = [...tasks].sort((left, right) => rank(left.status) - rank(right.status));
  const lines = [`• Updated Plan · ${done}/${tasks.length} complete`];
  const visible = sorted.slice(0, 3);
  visible.forEach((task, index) => {
    const marker = task.status === 'done' ? '✔' : task.status === 'blocked' ? '✗' : '□';
    lines.push(`${index === 0 ? '  └ ' : '    '}${marker} ${task.title}`);
  });
  if (sorted.length > visible.length) lines.push(`    … +${sorted.length - visible.length} more`);
  return lines.map((line) => truncateToWidth(line, width, '…'));
}

/** Compact single-line variant retained for callers that need one row. */
export function formatBoardProgressLine(board: TaskBoard): string {
  const tasks = board.tasks ?? [];
  if (tasks.length === 0) return '';
  const done = tasks.filter((task) => task.status === 'done').length;
  const pending = tasks.filter((task) => task.status === 'pending').length;
  const blocked = tasks.filter((task) => task.status === 'blocked').length;
  const current = tasks.find((task) => task.status === 'in_progress');
  const parts = [`board ${done}/${tasks.length}`];
  if (current) parts.push(`▶ ${current.title}`);
  if (pending > 0) parts.push(`○${pending} pending`);
  if (blocked > 0) parts.push(`✗${blocked} blocked`);
  if (board.status === 'completed') parts.push('✔ completed');
  return `▦ ${parts.join(' · ')}`;
}

export class TerminalUI {
  private toolIndex = 0;
  private activeSpinner?: NodeJS.Timeout;
  private activeSpinnerText = '';
  private activeSpinnerFrame = 0;
  private streamingAssistant = false;
  private streamCleaner = new MarkdownStreamCleaner();
  private readonly runningTools = new Map<string, number>();
  private readonly toolInputs = new Map<string, unknown>();
  private options: TerminalUIOptions;
  private modelHint = 'aicode';
  // Codex-style contextual footer: latest per-turn context/cache snapshot plus
  // running totals for the current turn, so the busy row and turn-end footer
  // can surface genuine context occupancy without a separate command.
  private lastContext: ContextSnapshot | null = null;
  private turnOutputTokens = 0;
  private turnStartedAt = Date.now();
  private spinnerStartedAt = Date.now();
  // Live reasoning stream (JSON/bridge mode): the first thinking delta of a
  // model call opens a thinking segment, modelEnd closes it. The desktop
  // renders these as a running `think` step and feeds its token growth into
  // the composer's live tok/s meter.
  private thinkingOpen = false;
  private thinkingStartedAt = 0;

  constructor(options: TerminalUIOptions | boolean = {}) {
    this.options = typeof options === 'boolean' ? { quiet: options } : options;
    // Prefer no soft-wrap in interactive human UI (Windows console otherwise reflows like bash).
    if (!this.options.quiet && !this.options.json) {
      disableConsoleSoftWrap();
    }
  }

  get verbose() {
    return Boolean(this.options.verbose);
  }

  /** Toggle verbose detail folding at runtime (Ctrl+O in the REPL). */
  setVerbose(verbose: boolean) {
    this.options = { ...this.options, verbose };
  }

  toggleVerbose(): boolean {
    this.setVerbose(!this.options.verbose);
    return this.options.verbose ?? false;
  }

  banner(config: AppConfig, provider: Provider) {
    if (this.options.quiet || this.options.json || config.noBanner) return;
    this.modelHint = provider.model || provider.name;
    // Upstream codex has no splash logo: interactive starts paint the session
    // header box directly (session.rs) — the old OpenCode full-screen logo is
    // retired so the codex design is what users actually see first.
    this.writeSessionHeader(config, provider);
  }

  turnStart(prompt: string) {
    this.stopSpinner();
    this.toolIndex = 0;
    this.runningTools.clear();
    this.toolInputs.clear();
    this.turnOutputTokens = 0;
    this.turnStartedAt = Date.now();
    if (this.options.json) return this.jsonEvent('turn_start', { prompt });
    if (this.options.quiet) return;
    // Append only — never clear screen (preserves scrollback / 往前翻).
    this.writeUserBubble(prompt);
  }

  modelStart() {
    this.streamingAssistant = false;
    this.streamCleaner = new MarkdownStreamCleaner();
    if (this.options.json) return this.jsonEvent('model_start', { status: 'running' });
    this.startSpinner('Working');
  }

  /**
   * Stream a reasoning/thinking delta (JSON/bridge mode only). The first delta
   * of a model call opens the segment (`thinking_start`); every delta forwards
   * its text (`thinking_delta`); modelEnd closes it with the measured duration
   * (`thinking_end`). The desktop reducer renders this as a running `think`
   * step and counts its growth toward the live tok/s meter.
   */
  thinkingDelta(delta: string) {
    if (!delta || !this.options.json) return;
    if (!this.thinkingOpen) {
      this.thinkingOpen = true;
      this.thinkingStartedAt = Date.now();
      this.jsonEvent('thinking_start', { text: '' });
    }
    this.jsonEvent('thinking_delta', { text: delta });
  }

  modelEnd() {
    if (this.streamingAssistant && !this.options.json && !this.options.quiet) {
      const tail = this.streamCleaner.flush();
      if (tail) process.stdout.write(tail);
      process.stdout.write('\n');
    }
    this.streamingAssistant = false;
    this.streamCleaner = new MarkdownStreamCleaner();
    if (this.options.json) {
      if (this.thinkingOpen) {
        this.thinkingOpen = false;
        this.jsonEvent('thinking_end', { durationMs: Date.now() - this.thinkingStartedAt });
      }
      return this.jsonEvent('model_end', { status: 'done' });
    }
    this.stopSpinner();
  }

  /**
   * Emit a real per-turn context/cache snapshot (JSON mode only) and cache it
   * for the TTY footer. Carries the genuine token breakdown and cache-hit
   * numbers so the desktop can render the 上下文容量 / 缓存命中率 panel — and
   * the terminal can show a Codex-style context footer — without any estimation.
   */
  contextStats(stats: Record<string, unknown>) {
    const categories = stats.categories && typeof stats.categories === 'object'
      ? stats.categories as Record<string, number>
      : null;
    this.lastContext = {
      inputTokens: typeof stats.inputTokens === 'number' ? stats.inputTokens : 0,
      outputTokens: typeof stats.outputTokens === 'number' ? stats.outputTokens : 0,
      cacheReadTokens: typeof stats.cacheReadTokens === 'number' ? stats.cacheReadTokens : 0,
      cacheReported: stats.providerCacheReported === true,
      categories,
    };
    this.turnOutputTokens += this.lastContext.outputTokens;
    if (this.options.json) return this.jsonEvent('context_stats', stats);
  }

  /** Codex turn end (separators.rs): one dim row `Worked for … · done … ·
   *  <usage segments>` for turns over a minute; usage-only row otherwise.
   *  Usage comes from the provider's real token counts (contextStats), never
   *  from a local estimate. */
  turnEnd() {
    this.runningTools.clear();
    this.toolInputs.clear();
    if (this.options.json || this.options.quiet || !process.stdout.isTTY) return;
    const usage = this.lastContext && (this.lastContext.inputTokens > 0 || this.lastContext.cacheReadTokens > 0)
      ? formatContextFooter(this.lastContext, this.turnOutputTokens)
      : '';
    const elapsed = Date.now() - this.turnStartedAt;
    const noColor = this.options.noColor ?? false;
    if (elapsed > 60_000) {
      const line = turnSeparatorLine(elapsed, new Date(), noColor, usage ? [usage] : []);
      if (line) this.write(line);
      return;
    }
    if (usage) this.write(paint(`· ${usage}`, ['dim'], noColor));
  }

  /**
   * Render the structured before/after diff of an approval request (Codex
   * style). No-op when the request carries no diff or output is piped/quiet.
   * Printed before the y/N prompt so the user approves real changes, not prose.
   */
  approvalDiff(request?: ApprovalRequest) {
    if (!request?.diff || this.options.quiet) return;
    if (this.options.json) return; // desktop renders its own diff card from the event
    const block = renderApprovalDiff(request.diff, {
      noColor: this.options.noColor,
      width: terminalColumns(),
    });
    if (block) process.stdout.write(`${block}\n`);
  }

  /** Codex plan-panel progress block (plans.rs PlanUpdateCell). */
  boardProgress(board: TaskBoard) {
    if (this.options.json || this.options.quiet) return;
    const lines = formatPlanPanelLines(board, terminalColumns());
    for (const line of lines) {
      const header = /^• Updated Plan · (.*)$/.exec(line);
      if (header) {
        this.write(`${this.color('dim')}• ${this.color('reset')}${this.style('Updated Plan', 'bold')}${this.color('dim')} · ${header[1]}${this.color('reset')}`);
      } else {
        this.write(`${this.color('dim')}${line}${this.color('reset')}`);
      }
    }
  }

  assistantDelta(delta: string) {
    if (!delta) return;
    if (this.options.json) return this.jsonEvent('assistant_delta', { content: delta });
    this.stopSpinner();
    if (!this.streamingAssistant) {
      this.streamingAssistant = true;
      if (!this.options.quiet) {
        // Streamed rows carry the same dim `• ` prefix as finalized cells;
        // continuation deltas continue at column 0 without an indent.
        process.stdout.write(`${this.color('dim')}• ${this.color('reset')}`);
      }
    }
    const cleaned = this.streamCleaner.push(delta);
    if (!cleaned) return;
    process.stdout.write(cleaned);
  }

  assistant(content: string) {
    this.stopSpinner();
    // In `--json` mode the text is not for a terminal: the desktop transcript
    // renders markdown itself, so stripping decorations here cost it the
    // **bold**, the ## headings and — worst — every ``` fence, which turned
    // every streamed code block into plain prose once the turn finished. The
    // strip stays for the ANSI path, which has nothing else to render with.
    const plain = this.options.json ? content : stripMarkdownDecorations(content);
    if (this.streamingAssistant) {
      const tail = this.streamCleaner.flush();
      if (tail && !this.options.json && !this.options.quiet) process.stdout.write(tail);
      this.streamingAssistant = false;
      this.streamCleaner = new MarkdownStreamCleaner();
      if (this.options.json) return this.jsonEvent('assistant', { content: plain });
      if (!this.options.quiet) process.stdout.write('\n');
      return;
    }
    if (this.options.json) return this.jsonEvent('assistant', { content: plain });
    if (this.options.quiet) return;
    // AgentMarkdownCell (history_cell/messages.rs): dim `• ` prefix on the
    // first row, two-space indent on continuation rows.
    const lines = plain.replace(/\r\n/g, '\n').replace(/\r/g, '\n').split('\n');
    const shown = lines.slice(0, defaultBlockMaxLines);
    this.write(`${this.color('dim')}• ${this.color('reset')}${shown[0] ?? ''}`.trimEnd());
    for (const line of shown.slice(1)) this.write(`  ${line}`.trimEnd());
    if (lines.length > shown.length) {
      const bytes = Buffer.byteLength(plain, 'utf8');
      const size = bytes < 1024 ? `${bytes} B` : `${(bytes / 1024).toFixed(1)} KB`;
      this.write(`${this.color('dim')}  … ${lines.length - shown.length} more line(s), total ${size}${this.color('reset')}`);
    }
  }

  toolStart(tool: string, input: unknown, toolCallId?: string) {
    this.stopSpinner();
    this.toolIndex += 1;
    const key = toolCallId ? `call:${toolCallId}` : `tool:${tool}`;
    this.runningTools.set(key, Date.now());
    this.toolInputs.set(key, input);

    if (this.options.json) return this.jsonEvent('tool_start', { index: this.toolIndex, tool, input, stage: workflowStageForTool(tool, input), status: 'running', ...(toolCallId ? { toolCallId } : {}) });
    if (this.options.quiet) return;
    // exec_cell/render.rs running row: `[•] Running <title>` — the bullet is
    // the activity indicator (static dim fallback without truecolor), the
    // title is bold, detail dim.
    const title = execTitle(tool, input);
    const runningLabel = this.options.verbose ? `Tool ${this.toolIndex}` : 'Running';
    this.write(
      `  ${this.style('•', 'dim')} ${this.style(runningLabel, 'bold')}${title ? ` ${this.color('dim')}${title}${this.color('reset')}` : ''}`,
    );
  }

  toolResult(tool: string, result: ToolResult, toolCallId?: string) {
    this.stopSpinner();
    const key = toolCallId ? `call:${toolCallId}` : `tool:${tool}`;
    const startedAt = this.runningTools.get(key);
    const input = this.toolInputs.get(key);
    this.runningTools.delete(key);
    this.toolInputs.delete(key);
    const duration = startedAt ? `${Date.now() - startedAt}ms` : 'done';
    const plainOutput = stripMarkdownDecorations(result.output ?? '');
    if (this.options.json) {
      return this.jsonEvent('tool_result', {
        tool,
        stage: workflowStageForTool(tool, input),
        ...(toolCallId ? { toolCallId } : {}),
        ok: result.ok,
        durationMs: startedAt ? Date.now() - startedAt : undefined,
        output: plainOutput,
        data: result.data,
      });
    }
    if (this.options.quiet) return;

    if (!this.options.verbose) {
      // exec_cell/render.rs completed row: green/red bold bullet + bold "Ran"
      // + title, then a dim `  └ ` output block capped at TOOL_CALL_MAX_LINES
      // with the ui_consts.rs transcript hint on overflow.
      const bullet = this.style('•', result.ok ? 'green' : 'red');
      const title = execTitle(tool, undefined, plainOutput);
      this.write(`  ${bullet} ${this.style('Ran', 'bold')}${title ? ` ${this.color('dim')}${title}${this.color('reset')}` : ''}`);
      if (plainOutput.trim()) {
        const lines = plainOutput.replace(/\r\n/g, '\n').replace(/\r/g, '\n').split('\n');
        const shown = lines.slice(0, TOOL_CALL_MAX_LINES);
        for (const line of shown) {
          this.write(`${this.color('dim')}  └ ${line}${this.color('reset')}`.trimEnd());
        }
        if (lines.length > shown.length) {
          this.write(`${this.color('dim')}  └ … +${lines.length - shown.length} lines ${TRANSCRIPT_HINT}${this.color('reset')}`);
        }
      } else if (!result.ok) {
        this.write(`${this.color('dim')}  └ (no output)${this.color('reset')}`);
      }
      return;
    }

    const status = result.ok
      ? this.style(`✓ ok ${duration}`, 'green')
      : this.style(`✗ failed ${duration}`, 'red');
    this.writeKeyValue('result', status);
    if (plainOutput.trim()) {
      this.writeKeyValue('output', '');
      const bodyColor = result.ok ? this.color('dim') : this.color('red');
      this.writeBlock(plainOutput, bodyColor, { indent: '    ', noWrap: true });
    }
  }

  /**
   * Emit a recovery decision separately from the tool result. Keeping this as
   * its own event prevents a retry hint from replacing the original error and
   * lets the desktop show the complete route: failure → retry/switch → stop.
   */
  toolRecovery(event: ToolRecoveryEvent) {
    const stage = event.stage ?? workflowStageForTool(event.tool);
    const payload = { ...event, stage };
    if (this.options.json) return this.jsonEvent('tool_recovery', payload);
    if (this.options.quiet) return;
    const label = event.action === 'retry_same'
      ? 'Retrying'
      : event.action === 'switch_route'
        ? 'Switching route'
        : event.action === 'stop'
          ? 'Recovery stopped'
          : event.action === 'continue'
            ? 'Recovery complete'
            : 'Recovery';
    const target = event.nextTool && event.nextTool !== event.tool ? ` → ${event.nextTool}` : '';
    this.write(`  ${this.color('dim')}↳ ${this.style(label, event.action === 'stop' ? 'red' : 'cyan')}${target}${this.color('reset')}`);
    const detail = event.hint || event.reason;
    if (detail) this.write(`${this.color('dim')}    ${detail}${this.color('reset')}`);
  }

  info(content: string) {
    this.stopSpinner();
    const plain = stripMarkdownDecorations(content);
    if (this.options.json) return this.jsonEvent('info', { content: plain });
    if (this.options.quiet) return;
    this.write(`${this.color('dim')}${plain}${this.color('reset')}`);
  }

  error(content: string) {
    this.stopSpinner();
    const plain = stripMarkdownDecorations(content);
    if (this.options.json) {
      process.stderr.write(`${JSON.stringify({ type: 'error', content: plain })}\n`);
      return;
    }
    process.stderr.write(`${this.color('red')}${plain}${this.color('reset')}\n`);
  }

  final(ok: boolean, data: Record<string, unknown>) {
    this.stopSpinner();
    if (this.options.json) this.jsonEvent('final', { ok, ...data });
  }

  pauseSpinnerForPrompt() {
    this.stopSpinner();
  }

  resumeSpinnerAfterPrompt() {
    if (this.activeSpinnerText) this.startSpinner(this.activeSpinnerText);
  }

  private startSpinner(text: string) {
    if (this.options.quiet || this.options.json || !process.stdout.isTTY) return;
    this.stopSpinner();
    this.activeSpinnerText = text;
    this.activeSpinnerFrame = 0;
    this.spinnerStartedAt = Date.now();
    this.renderSpinner();
    // Upstream status_indicator_widget.rs animates at 32ms per frame.
    this.activeSpinner = setInterval(() => this.renderSpinner(), 32);
  }

  private stopSpinner() {
    if (!this.activeSpinner) return;
    clearInterval(this.activeSpinner);
    this.activeSpinner = undefined;
    process.stdout.write(`\r\u001b[K\r`);
  }

  /**
   * status_indicator_widget.rs status row: `• Working (12s • esc to interrupt)`
   * with the motion.rs bullet blink (600ms half-period) and optional inline
   * detail, all above the LIVE_PREFIX_COLS=2 baseline.
   */
  private renderSpinner() {
    const frame = this.activeSpinnerFrame;
    this.activeSpinnerFrame += 1;
    const elapsed = Date.now() - this.spinnerStartedAt;
    const line = statusIndicatorLine({
      frame,
      title: this.activeSpinnerText || 'Working',
      elapsedMs: elapsed,
      interruptHint: 'esc',
      detail: shortenModelLabel(this.modelHint),
      noColor: this.options.noColor ?? false,
    });
    process.stdout.write(`\r  ${line}\u001b[K   `);
  }

  /**
   * Session header banner (history_cell/session.rs): dim `╭─╮` box, inner
   * width capped at 56, `">_ " + bold name + dim "(v…)"`, then model and
   * directory rows.
   *
   * Widths are display columns (width.ts), not `.length`: a CJK directory, an
   * emoji, or a combining accent used to overflow the row and break the box
   * edge. Rows wider than the cap are folded (middle ellipsis) instead of
   * spilling past `│`. The box is also never wider than the terminal.
   */
  private writeSessionHeader(config: AppConfig, provider: Provider) {
    const noColor = this.options.noColor ?? false;
    const dim = (value: string) => paint(value, ['dim'], noColor);
    const nameLine = `${dim('>_ ')}${this.style('aicode', 'bold')}${this.options.version ? dim(` (v${this.options.version})`) : ''}`;
    const modelRow = `${dim('model: ')}${provider.model || provider.name}`;
    const dirRow = `${dim('directory: ')}${config.workspaceRoot}`;
    // Never let the box exceed the terminal: the old 32-column terminal floor
    // plus the 24-column inner floor produced a 32-column frame at 20 columns.
    // `inner` counts the two `│ ` + ` │` columns, so content gets `inner - 4`.
    const cap = Math.min(56, Math.max(8, terminalColumns() - 2));
    const inner = Math.min(cap, Math.max(
      displayWidth(stripAnsi(nameLine)),
      displayWidth(stripAnsi(modelRow)),
      displayWidth(stripAnsi(dirRow)),
    ) + 4);
    const contentWidth = Math.max(1, inner - 4);
    const fold = (row: string) => foldMiddle(row, contentWidth);
    this.write(dim(`╭${'─'.repeat(inner)}╮`));
    for (const row of [fold(nameLine), '', fold(modelRow), fold(dirRow)]) {
      const pad = ' '.repeat(Math.max(0, inner - 2 - displayWidth(stripAnsi(row))));
      this.write(`${dim('│ ')}${row}${pad}${dim(' │')}`);
    }
    this.write(dim(`╰${'─'.repeat(inner)}╯`));
  }

  /**
   * Codex user message (history_cell/messages.rs): `› ` bold+dim prefix with a
   * two-space continuation indent, no box. Upstream also tints the whole block
   * with the user-message background, but only when the terminal palette is
   * known — style.rs falls back to unstyled when it is not, and we cannot read
   * the palette from Node, so we take that fallback.
   */
  private writeUserBubble(prompt: string) {
    const lines = prompt
      .replace(/\r\n/g, '\n')
      .replace(/\r/g, '\n')
      .split('\n')
      .slice(0, 12);
    this.write('');
    this.write(`${this.style('›', 'bold', 'dim')} ${this.color('white')}${lines[0] ?? ''}${this.color('reset')}`.trimEnd());
    for (const line of lines.slice(1)) {
      this.write(`  ${line}`.trimEnd());
    }
    const total = prompt.split(/\r?\n/).length;
    if (total > lines.length) {
      this.write(`${this.color('dim')}  … ${total - lines.length} more line(s)${this.color('reset')}`);
    }
  }

  private writeKeyValue(key: string, value: string) {
    this.write(`  ${this.label(key)} ${value}`.trimEnd());
  }

  /**
   * First-session command list (session.rs first-run copy): dim intro line,
   * command names in normal color, dim descriptions, two-space indent.
   */
  welcomeCommands() {
    if (this.options.json || this.options.quiet) return;
    const noColor = this.options.noColor ?? false;
    const dim = (value: string) => paint(value, ['dim'], noColor);
    const rows: Array<[string, string]> = [
      ['/init', 'create AGENTS.md workspace instructions'],
      ['/model', 'show or switch the active model'],
      ['/plan', 'task board (confirm|pause|continue)'],
      ['/review', 'review the current changes'],
      ['/help', 'floating command palette'],
    ];
    const width = Math.max(1, terminalColumns());
    this.write(truncateToWidth(dim('  To get started, describe a task or try one of these commands:'), width, '…'));
    this.write('');
    for (const [command, description] of rows) {
      this.write(truncateToWidth(`  ${command}${dim(` - ${description}`)}`, width, '…'));
    }
    this.write('');
    // chat_composer.rs footer hints: Esc interrupts a running turn (and
    // backtracks when idle); Ctrl-C is a double-press quit.
    this.write(dim(`  ${composerHint(terminalColumns() - 2)}`));
  }

  private writeBlock(content: string, color: string, options: { indent?: string; maxLines?: number; noWrap?: boolean } = {}) {
    const indent = options.indent ?? '  ';
    const maxLines = options.maxLines ?? defaultBlockMaxLines;
    // Default noWrap: only split on real newlines. Column wrap is opt-in (legacy / rare).
    const noWrap = options.noWrap !== false;
    const width = Math.max(24, terminalColumns() - displayWidth(indent));
    const lines = noWrap
      ? content.replace(/\r\n/g, '\n').replace(/\r/g, '\n').split('\n')
      : wrapLines(content, width);
    const shown = lines.slice(0, maxLines);
    for (const line of shown) {
      this.write(`${indent}${color}${line}${this.color('reset')}`.trimEnd());
    }
    if (lines.length > shown.length) {
      const bytes = Buffer.byteLength(content, 'utf8');
      const size = bytes < 1024 ? `${bytes} B` : `${(bytes / 1024).toFixed(1)} KB`;
      this.write(`${indent}${this.color('dim')}… ${lines.length - shown.length} more line(s), total ${size}${this.color('reset')}`);
    }
  }

  private jsonEvent(type: string, payload: Record<string, unknown>) {
    process.stdout.write(`${JSON.stringify({ type, ...payload })}\n`);
  }

  private write(content: string) {
    process.stdout.write(`${content}\n`);
  }

  private label(value: string) {
    return `${this.color('dim')}${value}:${this.color('reset')}`;
  }

  private style(value: string, ...names: Array<keyof typeof colors>) {
    return `${names.map((name) => this.color(name)).join('')}${value}${this.color('reset')}`;
  }

  private color(name: keyof typeof colors) {
    return this.options.noColor ? '' : colors[name];
  }
}

/**
 * exec_cell title summary: the tool name plus its primary target
 * (path / command / query), mirroring how upstream titles each exec row with
 * the command it ran.
 */
function execTitle(tool: string, input?: unknown, output?: string): string {
  const record = input && typeof input === 'object' ? input as Record<string, unknown> : {};
  const target = record.path ?? record.command ?? record.query ?? record.pattern ?? record.url;
  if (typeof target === 'string' && target.trim()) {
    const text = target.replace(/\s+/g, ' ').trim();
    return `${tool} ${truncate(text, 60)}`;
  }
  if (output) {
    const firstLine = output.trim().split('\n')[0] ?? '';
    if (firstLine) return `${tool} · ${truncate(firstLine.replace(/\s+/g, ' ').trim(), 60)}`;
  }
  return tool;
}

/** Keep a trailing ANSI reset while folding the middle of a styled row. */
const RESET = '\u001b[0m';

/**
 * Fold `value` to `max` display columns, keeping both ends:
 * `C:\Users\…\very\deep\dir`. Styles may wrap the string (dim label, bold
 * value); the fold is applied to the plain text and the original styling is
 * re-applied around it, so no escape sequence is ever cut.
 */
function foldMiddle(value: string, max: number): string {
  if (displayWidth(stripAnsi(value)) <= max) return value;
  const plain = stripAnsi(value);
  const ellipsis = '…';
  const budget = max - displayWidth(ellipsis);
  if (budget <= 0) return ellipsis;
  // Prefer the tail (the file/directory name is the informative part).
  const head = Math.max(4, Math.floor(budget * 0.35));
  const tail = budget - head;
  const headText = takeByDisplayWidth(plain, head);
  let tailText = '';
  let tailWidth = 0;
  const tokens = Array.from(plain);
  for (let i = tokens.length - 1; i >= 0 && tailWidth < tail; i -= 1) {
    const char = tokens[i]!;
    const width = charDisplayWidth(char);
    if (tailWidth + width > tail) break;
    tailText = char + tailText;
    tailWidth += width;
  }
  // Re-wrap with the original leading/trailing SGR codes when present.
  const leading = value.match(/^(?:\u001b\[[0-9;]*m)+/)?.[0] ?? '';
  const folded = `${leading}${headText}${ellipsis}${tailText}${leading ? RESET : ''}`;
  return folded;
}

function truncate(value: string, max: number) {
  return truncateToWidth(value, max);
}

function terminalColumns() {
  return Math.min(Math.max(process.stdout.columns || 88, 12), 120);
}

function wrapLines(content: string, width: number) {
  return content.split(/\r?\n/).flatMap((line) => wrapLine(line, width));
}

function wrapLine(line: string, width: number) {
  if (line === '') return [''];
  const wrapped: string[] = [];
  let current = '';
  let currentWidth = 0;
  for (const char of line) {
    const charWidth = charDisplayWidth(char);
    if (current && currentWidth + charWidth > width) {
      wrapped.push(current);
      current = '';
      currentWidth = 0;
    }
    current += char;
    currentWidth += charWidth;
  }
  wrapped.push(current);
  return wrapped;
}

function shortenModelLabel(model: string) {
  if (!model) return 'model';
  const bare = model.includes('/') ? model.split('/').pop()! : model;
  return truncateToWidth(bare, 18, '…');
}

