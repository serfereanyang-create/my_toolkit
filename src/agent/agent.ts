import { createHash, randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import type { AppConfig } from '../config/types.js';
import type { GitProcess } from '../git-safety/git.js';
import type { GitRemotePublisher } from '../git-safety/publisher.js';
import type { GitRepository } from '../git-safety/repository.js';
import type { GitRollbackService } from '../git-safety/rollback.js';
import type { GitSafetyService } from '../git-safety/service.js';
import type { GitUnitContext, GitUnitOutcome, GitUnitResult } from '../git-safety/types.js';
import { askForApproval } from '../safety/policy.js';
import type { AgentAction, Provider } from '../providers/types.js';
import { withModelRetry } from '../providers/retry.js';
import { maybeAutoCompact, maybeMidTurnCompact, SUMMARY_PREFIX, type CompactUsageSink } from './autoCompact.js';
import type { HookRegistry } from '../hooks/hooks.js';
import type { CheckpointStore } from '../session/checkpoint.js';
import type { SessionRecord, SessionStore } from '../session/store.js';
import type { McpManager } from '../mcp/manager.js';
import { ToolRegistry, type PreparedToolCall } from '../tools/registry.js';
import { limitProviderTools, resolveToolScope, selectScopedTools, type ToolScope, type ResolvedToolScope } from '../tools/scope.js';
import { classifyToolScopeReason, type ToolScopeReason } from '../tools/scopeReason.js';
import { workflowStageForTool, type TerminalUI, type ToolRecoveryEvent } from '../ui/terminal.js';
import { executeCommandPlan, extractCommand, formatCommandStrategy, planCommand } from './commandExtract/index.js';
import { formatProjectContext, readProjectContext } from './context.js';
import { loadGlobalMemorySummary } from '../memory/global.js';
import { buildMemoryDetailBlock, buildMemoryIndexBlock } from '../memory/context.js';
import { compactMessagesForModel } from './contextBudget.js';
import { autoCompactTokenLimit, resolveModelContextWindow } from './modelWindows.js';
import { ToolHealthTracker } from './toolHealth.js';
import { buildToolSystemPrompt, buildToolSystemPromptParts } from '../providers/protocol.js';
import { planLocalFallback } from './fallback.js';
import { isExplicitCreateReadback, PLANNING_TURN_INSTRUCTION } from '../tasks/planner.js';
import { SURVEY_READ_TOOLS, shouldSurveyFirst, surveyBlocksTool, surveyRefusal } from '../tasks/survey.js';
import { formatToolStrategy, planToolStrategy, recentToolResultsFromSession, recoveryHintForToolFailure, nextStepHint } from './toolStrategy.js';
import { resolveSessionLocale, type Locale } from '../i18n/locale.js';
import { isBlockedOutput, isCancelledOutput } from '../i18n/messages.js';
import { formatGenericResultCard, formatResultCard, isMetaTranslatedDone } from '../ui/resultCard.js';
import { appendUsage, resolveUsageLogPath } from '../usage/ledger.js';
import { buildDispatchRows, foldCompactionOutcome, turnHasSpend, type TierBucket, type TierUsage } from '../usage/turnAccounting.js';
import { recordDispatch } from '../dispatch/dispatchLedger.js';
import { createDispatchPlan, type DispatchPlan } from '../dispatch/plan.js';
import { pickStepTier } from '../dispatch/stepRouter.js';
import type { DispatchTier } from '../dispatch/tierRouter.js';
import { recordTrajectory, TRAJECTORY_TAIL } from '../session/modelTrajectory.js';
import { buildLowCacheHint, collectCacheProbe } from '../probe/cacheProbe.js';
import type { SubAgentOptions, ToolDefinition, ToolResult } from '../tools/types.js';
import { getReasoningCapability, clampReasoningEffort } from '../providers/capabilities.js';
import { analyzeTaskComplexity } from '../tasks/complexity.js';
import { COMPUTER_USE_STRATEGY, computerUseShouldWake, promptNeedsComputerUse, promptNeedsForegroundComputerUse } from '../tools/computer.js';
import { BACKGROUND_BROWSER_STRATEGY, createBackgroundBrowserTools } from '../tools/backgroundBrowser.js';
import { BACKGROUND_APP_STRATEGY, createBackgroundAppTools } from '../tools/backgroundApp.js';
import { BACKGROUND_NATIVE_STRATEGY, createBackgroundNativeTools } from '../tools/backgroundNative.js';
import { discoverApplicationTool, APPLICATION_DISCOVERY_TOOL_NAME, type ApplicationDiscoveryPayload } from '../tools/applicationDiscovery.js';
import { Supervisor } from '../supervisor/supervisor.js';
import { AutoReviewGate, reviewAction } from '../safety/autoReview.js';
import { withRequestControl } from '../providers/requestControl.js';
import { createAgentPromptProfile } from '../prompt/profile.js';
import { PromptPrefixAuditor } from '../prompt/cache.js';
import { PromptRuntimeController, type PromptReminder } from '../prompt/runtime.js';
import { microcompactMessages } from './compaction.js';
import { abortable } from '../utils/cancellation.js';

type PromptCacheBasis = {
  stablePrefix: string;
  totalChars: number;
};
const activeTurnControllers = new WeakMap<AgentRuntime, Set<AbortController>>();
const preparedToolActions = new WeakMap<AgentAction, { registry: ToolRegistry; call: PreparedToolCall; fingerprint: string }>();
const runtimeToolHealth = new WeakMap<AgentRuntime, ToolHealthTracker>();

/** Maximum tool actions accepted from one provider response. */
export const DEFAULT_MAX_ACTIONS_PER_RESPONSE = 64;
const HARD_MAX_ACTIONS_PER_RESPONSE = 256;

function resolveMaxActionsPerResponse(): number {
  const raw = process.env.AICODE_MAX_ACTIONS_PER_RESPONSE;
  if (!raw) return DEFAULT_MAX_ACTIONS_PER_RESPONSE;
  const value = Number.parseInt(raw, 10);
  if (!Number.isFinite(value) || value <= 0) return DEFAULT_MAX_ACTIONS_PER_RESPONSE;
  return Math.min(HARD_MAX_ACTIONS_PER_RESPONSE, value);
}

/**
 * Post-turn bookkeeping (the automatic memory entry, the reflexion lesson) is
 * started but not awaited, so a slow disk never delays the answer. Those writes
 * still have to finish before the process — or a test's temp workspace — goes
 * away; close() drains this set.
 */
const backgroundWrites = new Set<Promise<unknown>>();

export function trackBackgroundWrite(task: Promise<unknown>) {
  backgroundWrites.add(task);
  void task.catch(() => undefined).finally(() => backgroundWrites.delete(task));
}

/** Wait for every post-turn write started so far. */
export async function flushBackgroundWrites() {
  while (backgroundWrites.size > 0) {
    await Promise.allSettled([...backgroundWrites]);
  }
}

export type AgentRuntime = {
  requestSignal?: AbortSignal;
  cancelCurrentTurn?: () => void;
  config: AppConfig;
  provider: Provider;
  tools: ToolRegistry;
  allTools?: ToolRegistry;
  /** Tools omitted from the provider payload by the endpoint cap this turn. */
  droppedToolNames?: Set<string>;
  toolFilter?: (tool: Pick<ToolDefinition, 'name' | 'risk' | 'description'>) => boolean;
  hostToolInvoke?: import('../cli/hostToolBroker.js').HostToolInvoker;
  sessions: SessionStore;
  checkpoints?: CheckpointStore;
  session: SessionRecord;
  ui: TerminalUI;
  lastPromptCacheBasis?: PromptCacheBasis;
  /** Last provider context/cache snapshot, persisted at the end of a turn. */
  lastContextStats?: Record<string, unknown>;
  /** Last provider snapshot with cacheReadTokens > 0, used after a cold restart. */
  lastCacheStats?: Record<string, unknown>;
  /** Tool failure health belongs to this runtime/session, never the process. */
  toolHealth?: ToolHealthTracker;
  /** Runtime prompt detectors shared by turns in this agent session. */
  promptRuntime?: PromptRuntimeController;
  /** Audits the stable prompt prefix without changing provider behavior. */
  promptPrefixAuditor?: PromptPrefixAuditor;
  /** Prevents repeated cache-drift notices from flooding the UI. */
  promptPrefixDriftWarned?: boolean;
  hooks?: HookRegistry;
  /**
   * Plain approval callback (REPL, git-safety, board-commit confirms). The
   * optional second argument carries the structured ApprovalRequest (incl. a
   * before/after diff) when the caller has one, so interactive UIs can render
   * a real Codex-style diff instead of prose-only text. Return stays boolean
   * for backward compatibility; desktop allow_session flows via toolConfirm.
   */
  confirm?: (
    message: string,
    request?: import('../tools/types.js').ApprovalRequest,
  ) => Promise<boolean>;
  /**
   * Optional structured approval callback for tool execution.
   * When set, replaces the plain `confirm` shim inside ToolContext so UIs
   * (desktop bridge) can carry tool/risk/input/reason metadata to the user.
   */
  toolConfirm?: (
    message: string,
    request?: import('../tools/types.js').ApprovalRequest,
  ) => Promise<import('../tools/types.js').ApprovalDecision>;
  gitSafety?: GitSafetyService;
  gitRollback?: GitRollbackService;
  gitPublisher?: GitRemotePublisher;
  gitProcess?: GitProcess;
  gitRepository?: GitRepository;
  mcp?: McpManager;
  reloadMcp?: () => Promise<McpManager>;
  commandJobs?: import('../safety/commandJobs.js').CommandJobService;
  /** Project memory store (.aicode/memory) for cross-session recall. */
  memory?: import('../memory/store.js').ProjectMemoryStore;
  /** Reflexion store (.aicode/reflections.json): terminal-failure lessons. */
  reflections?: import('../reflection/store.js').ReflectionStore;
  /**
   * Automation manager shared across /automate slash commands in this session.
   * Created lazily so watcher/git/cron resources live as long as the runtime
   * and are released when the runtime is closed.
   */
  automationManager?: import('../automation/manager.js').AutomationManager;
  /** Files staged via /attach or /paste-image for the next user turn. */
  pendingAttachments?: import('../cli/attachments.js').Attachment[];
  /** Sticky UI language for approval prompts and gate messages. */
  locale?: Locale;
  /**
   * Live reasoning/thinking effort tier. Mutable so the desktop bridge can
   * change it per message (via a `set_effort` stdin command) without respawning
   * the child. Passed into every provider.complete() call.
   */
  reasoningEffort?: import('../providers/types.js').ReasoningEffort;
  toolScope?: ToolScope;
  resolvedToolScope?: ResolvedToolScope;
  /**
   * Monotonic floor for the session's tool scope. Once a turn needs the write
   * tools, later turns keep them even when their phrasing looks small.
   *
   * Kept separate from `resolvedToolScope` on purpose: expert routing (see
   * tasks/runtime.ts) temporarily overwrites `resolvedToolScope` for its own
   * task and restores it afterwards, so using that field as the floor would let
   * a task-board expert lower the session floor by accident.
   */
  sessionToolScopeFloor?: ResolvedToolScope;
  /**
   * Called with the scope every agent turn actually ran with, right after the
   * resolver records it.
   *
   * `resolvedToolScope` alone cannot be observed after the fact: it is
   * overwritten when expert routing runs a turn of its own. `sessionToolScopeFloor`
   * is the session truth but carries no reason, and the desktop picker needs
   * both — the value AND which signal produced it, since "an earlier turn
   * widened this" reads very differently from "this task is large".
   *
   * The desktop bridge installs this hook. Turns the bridge itself started
   * (desktop user messages) are reported by the bridge's own post-turn path, so
   * the hook exists for the entries the bridge cannot see: task-board actions,
   * automation runs and sub-agents.
   */
  toolScopeResolvedHook?: (scope: ResolvedToolScope, prompt: string, reason: ToolScopeReason) => void;
  /**
   * True for the current turn when the computer-control tools are live:
   * either the session armed them via `/computer use`, or full access
   * (approval 'auto') + desktop "任意应用" lets the agent self-wake.
   */
  computerUseActive?: boolean;
  /** Current turn contains a desktop software-control request. */
  applicationControlActive?: boolean;
  /** Tool-call index at which the current turn started, for discovery gating. */
  applicationDiscoveryTurnStart?: number;
  /**
   * Current sub-agent nesting depth. 0 = root agent, 1 = first-level sub-agent.
   * spawn_subagent refuses to run when depth >= MAX_SUBAGENT_DEPTH (3) to
   * prevent unbounded recursion.
   */
  subAgentDepth?: number;
  /**
   * Which 省钱分级 tier this runtime runs on, when it runs on one.
   *
   * Set by the sub-agent runner after applyTierOverride resolves the tier; the
   * turn's usage block reads it to write the tiered-dispatch ledger, which is
   * the only place real token counts are available.
   */
  dispatchTier?: 'expensive' | 'standard' | 'cheap';
  /**
   * Injected by repl.ts so spawn_subagent can invoke a new agent turn
   * without a dynamic import (which would create a circular dependency).
   * Set to undefined when subAgentDepth >= MAX_SUBAGENT_DEPTH.
   */
  runSubAgentTurn?: (runtime: AgentRuntime, goal: string) => Promise<string>;
  /**
   * Popup-first confirmation channel for the lazy-dev guard. Desktop sessions
   * inject one so the translation confirm can be answered in a dialog; the
   * plain REPL leaves it undefined and keeps the numbered-text flow.
   */
  guardConfirmation?: import('../guard/types.js').GuardConfirmationChannel;
  taskBoardEmit?: (board: unknown) => void;
  /**
   * The user's original request for the planning turn currently in flight.
   *
   * `propose_plan` reads it to record the board's `goal`. The tool cannot
   * recover it any other way: during a planning turn the prompt is a planning
   * instruction, not the user's words, and the goal must be the user's.
   */
  planGoal?: string;
  /**
   * Set by `propose_plan` when it persists a board. The planning turn reads it
   * to decide whether the model planned or whether to fall back to the
   * template. A board id is not a usable signal here: revising a plan reuses
   * the session's existing draft board id.
   */
  planProposed?: boolean;
  /**
   * Injected by the desktop bridge to surface subagent runs in the 子智能体
   * directory (running / finished). Emitted by runSubAgent at start and at
   * completion; the terminal UI is unaffected because the hook is optional and
   * embedding-layer only.
   */
  subagentEmit?: (payload: {
    phase: 'started' | 'done';
    id: string;
    goal: string;
    expert: string;
    ok?: boolean;
    answer?: string;
    /** The subagent's own session id (distinct from the parent session). */
    subSessionId?: string;
    durationMs?: number;
    steps?: number;
  }) => void;
  /**
   * Injected by the desktop bridge to surface a finished code review as
   * structured findings, so the 审查 tab can render P0-P3 groups with
   * click-to-jump instead of parsing the transcript. The review itself is
   * recorded in session history regardless (review/writeback.ts); this hook is
   * only how the renderer hears about it while the session is live.
   */
  reviewEmit?: (payload: {
    /** What was reviewed, as shown to the user. */
    label: string;
    ok: boolean;
    /** Present when the review could not run. */
    error?: string;
    /** True when the reply did not match the rubric's schema. */
    unparsed?: boolean;
    findings: Array<{
      title: string;
      body: string;
      priority?: number;
      confidenceScore?: number;
      filePath?: string;
      lineStart?: number;
      lineEnd?: number;
    }>;
    outcome?: 'correct' | 'incorrect' | 'unknown';
    explanation?: string;
    /** The sub-session the review ran in, for drill-down. */
    subSessionId?: string;
    durationMs?: number;
  }) => void;
  compactEmit?: (payload: {
    phase: 'started' | 'completed' | 'failed';
    auto: boolean;
    before?: number;
    after?: number;
    reason?: string;
  }) => void;
  /**
   * Cooperative-cancel predicate. Set by the desktop bridge (or any embedding
   * loop) on the `cancel` command; the agent loop polls it at safe boundaries
   * (between steps, before a model call / tool execution) and aborts the turn
   * with a CancelledError. A running tool call is never interrupted — the turn
   * stops at the next checkpoint.
   */
  cancelRequested?: () => boolean;
  /**
   * Aggregates every unit of work in this session (subagents, board tasks,
   * turns) so a caller can answer "what is running and is any of it stuck"
   * without joining three event streams by hand. Created lazily by
   * `supervisorFor`; the CLI runs unchanged when nobody reads it.
   */
  supervisor?: import('../supervisor/supervisor.js').Supervisor;
  /**
   * Called whenever the supervisor's state changes, so an embedding layer can
   * push an aggregate progress snapshot to its UI. Optional and embedding-only:
   * the terminal CLI never sets it.
   */
  supervisorEmit?: () => void;
  /**
   * Model round-trips the most recent turn made.
   *
   * Written by the agent loop rather than returned from it: the loop has eight
   * return paths, and a caller that needs the count (rollover does) must not
   * depend on all eight remembering to set it.
   */
  lastTurnSteps?: number;
  /**
   * How many tools the provider was actually sent on the LAST round-trip of
   * the most recent turn.
   *
   * `usage.jsonl` records `runtime.tools.list().length` because that is all it
   * could see, but that is the whole registry — before the scope filter, the
   * post-scope injections and the `limitProviderTools` cap. It reads 363 on a
   * turn that sent 246, and it reads the same number for `compact` and `full`,
   * which is exactly the field a cache diagnosis needs to tell apart. Written
   * by the loop next to `lastTurnSteps` for the same reason: eight return
   * paths, one writer.
   */
  lastTurnSentToolCount?: number;
  /**
   * Denial-streak state for the auto-reviewer.
   *
   * On the runtime rather than a local, because the reviewer is consulted from
   * `executeToolAction` — a different function from the loop that owns the turn.
   */
  autoReviewGate?: AutoReviewGate;
};

/**
 * The runtime's supervisor, created on first use.
 *
 * Lazily created so a plain CLI session pays nothing for a surface only the
 * embedding layers read.
 */
export function supervisorFor(runtime: AgentRuntime): import('../supervisor/supervisor.js').Supervisor {
  if (!runtime.supervisor) {
    runtime.supervisor = new Supervisor();
    // Wired once, at creation: every later mutation notifies without the call
    // sites having to remember.
    const emit = runtime.supervisorEmit;
    if (emit) runtime.supervisor.onChange = () => emit();
  }
  return runtime.supervisor;
}

export type AgentTurnOptions = {
  gitSafetyUnit?: GitUnitContext;
  /** Optional multimodal parts (images) for the user turn. */
  parts?: import('../providers/types.js').MessagePart[];
  /** Display/log text; defaults to prompt. */
  displayText?: string;
};

export type AgentTurnResult = {
  ok: boolean;
  session: SessionRecord;
  reason?: string;
  finalAnswer?: string;
  hadTerminalFailure?: boolean;
  /** Keep recoverable model follow-up failures in internal status/logs without
   * turning the preserved tool result into a large red user-facing error row. */
  suppressUserError?: boolean;
  outcome?: GitUnitOutcome;
  gitSafety?: GitUnitResult;
  /**
   * Model round-trips this turn actually made.
   *
   * Reported by the loop because callers cannot derive it: counting assistant
   * messages undercounts a tool-only run (a segment that makes three tool calls
   * and stops on budget leaves one message), which is exactly the number a
   * rollover decision needs to be right about.
   */
  steps?: number;
  /**
   * Whether the turn changed anything: it ran at least one tool.
   *
   * `ok` means "the loop ended without an error" — a model that answers a
   * question, or declines a request, sets `ok` while doing no work at all.
   * Callers that need to tell "done" from "nothing happened" must read this
   * rather than inferring from `ok`.
   */
  producedActivity?: boolean;
};

/** Thrown at a safe boundary when the user requested cancel via runtime.cancelRequested. */
export class CancelledError extends Error {
  constructor(message = 'cancelled by user') {
    super(message);
    this.name = 'AgentCancelledError';
  }
}

/** Abort the turn at the current checkpoint when a cancel was requested. */
export function throwIfCancelled(runtime: AgentRuntime): void {
  if (runtime.cancelRequested?.() || runtime.requestSignal?.aborted) throw new CancelledError();
}

function healthFor(runtime: AgentRuntime): ToolHealthTracker {
  const explicit = runtime.toolHealth;
  if (explicit) return explicit;
  const existing = runtimeToolHealth.get(runtime);
  if (existing) return existing;
  const created = new ToolHealthTracker();
  runtimeToolHealth.set(runtime, created);
  return created;
}

export async function runAgentTurn(runtime: AgentRuntime, prompt: string, options: AgentTurnOptions = {}): Promise<AgentTurnResult> {
  const previousSignal = runtime.requestSignal;
  const previousCancel = runtime.cancelCurrentTurn;
  const controller = new AbortController();
  const controllers = activeTurnControllers.get(runtime) ?? new Set<AbortController>();
  controllers.add(controller);
  activeTurnControllers.set(runtime, controllers);
  runtime.requestSignal = previousSignal ? AbortSignal.any([previousSignal, controller.signal]) : controller.signal;
  runtime.cancelCurrentTurn = () => { for (const active of controllers) active.abort(new CancelledError()); };
  try { return await runControlledAgentTurn(runtime, prompt, options); }
  finally {
    try { if (runtime.requestSignal.aborted) await runtime.commandJobs?.settleCancellation?.(runtime.requestSignal); }
    finally { controllers.delete(controller); if (!controllers.size) activeTurnControllers.delete(runtime); runtime.requestSignal = previousSignal; runtime.cancelCurrentTurn = previousCancel; }
  }
}

async function runControlledAgentTurn(runtime: AgentRuntime, prompt: string, options: AgentTurnOptions): Promise<AgentTurnResult> {
  runtime.ui.turnStart(options.displayText ?? prompt);

  const ownsUnit = !options.gitSafetyUnit && Boolean(runtime.gitSafety);
  let unit = options.gitSafetyUnit;
  if (ownsUnit && runtime.gitSafety) {
    unit = await runtime.gitSafety.startUnit({
      kind: 'turn',
      sessionId: runtime.session.id,
      turnId: `turn_${randomUUID()}`,
    }, {
      confirm: resolveConfirm(runtime),
      onWarning: (message) => runtime.ui.info(summarizeGitSafetyWarning(message)),
      locale: resolveSessionLocale({
        text: options.displayText ?? prompt,
        previous: runtime.locale,
      }),
    });
  }

  // Accumulate REAL token usage across every model step in this turn, then
  // persist one ledger line with the turn total. Written whether the turn
  // succeeds or fails, so genuine usage is never lost.
  const usageTotals: { inputTokens: number; outputTokens: number; cacheReadTokens?: number; cacheCreationTokens?: number; localCachePredictedRate?: number } = { inputTokens: 0, outputTokens: 0 };
  /**
   * Spend from automatic context compaction, which runs outside the step loop
   * (it calls `provider.complete` directly for the summary) and therefore never
   * lands in `usageTotals`. Kept separately so the ledger can report it instead
   * of silently omitting a full-history summarization the provider billed for.
   */
  const compactUsage: CompactUsageSink = { calls: 0, inputTokens: 0, outputTokens: 0, outcome: 'failed' };
  /**
   * The provider/model that ran the compaction, snapshotted immediately before
   * each compaction call (see `runAgentTurnCore`). The main loop swaps
   * `runtime.provider` per step, so by turn end the runtime may hold a
   * different tier than the one that answered the summary.
   */
  const compactIdentity = { provider: runtime.provider.name, model: runtime.provider.model };
  /**
   * The same totals, split by dispatch tier.
   *
   * A turn is no longer on one tier from start to finish — the plan/final-answer
   * calls run on the expensive model and the mechanical follow-through on the
   * cheap one — so a single ledger row stamped with the tier of whichever call
   * happened to be last would misreport both halves. One row per tier that
   * actually answered. Each bucket also remembers which provider answered it:
   * at turn end `runtime.provider` only holds the LAST tier's model, so stamping
   * the rows from it named the cheap model on the expensive row too.
   */
  const tierUsage: TierUsage = new Map<DispatchTier, TierBucket>();
  /**
   * Per-turn dispatch plan (see dispatch/plan.ts): which tiers exist this turn
   * and one provider per tier. Built once per turn — resolving reads a config
   * file and constructs clients, and a plan that changed mid-turn would make the
   * ledger lie about what actually ran. `null` means "no tiering this turn",
   * which is the normal case on a machine with a single provider.
   */
  const dispatchPlan = createDispatchPlan(runtime);
  // Correlation fields for the usage ledger: turn identity, tool activity,
  // and task-board linkage make per-session/per-task drill-down possible.
  const turnId = `turn_${randomUUID().slice(0, 8)}`;
  const turnStartedAt = Date.now();
  const toolCallsBefore = runtime.session.toolCalls.length;
  await runtime.sessions.setLastTurn(runtime.session, {
    prompt,
    ...(options.displayText !== undefined ? { displayText: options.displayText } : {}),
    ...(options.parts !== undefined ? { parts: options.parts } : {}),
    status: 'running',
    startedAt: new Date(turnStartedAt).toISOString(),
  });

  let coreResult: AgentTurnResult = { ok: true, session: runtime.session, outcome: 'done' };
  const transcript = { partial: '' };
  let thrown: unknown;
  try {
    coreResult = await runAgentTurnCore(runtime, prompt, options, usageTotals, transcript, tierUsage, dispatchPlan, compactUsage, compactIdentity);
  } catch (error) {
    thrown = error;
    if (error instanceof CancelledError || runtime.cancelRequested?.() || runtime.requestSignal?.aborted) {
      runtime.session.providerContinuation = undefined;
      const stoppedReply = transcript.partial.trim() ? `${transcript.partial}\n\n（本轮已停止，以上为中断前收到的内容。）` : '本轮已停止，已完成的操作和输出仍保留。';
      try { await runtime.sessions.appendMessage(runtime.session, { role: 'assistant', content: stoppedReply, interrupted: true }); }
      catch (saveError) { runtime.ui.info(`已停止，但保存中断回复失败：${errorMessage(saveError)}`); }
      // A user cancel is NOT a terminal failure: no fallback/recover, no
      // "failed" record. Tools that already ran keep their results in the
      // session; /retry replays the same prompt fresh. It also completes the
      // turn normally (outcome 'cancelled') — do not rethrow to callers.
      thrown = undefined;
      coreResult = {
        ok: false,
        session: runtime.session,
        reason: 'cancelled by user',
        outcome: 'cancelled',
        hadTerminalFailure: false,
        finalAnswer: stoppedReply,
      };
      // NOTE: a compaction killed mid-flight is folded to `cancelled` where the
      // ledger is written (see `ledgerCompact` below), not here: the sink's
      // type only knows completed/failed and mutating it would be unsound.
    } else {
      coreResult = {
        ok: false,
        session: runtime.session,
        reason: error instanceof Error ? error.message : String(error),
        outcome: 'failed',
        hadTerminalFailure: true,
      };
    }
  }

  // Codex-style per-turn footer (real context/cache numbers from the last
  // contextStats snapshot). Runs for ok/failed/cancelled turns alike.
  runtime.ui.turnEnd();

  /**
   * Did this turn actually change anything?
   *
   * Modelled on codex's per-turn activity accounting
   * (codex-rs/ext/goal/src/accounting.rs): a turn is "active" when it ran a tool
   * or wrote files. A turn that only produced prose is not.
   *
   * This exists because `ok: true` means "the loop ended without an error", not
   * "the work was done" — codex's own `TurnStatus::Completed` is an
   * execution-liveness status and its TUI says "done" for a turn that ran no
   * tools at all. Reporting that as 任务完成 tells the user something false, so
   * the distinction is tracked explicitly rather than inferred from `ok`.
   */
  const toolCallsThisTurn = runtime.session.toolCalls.length - toolCallsBefore;
  const producedActivity = toolCallsThisTurn > 0;

  // Persist the final lifecycle status of the replayed payload. The payload
  // itself (prompt/parts) is kept so /retry can replay the same user turn.
  try {
    await runtime.sessions.setLastTurn(runtime.session, {
      prompt,
      ...(options.displayText !== undefined ? { displayText: options.displayText } : {}),
      ...(options.parts !== undefined ? { parts: options.parts } : {}),
      status: coreResult.ok || coreResult.outcome === 'cancelled' ? 'done' : 'failed',
      ...(coreResult.outcome === 'cancelled' ? { outcome: 'cancelled' as const } : {}),
      startedAt: new Date(turnStartedAt).toISOString(),
    });
  } catch { /* status persistence is best-effort */ }

  // Keep the last real provider snapshot with the conversation. The renderer
  // can restore the panel after a bridge restart without inventing a zeroed
  // cache reading; the next provider response still replaces it with fresh
  // usage when one is available.
  if (runtime.lastContextStats) {
    runtime.session.contextStats = runtime.lastContextStats;
    if (runtime.lastCacheStats) runtime.session.lastCacheStats = runtime.lastCacheStats;
    try { await runtime.sessions.save(runtime.session); } catch { /* telemetry persistence is best-effort */ }
  }

  // `autoCompact.ts` reports both a broken provider and a mid-flight user
  // cancel as `failed` — it cannot tell them apart, it only sees the throw. The
  // turn loop does know (`coreResult.outcome`). Fold it once here and use the
  // folded value for BOTH ledgers, so the usage row and the dispatch row can
  // never disagree about what happened. Folding is a no-op unless the turn was
  // cancelled AND a summary call actually went out.
  const ledgerCompact = foldCompactionOutcome(compactUsage, coreResult.outcome === 'cancelled');

  // A turn whose only spend was an auto-compaction summary has zero main-loop
  // tokens; the ledger still has to record it, so the guard covers both.
  if (turnHasSpend(usageTotals, ledgerCompact)) {
    const newToolCalls = runtime.session.toolCalls.slice(toolCallsBefore);
    const toolsUsed = [...new Set(newToolCalls.map((call) => call.tool))].slice(0, 12);
    await appendUsage(resolveUsageLogPath(runtime.config.usageLog), {
      ts: new Date().toISOString(),
      sessionId: runtime.session.id,
      provider: runtime.provider.name,
      model: runtime.provider.model,
      baseUrl: runtime.config.baseUrl,
      inputTokens: usageTotals.inputTokens,
      outputTokens: usageTotals.outputTokens,
      cacheReadTokens: usageTotals.cacheReadTokens,
      cacheCreationTokens: usageTotals.cacheCreationTokens,
      localCachePredictedRate: usageTotals.localCachePredictedRate,
      cacheEfficiency: (() => {
        const read = usageTotals.cacheReadTokens ?? 0;
        const denom = read + usageTotals.inputTokens;
        return denom > 0 ? read / denom : undefined;
      })(),
      reasoningEffort: runtime.reasoningEffort && runtime.reasoningEffort !== 'off'
        ? runtime.reasoningEffort
        : undefined,
      turnId,
      toolCalls: newToolCalls.length,
      ...(toolsUsed.length > 0 ? { toolsUsed } : {}),
      // Which tool surface this turn actually sent. The tool array sits inside
      // the cached prompt prefix, so this is the field that explains a bad hit
      // rate: a changing toolCount between turns means the cache died at byte 0.
      //
      // toolCount is the number the provider received (`lastTurnSentToolCount`),
      // not the registry size. `runtime.tools` is the whole registry — before
      // the scope filter, the injections and the 340 cap — so it reported the
      // same 363 for a 246-tool compact turn and a 340-tool full one.
      ...(runtime.resolvedToolScope ? { toolScope: runtime.resolvedToolScope } : {}),
      ...(runtime.lastTurnSentToolCount !== undefined ? { toolCount: runtime.lastTurnSentToolCount } : {}),
      ...(options.gitSafetyUnit?.request.kind === 'task'
        ? { boardId: options.gitSafetyUnit.request.boardId, taskId: options.gitSafetyUnit.request.taskId }
        : {}),
      ...(ledgerCompact.calls > 0 ? { autoCompact: { ...ledgerCompact } } : {}),
      durationMs: Date.now() - turnStartedAt,
    });
    // 省钱分级台账：这是唯一能拿到真实 token 数的地方。一次 turn 现在可能同时
    // 跑过贵/中/便宜三档（规划用贵、跟进用便宜），所以按档位各写一行——只写
    // "最后一个调用所在的档位"会把两半的花费都算错。
    //
    // 自动压缩的支出也在这里落地（src/usage/turnAccounting.ts）：它绕过了主循环，
    // 花的是真实 token，而跨窗口压缩的输入是整段历史，往往就是单次最大的一笔。
    // 有档位行时并入最后一行并打上 `autoCompact` 标签；整轮只有压缩时单独写一行
    // `tier: 'compact'`。两种形状下 Σ totalTokens 都等于台账里该 turn 的全部
    // provider 调用之和，同一次调用的 token 只出现在一行里。
    const now = new Date().toISOString();
    const rows = buildDispatchRows({
      task: runtime.session.goal ?? runtime.session.id,
      stage: runtime.subAgentDepth ? 'subagent' : 'main',
      ok: coreResult.ok,
      totals: usageTotals,
      tiers: tierUsage ?? new Map(),
      compact: ledgerCompact,
      compactIdentity,
      ...(runtime.dispatchTier && !(tierUsage && tierUsage.size > 0)
        ? { fallback: { tier: runtime.dispatchTier, provider: runtime.provider.name, model: runtime.provider.model } }
        : {}),
    });
    for (const row of rows) {
      recordDispatch({ ts: now, ...row }, undefined, runtime.config.workspaceRoot);
    }
  }

  // Say which tiers this turn actually used, once, at the end: the router
  // silently swapping models is exactly the sort of thing that should be
  // visible without opening a log file.
  if (dispatchPlan && tierUsage && tierUsage.size > 0 && !runtime.config.desktopBridge) {
    const used = [...tierUsage.entries()]
      .sort((a, b) => b[1].calls - a[1].calls)
      .map(([tier, bucket]) => `${tier}×${bucket.calls}`);
    runtime.ui.info(
      resolveSessionLocale({ text: options.displayText ?? prompt, previous: runtime.locale }) === 'zh'
        ? `本轮分档：${used.join('，')}（${dispatchPlan.source === 'derived' ? '自动推导' : '会话配置'}）`
        : `Tiers this turn: ${used.join(', ')} (${dispatchPlan.source})`,
    );
  }

  // Auto-record memory from successful turns. Failures to write are
  // swallowed so a memory problem never breaks turn delivery.
  if (runtime.memory && coreResult.ok && coreResult.finalAnswer) {
    trackBackgroundWrite(recordTurnMemory(runtime, coreResult.finalAnswer));
  }

  // Reflexion: terminal failures (exception or max-steps exhaustion) become a
  // structured lesson in .aicode/reflections.json so future similar tasks can
  // avoid repeating the same mistake. User cancels are NOT failures — no lesson.
  if (coreResult.hadTerminalFailure && coreResult.outcome === 'failed') {
    trackBackgroundWrite(recordTurnReflection(runtime, prompt, coreResult));
  }

  // Proactive cache self-awareness: after a successful turn, if the local cache
  // is clearly cold (low hit rate with a real sample), append a short note so
  // the agent surfaces cache health on its own instead of waiting to be asked.
  // Skip turns that were themselves about the cache — the reply already covers
  // it and a trailing note would be redundant.
  if (coreResult.ok && coreResult.finalAnswer && !answerIsAboutCache(coreResult.finalAnswer)) {
    const hintLocale = resolveSessionLocale({
      text: options.displayText ?? prompt,
      previous: runtime.locale,
    });
    const hint = buildLowCacheHint(hintLocale === 'zh' ? 'zh' : 'en');
    if (hint) {
      runtime.ui.assistant(hint);
      coreResult = { ...coreResult, finalAnswer: `${coreResult.finalAnswer}\n\n${hint}` };
    }
  }

  let gitSafety: GitUnitResult | undefined;
  if (ownsUnit && unit && runtime.gitSafety) {
    try {
      gitSafety = await runtime.gitSafety.finishUnit(unit, coreResult.outcome ?? (coreResult.ok ? 'done' : 'failed'));
    } catch (error) {
      runtime.ui.info(`Git safety finish failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  if (thrown) throw thrown;
  return { ...coreResult, gitSafety, steps: runtime.lastTurnSteps, producedActivity };
}

async function runAgentTurnCore(
  runtime: AgentRuntime,
  prompt: string,
  options: AgentTurnOptions = {},
  usageTotals?: { inputTokens: number; outputTokens: number; cacheReadTokens?: number; cacheCreationTokens?: number; localCachePredictedRate?: number },
  transcript = { partial: '' },
  tierUsage?: TierUsage,
  dispatchPlan?: DispatchPlan | null,
  compactUsage?: CompactUsageSink,
  compactIdentity?: { provider: string; model: string },
): Promise<AgentTurnResult> {
  const turnToolStart = runtime.session.toolCalls.length;
  runtime.applicationDiscoveryTurnStart = turnToolStart;
  const readObservations = new Map<string, string>();
  const observedFailureRoutes = new Set<string>();
  // codex turn.rs:1231-1260 — pre-turn auto-compact fires BEFORE the new user
  // input enters history, when the conversation nears the context window.
  //
  // The identity is snapshotted BEFORE the call: dispatch may swap the provider
  // inside this very turn, and the ledger's `compact` row has to name the model
  // that answered the summary, not the one that ran the last step.
  if (compactIdentity) {
    compactIdentity.provider = runtime.provider.name;
    compactIdentity.model = runtime.provider.model;
  }
  await maybeAutoCompact(runtime, compactUsage);
  const recentTools = recentToolResultsFromSession(runtime.session);
  const locale = resolveSessionLocale({
    text: options.displayText ?? prompt,
    previous: runtime.locale,
  });
  runtime.locale = locale;
  await runtime.sessions.appendMessage(runtime.session, {
    role: 'user',
    content: prompt,
    parts: options.parts,
    ...(options.displayText !== undefined ? { displayText: options.displayText } : {}),
  });
  const currentUserMessage = runtime.session.messages.at(-1)!;
  const baseContext = formatProjectContext(await readProjectContext(runtime.config.workspaceRoot));
  // Inject relevant project memories (.aicode/memory) so ordinary chat turns —
  // not just the task board — benefit from cross-session recall of conventions,
  // decisions, and pitfalls. Failures here must never break a turn.
  const memoryBlock = await loadMemoryBlock(runtime, prompt);
  const memoryIndexBlock = await loadMemoryIndexBlock(runtime);
  // Cross-session, cross-project edit history (global memory). A fresh session
  // starts knowing which files this workspace has been changing and where the
  // work stands elsewhere, instead of rediscovering it from the code.
  const globalMemoryBlock = await loadGlobalMemoryBlock(runtime);
  // Skills layer (.aicode/skills/<name>/SKILL.md): scan + trigger-match against
  // the task prompt; matched instructions are injected alongside memories at
  // step 0. Failures here must never break a turn.
  const skillBlock = await loadSkillBlock(runtime, prompt);
  // Reflexion: recall lessons from past terminal failures on similar tasks.
  const reflectionBlock = await loadReflectionBlock(runtime, prompt);
  // Keep projectContext stable for cache hit — memory goes into messages, not system.
  const projectContext = [baseContext, memoryIndexBlock].filter(Boolean).join('\n\n') || undefined;
  const extraction = extractCommand(prompt);
  const commandPlan = planCommand(extraction);
  // Mock multi-step demos stay model-driven one tool per turn, except pure cache_probe
  // which must never fall into a code-search rabbit hole from NL like "缓存命中".
  const pureDirectOnly = commandPlan.steps.length > 0 && commandPlan.steps.every((step) => step.tool === 'cache_probe');
  if (commandPlan.mode === 'execute' && (runtime.provider.name !== 'mock' || pureDirectOnly)) {
    try {
      const direct = await executeCommandPlan(runtime, commandPlan, locale);
      if (direct.status === 'completed') {
        if (runtime.session.providerContinuation) {
          runtime.session.providerContinuation = undefined;
          await runtime.sessions.save(runtime.session);
        }
        return direct.result;
      }
      runtime.ui.info(locale === 'zh' ? `直接命令链回退：${direct.reason}` : `Direct command chain fallback: ${direct.reason}`);
    } catch (error) {
      runtime.ui.info(
        locale === 'zh'
          ? `直接命令链失败，改走模型：${error instanceof Error ? error.message : String(error)}`
          : `Direct command chain failed open to provider: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }
  // Computer use: two wake paths, decided per turn.
  // 1) Explicit: the user armed this session via `/computer use` (persisted on
  //    the session record) — tools available under normal approval gating.
  // 2) Auto: full access (approval 'auto') + desktop "任意应用" — the agent may
  //    wake computer control on its own whenever a task needs the GUI.
  const taskNeedsComputer = promptNeedsComputerUse(prompt);
  runtime.applicationControlActive = taskNeedsComputer;
  runtime.computerUseActive = runtime.config.backgroundBrowserOnly === true
    ? promptNeedsForegroundComputerUse(prompt)
    : computerUseShouldWake({
      approval: runtime.config.approval,
      computerAnyApp: runtime.config.computerAnyApp === true,
      sessionArmed: runtime.session.computerUse === true,
      taskNeedsComputer,
    });
  const baseToolStrategy = formatCommandStrategy(commandPlan, extraction)
    || formatToolStrategy(planToolStrategy({
      prompt,
      recentTools,
      workspaceRoot: runtime.config.workspaceRoot,
    }));
  const backgroundBrowserActive = (runtime.config.backgroundBrowser === true || runtime.config.backgroundBrowserOnly === true) && Boolean(runtime.hostToolInvoke);
  const toolStrategy = [
    baseToolStrategy,
    formatPersistedApplicationDiscovery(runtime.session.applicationDiscovery),
    backgroundBrowserActive ? BACKGROUND_BROWSER_STRATEGY : '',
    backgroundBrowserActive ? BACKGROUND_APP_STRATEGY : '',
    backgroundBrowserActive ? BACKGROUND_NATIVE_STRATEGY : '',
    runtime.computerUseActive ? COMPUTER_USE_STRATEGY : '',
    runtime.config.backgroundBrowserOnly ? 'Background-only mode is active. Use hidden browser tools for web/HTML, background_app tools for supported local Electron projects, and background_native_* tools for supported native Windows accessibility controls. Native background actions must not activate windows, move the pointer or fall back to foreground input. Unsupported controls require an explicit explanation, not a foreground workaround. Shell commands must not bypass this restriction.' : '',
  ].filter(Boolean).join('\n');
  const requestedEffort = runtime.reasoningEffort ?? runtime.config.reasoningEffort ?? 'off';
  const capability = getReasoningCapability(runtime.provider.name, runtime.provider.model);
  const taskComplexity = analyzeTaskComplexity(prompt);
  const taskBoard = taskComplexity.complexity === 'large';
  const effectiveEffort = clampReasoningEffort(requestedEffort, capability, prompt, taskBoard);
  if (requestedEffort !== effectiveEffort) {
    runtime.ui.info(locale === 'zh'
      ? `当前模型不支持 ${requestedEffort} 推理，已调整为 ${effectiveEffort}`
      : `Model capability adjusted reasoning from ${requestedEffort} to ${effectiveEffort}`);
  }
  const resolvedToolScope = resolveToolScope({
    requested: runtime.toolScope ?? runtime.config.toolScope,
    reasoningEffort: effectiveEffort,
    prompt,
    shouldUseTaskBoard: taskBoard,
    // The floor is what keeps the tool array — and therefore the cached prompt
    // prefix — stable across turns. See resolveToolScope for why that matters.
    previousScope: runtime.sessionToolScopeFloor,
  });
  // Whether an EARLIER turn is what put this scope in force, decided before the
  // floor is overwritten. A widened scope must be explained as the session's
  // floor, never as this prompt's difficulty.
  const floored = runtime.sessionToolScopeFloor !== undefined
    && resolvedToolScope !== resolveToolScope({
      requested: runtime.toolScope ?? runtime.config.toolScope,
      reasoningEffort: effectiveEffort,
      prompt,
      shouldUseTaskBoard: taskBoard,
    });
  runtime.sessionToolScopeFloor = resolvedToolScope;
  if (runtime.session.toolScopeFloor !== resolvedToolScope) {
    runtime.session.toolScopeFloor = resolvedToolScope;
    await runtime.sessions.save(runtime.session);
  }
  const scopedTools = selectScopedTools(runtime.allTools ?? runtime.tools, resolvedToolScope);
  const activeTools = ToolRegistry.fromTools(scopedTools);
  runtime.tools = activeTools;
  runtime.resolvedToolScope = resolvedToolScope;

  // Report the scope this turn ran with, together with the signal that decided
  // it, to whichever UI installed the hook (the desktop bridge). Derived from
  // the ANSWER here rather than recomputed from the inputs there, so the cause
  // can never describe a scope the turn did not use. Sub-agents and task-board
  // turns reach this line too — the reason the hook lives here and not in the
  // bridge's post-turn path.
  const requestedScope = runtime.toolScope ?? runtime.config.toolScope;
  const scopeReason = requestedScope !== undefined && requestedScope !== 'auto'
    ? 'explicit' as const
    : classifyToolScopeReason({
      effective: resolvedToolScope,
      taskBoard,
      effort: effectiveEffort,
      complexity: taskComplexity.complexity,
      floored,
    });
  runtime.toolScopeResolvedHook?.(resolvedToolScope, prompt, scopeReason);

  // Tools registered below are injected AFTER scope selection, so they are not
  // in the scoped set. Record their names to keep them off the trim list.
  const injectedToolNames: string[] = [];
  if (backgroundBrowserActive && runtime.hostToolInvoke) {
    for (const tool of [...createBackgroundBrowserTools(runtime.hostToolInvoke), ...createBackgroundAppTools(runtime.hostToolInvoke), ...createBackgroundNativeTools(runtime.hostToolInvoke)]) {
      runtime.tools.register(tool, { replace: true });
      injectedToolNames.push(tool.name);
    }
  }
  if (runtime.config.backgroundBrowserOnly === true) {
    for (const tool of runtime.tools.list()) {
      if (tool.name.startsWith('computer_') || tool.name === 'excel_automate') runtime.tools.unregister(tool.name);
    }
  }

  // Inject the computer-control tools post-scope so they exist regardless of
  // tool scope, mirroring the spawn_subagent pattern below.
  if (runtime.computerUseActive) {
    const { createComputerTools } = await import('../tools/computer.js');
    for (const tool of createComputerTools()) {
      runtime.tools.register(tool, { replace: true });
      injectedToolNames.push(tool.name);
    }
  }
  // Discovery is injected after scope selection so the provider cap cannot
  // trade away the first step required for unfamiliar desktop software.
  if ((runtime.applicationControlActive || backgroundBrowserActive) && runtime.allTools?.get(APPLICATION_DISCOVERY_TOOL_NAME)) {
    runtime.tools.register(discoverApplicationTool, { replace: true });
    injectedToolNames.push(APPLICATION_DISCOVERY_TOOL_NAME);
  }

  // Inject spawn_subagent tool so the main agent can delegate sub-tasks.
  // Done here (post-scope-selection) so it is always available regardless of scope,
  // and after the runtime is fully assembled to avoid circular dependency issues.
  {
    const { createSpawnSubagentTool } = await import('../subagent/tool.js');
    const tool = createSpawnSubagentTool(runtime);
    runtime.tools.register(tool, { replace: true });
    injectedToolNames.push(tool.name);
  }
  // review_loop (executor→reviewer→revise supervisor loop) for the root agent only;
  // sub-agents must not nest review loops.
  if ((runtime.subAgentDepth ?? 0) === 0) {
    const { createReviewLoopTool } = await import('../subagent/reviewLoopTool.js');
    const tool = createReviewLoopTool(runtime);
    runtime.tools.register(tool, { replace: true });
    injectedToolNames.push(tool.name);
  }
  // propose_plan lets the model write the plan document for a large task instead
  // of the hardcoded template in tasks/planner.ts. Injected post-scope for the
  // same reason as spawn_subagent: the planning turn must be able to call it at
  // any tool scope. Root agent only — a sub-agent works inside an existing plan.
  if ((runtime.subAgentDepth ?? 0) === 0) {
    const { createProposePlanTool } = await import('../tasks/proposeTool.js');
    const tool = createProposePlanTool(runtime);
    runtime.tools.register(tool, { replace: true });
    injectedToolNames.push(tool.name);
  }
  // Supervisor + PR tools. Root agent only: a sub-agent reports INTO the
  // supervisor rather than querying it, and must not open PRs of its own.
  if ((runtime.subAgentDepth ?? 0) === 0) {
    const { createOpenPullRequestTool, createSupervisorStatusTool } = await import('../tools/supervisorTools.js');
    for (const tool of [createSupervisorStatusTool(runtime), createOpenPullRequestTool(runtime)]) {
      runtime.tools.register(tool, { replace: true });
      injectedToolNames.push(tool.name);
    }
  }

  // Cap LAST, after every injection above. Capping before the injections let the
  // post-scope tools push the serialized array back over the provider ceiling —
  // the exact 400 this cap exists to prevent. Those injected tools are the ones
  // the agent cannot work without, so they are protected from trimming.
  if (runtime.toolFilter) {
    for (const tool of runtime.tools.list()) {
      if (!runtime.toolFilter(tool)) runtime.tools.unregister(tool.name);
    }
  }
  const limited = limitProviderTools(runtime.tools.list(), {
    protectedNames: new Set(injectedToolNames),
  });
  runtime.droppedToolNames = new Set(limited.dropped);
  if (limited.dropped.length > 0) {
    // Keep the cap decision internal. The model receives the exact tool list,
    // and the trajectory/diagnostics retain droppedToolNames; repeating this
    // implementation detail in the conversation makes every turn noisier
    // without helping the user complete the task.
    runtime.tools = ToolRegistry.fromTools(limited.tools);
  }

  // Prompt profile and runtime detectors are refreshed from the real tool
  // registry after scope/injection/cap decisions. The controller itself lives
  // on the runtime so file fingerprints survive across turns in this session.
  const promptProfile = createAgentPromptProfile(runtime.tools.specs(), {
    workspaceRoot: runtime.config.workspaceRoot,
    desktopBridge: runtime.config.desktopBridge,
    delegation: runtime.config.delegation,
    beginner: runtime.config.profile === 'beginner',
  });
  const promptRuntime = runtime.promptRuntime ?? new PromptRuntimeController({
    workspaceRoot: runtime.config.workspaceRoot,
    profile: promptProfile,
  });
  promptRuntime.updateProfile(promptProfile);
  runtime.promptRuntime = promptRuntime;
  runtime.promptPrefixAuditor ??= new PromptPrefixAuditor();
  const pendingPromptReminders: string[] = [];
  const queuePromptReminders = (reminders: PromptReminder[]) => {
    for (const reminder of reminders) pendingPromptReminders.push(promptRuntime.render(reminder));
  };
  queuePromptReminders(promptRuntime.beginTurn(prompt));

  const planningBlock = runtime.planGoal ? PLANNING_TURN_INSTRUCTION : undefined;
  /**
   * Ordinary code-change turns get the light survey gate: read something before
   * editing, and say what the change is before making it. A planning turn has a
   * stricter contract of its own, so the gate stands down there.
   */
  const surveyTurn = shouldSurveyFirst(taskComplexity, Boolean(planningBlock));
  /** Set once a reconnaissance tool has actually run this turn. */
  let surveyed = false;
  /**
   * Model round-trips allowed this turn. `undefined` means unlimited, which is
   * the default. Planning turns use the same explicit budget as every other
   * turn; they are stopped by a real final answer, token budget, tool-failure
   * budget, or the no-progress guard rather than a hidden step count.
   */
  const stepBudget = runtime.config.maxSteps;
  /**
   * The real safety bound, when the user sets one. It caps spend rather than
   * iteration count, so a long task that is making progress is never stopped by
   * arithmetic. Usage is summed across the turn's model calls.
   */
  const tokenBudget = runtime.config.maxTokens;
  let spentTokens = 0;
  /** Which tiers answered a call this turn — for the closing one-liner. */
  const tiersUsed = new Set<DispatchTier>();
  /** Set once a tool call succeeds; the follow-through step then runs cheap. */
  let turnRanTool = false;
  /** Whether the immediately preceding step ended in a tool failure. */
  let lastStepFailed = false;
  // On the final budgeted step of a planning turn the read tools are withdrawn,
  // leaving propose_plan as the only tool that can advance the turn. Nudging in
  // prose was not enough: a model mid-survey reads the nudge as one more thing
  // to investigate and keeps calling read_file until the budget is gone.
  /** Stop replaying one failed route; distinct routes have no hidden quota. */
  const MAX_SAME_ROUTE_FAILURES = 3;
  /**
   * A blocked command gets one retry, not three: the policy refusing something
   * usually means the model picked the wrong tool (shell `type` where read_file
   * belongs), and one correction is enough to see that. A model that keeps
   * reaching for blocked variants after being told not to is no longer fixing
   * anything — it is probing the policy.
   */
  const MAX_BLOCKED_RETRIES = 1;
  let consecutiveToolFailures = 0;
  let consecutiveBlockedFailures = 0;
  /**
   * Refusals the survey gate may return before it steps aside.
   *
   * A gate with no exit deadlocks the turn: the model repeats the same edit, the
   * gate refuses it again, and with no step budget (the default) that is an
   * infinite loop. Two refusals is enough for a model that never read anything to
   * change course; past that, the instruction has been delivered and refusing
   * again only burns the turn. The refusal stays in the transcript either way.
   */
  const MAX_SURVEY_REFUSALS = 2;
  let surveyRefusals = 0;
  /** Diagnostic count only: a new candidate must not consume a global quota. */
  let totalToolFailures = 0;
  /**
   * Steps containing only repeated observations with unchanged results.
   *
   * Reads still execute so filesystem, page and job changes can be observed.
   * Without a new observation or a state-changing action, three repeated steps
   * end the turn while retaining the actual read results.
   */
  const MAX_STUCK_STEPS = 3;
  let stuckSteps = 0;
  /** Set on a recoverable failure; injected into the next step's newest message. */
  let pendingRecoveryHint: string | undefined;
  /** One context-overflow recovery pass per turn; avoids retry loops. */
  let reactiveCompactionUsed = false;
  /** Failed call fingerprints seen in this turn. Repeating a broken call is
   * not persistence; it only burns the tool budget. Transient HTTP/network
   * failures get one replay, all other failures must change route. */
  const failedToolCalls = new Map<string, { attempts: number; transient: boolean; output: string; outcome?: GitUnitOutcome; approvalDeclined?: boolean }>();
  /** The most recent failed route, waiting for the model to choose a next tool. */
  let pendingRecoveryRoute: { fingerprint: string; tool: string; attempts: number; reason: string; transient: boolean } | undefined;
  /** The route currently being tested after a recovery decision. */
  let activeRecoveryRoute: { previousTool: string; nextTool: string; attempt: number; action: ToolRecoveryEvent['action'] } | undefined;

  let finalAnswer: string | undefined;
  let warnedAboutCompaction = false;
  let lastToolName: string | undefined;
  const forceInitialWrite = isExplicitCreateReadback(prompt) && runtime.tools.get('write_file') !== undefined;
  let initialWriteCompleted = false;
  let stoppedBy: 'steps' | 'tokens' | undefined;
  /** Model round-trips actually made, reported to the caller on every exit. */
  let stepsTaken = 0;
  // A new turn gets a fresh denial streak: the limit exists to stop a bad plan
  // from stalling, not to mute the reviewer for the rest of the session.
  runtime.autoReviewGate = new AutoReviewGate();
  for (let step = 0; stepBudget === undefined || step < stepBudget; step += 1) {
    throwIfCancelled(runtime);
    if (tokenBudget !== undefined && spentTokens >= tokenBudget) {
      stoppedBy = 'tokens';
      break;
    }
    // Mid-turn compaction (codex turn.rs:600-640, CompactionPhase::MidTurn).
    //
    // A pre-turn-only trigger never fires for a long single turn: twenty tool
    // calls in one turn never return to the pre-turn check, so that turn grows
    // past the window and the char budget starts discarding the middle of its
    // own history. Upstream fires this between steps when the model asks for a
    // follow-up and the limit is reached; step 0 is skipped because the pre-turn
    // pass just ran.
    if (step > 0) {
      if (compactIdentity) {
        compactIdentity.provider = runtime.provider.name;
        compactIdentity.model = runtime.provider.model;
      }
      await maybeMidTurnCompact(runtime, compactUsage);
    }
    const stepTools = runtime.tools;
    // Provider gateways do not all honor tool_choice consistently. For a
    // clearly new-file write-readback chain, expose only write_file on the
    // first request as a hard runtime dependency fence; after the write
    // succeeds the full tool surface returns for readback and verification.
    const requestTools = forceInitialWrite && !initialWriteCompleted && stepTools.get('write_file')
      ? ToolRegistry.fromTools([stepTools.get('write_file')!])
      : stepTools;
    // ── Dispatch: which model answers THIS call ──────────────────────────────
    // Every round-trip is routed, not just the first: a plan/answer step buys
    // the expensive model, the mechanical follow-through (read the tool output,
    // write the patch, report back) runs cheap. Swapped before the request is
    // packed so the context budget and the prompt-cache basis are computed for
    // the model that will actually answer.
    if (dispatchPlan) {
      const wanted = pickStepTier({
        planning: Boolean(planningBlock),
        complexity: taskComplexity.complexity,
        step,
        stepBudget,
        ranTool: turnRanTool,
        lastStepFailed,
        consecutiveFailures: consecutiveToolFailures,
      });
      const tier = dispatchPlan.nearest(wanted);
      const provider = tier ? dispatchPlan.providerFor(tier) : undefined;
      if (tier && provider) {
        if (runtime.dispatchTier !== tier) {
          runtime.dispatchTier = tier;
          runtime.ui.info(locale === 'zh'
            ? `分档：本步（${describeStepKind({ step, planning: Boolean(planningBlock), ranTool: turnRanTool, lastStepFailed })}）走${tier}档 → ${dispatchPlan.labelFor(tier)}`
            : `Dispatch: this step (${describeStepKind({ step, planning: Boolean(planningBlock), ranTool: turnRanTool, lastStepFailed })}) runs on the ${tier} tier → ${dispatchPlan.labelFor(tier)}`);
        }
        runtime.provider = provider;
        tiersUsed.add(tier);
      }
    }
    lastStepFailed = false;
    let response;
    try {
      runtime.ui.modelStart();
      // The budget is derived from THIS model's context window, not a fixed
      // number: see contextBudget.resolveContextBudgetConfig.
      const packed = compactMessagesForModel(runtime.session.messages, {
        model: runtime.provider.model,
      });
      const currentUserIndex = step === 0 ? runtime.session.messages.findIndex(message => message.role === 'user'
        && message.createdAt === currentUserMessage.createdAt && message.content === currentUserMessage.content) : -1;
      const continuationInput = step === 0 ? compactMessagesForModel(currentUserIndex >= 0
        ? runtime.session.messages.slice(currentUserIndex) : [currentUserMessage], { model: runtime.provider.model }).messages : [];
      if (step === 0 && !continuationInput.some(message => message.role === 'user' && message.createdAt === currentUserMessage.createdAt)) {
        continuationInput.unshift(...compactMessagesForModel([currentUserMessage], { model: runtime.provider.model }).messages);
      }
      // These blocks are injected on EVERY step, not just step 0.
      //
      // They used to be step-0-only "to avoid re-injecting on loops", which
      // broke the prompt cache within a single turn: step 0's array began with
      // <relevant-project-memories>, step 1's began with the first history
      // message, so the two shared NO prefix bytes and every step after the
      // first re-paid for the whole conversation. Measured on the ledger, turns
      // that call tools sit at ~66% and turns that answer directly — a single
      // step, where there is no later step to re-read the prefix — sit at ~1.5%,
      // which is the signature of exactly this.
      //
      // Re-injecting is free within a turn, but the blocks are query- and
      // workspace-dependent, so they belong after the conversation history.
      // Keeping them out of the leading history preserves the reusable prompt
      // prefix across turns.
      // Each block goes into BOTH lists. On a native Responses continuation the
      // provider sends `toolOutputs + continuationInput` and never reads
      // packed.messages (openai-responses.ts), so injecting only into the
      // latter meant a new turn that inherited a continuation dropped every
      // skill/memory/reflection block on the floor. Only step 0 needs the
      // continuation copy: later steps continue from the same response chain,
      // where step 0's copy is already in context.
      const injectedBlocks: import('../providers/types.js').AgentMessage[] = [];
      if (globalMemoryBlock) {
        injectedBlocks.push({
          role: 'user',
          content: `<global-memory>\n${globalMemoryBlock}\n</global-memory>`,
          createdAt: new Date().toISOString(),
        });
      }
      if (memoryBlock) {
        injectedBlocks.push({
          role: 'user',
          content: `<relevant-project-memories>\n${memoryBlock}\n</relevant-project-memories>`,
          createdAt: new Date().toISOString(),
        });
      }
      if (skillBlock) {
        injectedBlocks.push({ role: 'user', content: skillBlock, createdAt: new Date().toISOString() });
      }
      if (reflectionBlock) {
        injectedBlocks.push({ role: 'user', content: reflectionBlock, createdAt: new Date().toISOString() });
      }
      if (injectedBlocks.length > 0) {
        const packedUserIndex = [...packed.messages].reverse().findIndex((message) => message.role === 'user' && message.createdAt === currentUserMessage.createdAt);
        const packedInsertIndex = packedUserIndex < 0 ? packed.messages.length : packed.messages.length - 1 - packedUserIndex;
        packed.messages.splice(packedInsertIndex, 0, ...injectedBlocks);
        const continuationUserIndex = [...continuationInput].reverse().findIndex((message) => message.role === 'user' && message.createdAt === currentUserMessage.createdAt);
        if (continuationUserIndex < 0) continuationInput.push(...injectedBlocks);
        else continuationInput.splice(continuationInput.length - 1 - continuationUserIndex, 0, ...injectedBlocks);
      }
      // Runtime reminders are appended after the stable context blocks. They
      // are deliberately separate user messages so a cacheable prefix remains
      // stable and a reminder is consumed exactly once by the next model call.
      if (pendingPromptReminders.length > 0) {
        const reminderMessages = pendingPromptReminders.splice(0).map((content) => ({
          role: 'user' as const,
          content,
          createdAt: new Date().toISOString(),
        }));
        packed.messages.push(...reminderMessages);
        continuationInput.push(...reminderMessages);
      }
      // Planning turn: the instruction rides on the newest user message, i.e.
      // AFTER the sliding cache breakpoint. Putting it in the system prompt
      // instead would change the cached prefix for every later turn.
      if (step === 0 && planningBlock && packed.messages.length > 0) {
        const inputIndex = [...packed.messages].reverse().findIndex((message) => message.role === 'user' && message.createdAt === currentUserMessage.createdAt);
        const targetIndex = inputIndex < 0 ? -1 : packed.messages.length - 1 - inputIndex;
        const target = targetIndex >= 0 ? packed.messages[targetIndex] : undefined;
        if (target?.role === 'user') {
          packed.messages[targetIndex] = { ...target, content: `${target.content}\n\n${planningBlock}` };
        }
      }
      if (step === 0 && planningBlock) {
        const inputIndex = continuationInput.findIndex(message => message.role === 'user' && message.createdAt === currentUserMessage.createdAt);
        const userInput = continuationInput[inputIndex];
        if (userInput) continuationInput[inputIndex] = { ...userInput, content: `${userInput.content}\n\n${planningBlock}` };
      }
      // Survey guidance lives in the stable system prompt, not here: a per-turn
      // instruction appended to the user message would be read as part of the
      // user's request (providers that plan from the newest message see new
      // wording every turn) and the refusal below is what actually enforces it.
      // Recovery turn: the previous step's tool failed, so the model gets the
      // reason and an explicit "try another route" instruction. Appended to the
      // message list (not folded into the cached prefix) and cleared once used.
      if (pendingRecoveryHint) {
        packed.messages.push({
          role: 'user',
          content: pendingRecoveryHint,
          createdAt: new Date().toISOString(),
        });
        pendingRecoveryHint = undefined;
      }
      if (packed.truncated && !warnedAboutCompaction) {
        const detail = [
          `mode=${packed.mode}`,
          `kept≈${packed.compactChars}`,
          packed.droppedMessages ? `dropped=${packed.droppedMessages}` : undefined,
          packed.imagesStripped ? `imagesStripped=${packed.imagesStripped}` : undefined,
          packed.softTriggered ? 'soft' : undefined,
        ].filter(Boolean).join(' ');
        runtime.ui.info(`Context compacted for model: ${detail}`);
        warnedAboutCompaction = true;
      }
      // The identity must match the real request's, or the predicted cache
      // range is computed from a different system prompt than the one sent —
      // the delegation block alone is ~600 chars and would skew the estimate.
      const promptCacheBasis = buildPromptCacheBasis(packed.messages, requestTools.specs(), projectContext, toolStrategy, {
        workspaceRoot: runtime.config.workspaceRoot,
        desktopBridge: runtime.config.desktopBridge,
        delegation: runtime.config.delegation,
        beginner: runtime.config.profile === 'beginner',
      });
      const stablePrompt = buildToolSystemPromptParts(requestTools.specs(), projectContext, undefined, {
        workspaceRoot: runtime.config.workspaceRoot,
        desktopBridge: runtime.config.desktopBridge,
        delegation: runtime.config.delegation,
        beginner: runtime.config.profile === 'beginner',
      }).stable;
      const prefixDrift = runtime.promptPrefixAuditor?.record(
        stablePrompt,
        Math.max(1, Math.ceil(stablePrompt.length / 4)),
        true,
      );
      if (prefixDrift && !runtime.promptPrefixDriftWarned) {
        runtime.promptPrefixDriftWarned = true;
        runtime.ui.info(locale === 'zh' ? `提示词缓存前缀审计：${prefixDrift}` : prefixDrift);
      }
      const predictedPromptCacheRate = predictPromptCacheReuse(runtime.lastPromptCacheBasis, promptCacheBasis);
      // Counted before the call: a model round-trip that throws still happened,
      // and a budget that ignores failed attempts would be a budget that leaks.
      // Published on the runtime as we go so every return path reports it.
      stepsTaken += 1;
      runtime.lastTurnSteps = stepsTaken;
      const callStartedAt = Date.now();
      // codex-rs two-tier retry collapsed onto the single complete() entry:
      // transport-class failures (5xx/network/timeout) back off exponentially
      // and re-issue the whole request; 429/4xx and user cancels propagate.
      // Once text or thinking has reached the UI, replaying the whole request
      // could duplicate the partial answer, so that request becomes terminal.
      // Recorded HERE, at the last point before the request is built, from the
      // same registry whose `specs()` is sent below: `ToolRegistry.list()` is
      // the array the provider hashes into its cached prefix (alphabetical,
      // localeCompare order), so this is evidence of what was SENT, unlike
      // `toolNames` (what the model then called). Taking it after the
      // `stepTools` selection also captures the planning turn's last step,
      // where the registry narrows to `[propose_plan]` — a real mid-turn change
      // of tool surface that the ledger would otherwise have to guess at.
      const sentToolNames = requestTools.list().map((tool) => tool.name);
      // Same registry, same scope filter, same cap — this is the number the
      // provider received. The ledger used to record `runtime.tools.list()
      // .length` (the unfiltered registry), which is why a 246-tool turn and a
      // 363-tool turn looked identical there.
      runtime.lastTurnSentToolCount = sentToolNames.length;
      let streamedOutput = false;
      response = await withRequestControl({
          signal: runtime.requestSignal,
          timeoutMs: runtime.config.requestTimeoutMs,
          messages: packed.messages,
          tools: requestTools.specs(),
          toolChoice: forceInitialWrite && !initialWriteCompleted ? { name: 'write_file' } : 'auto',
          workspaceRoot: runtime.config.workspaceRoot,
          projectContext,
          toolStrategy,
          onTextDelta: (delta) => { streamedOutput = true; transcript.partial += delta; runtime.ui.assistantDelta(delta); },
          onThinkingDelta: (delta) => { streamedOutput = true; runtime.ui.thinkingDelta(delta); },
          reasoningEffort: effectiveEffort,
          desktopBridge: runtime.config.desktopBridge,
          delegation: runtime.config.delegation,
          beginner: runtime.config.profile === 'beginner',
          customProvider: runtime.config.customProvider,
          continuation: runtime.session.providerContinuation,
          continuationInput: continuationInput.length ? continuationInput : undefined,
        }, request => withModelRetry(
        () => runtime.provider.complete(request),
        {
          signal: request.signal,
          canRetry: () => !streamedOutput,
          onRetry: (attempt, maxRetries, delayMs, error) => {
            const detail = error instanceof Error ? error.message : String(error);
            runtime.ui.info(locale === 'zh'
              ? `正在重连… ${attempt}/${maxRetries}（${delayMs}ms）— ${detail}`
              : `Reconnecting… ${attempt}/${maxRetries} (${delayMs}ms) — ${detail}`);
          },
        },
      ));
      throwIfCancelled(runtime);
      transcript.partial = '';
      // Record this round-trip for the trajectory viewer: what was sent, what
      // came back, and how long it took. Best-effort — a trace failure must
      // never break the turn.
      const responseText = response.actions
        .filter((action) => action.type === 'message')
        .map((action) => (action.type === 'message' ? action.content : ''))
        .join('\n');
      const promptChars = packed.messages.reduce(
        (sum, message) => sum + (typeof message.content === 'string' ? message.content.length : 0),
        0,
      );
      recordTrajectory(runtime, {
        requestId: `${runtime.session.id}-${stepsTaken}`,
        startedAt: new Date(callStartedAt).toISOString(),
        completedAt: new Date().toISOString(),
        durationMs: Date.now() - callStartedAt,
        // A tier provider may have moved from its primary to a fallback by the
        // time complete() returns. The runtime provider identity is updated by
        // that router; config still describes the primary selection.
        model: runtime.provider.model,
        provider: runtime.provider.name,
        step: stepsTaken,
        // A round-trip that reached the model has succeeded at this point —
        // retryable transport failures threw before here.
        ok: true,
        turnId: `${runtime.session.id}#${stepsTaken}`,
        requestMessageCount: packed.messages.length,
        requestTail: packed.messages.slice(-TRAJECTORY_TAIL).map((message) => ({
          role: String(message.role),
          content: typeof message.content === 'string' ? message.content : '',
        })),
        responseText,
        toolNames: response.actions.filter((action) => action.type === 'tool').map((action) => action.tool ?? ''),
        // The tool ARRAY the request carried (order included), captured above
        // from the same registry `specs()` was sent from. This is what the
        // ledger's `sent-tools` layer reads; `toolNames` above stays the
        // activity record and is never confused with it.
        toolSetNames: sentToolNames,
        promptChars,
        usage: response.usage
          ? {
              inputTokens: response.usage.inputTokens,
              outputTokens: response.usage.outputTokens,
              ...(typeof response.usage.cacheReadTokens === 'number' ? { cacheReadTokens: response.usage.cacheReadTokens } : {}),
            }
          : undefined,
        streamMetrics: response.streamMetrics,
      });
      // Accumulate the real token usage this step reported (if any).
      if (response.usage) {
        response.usage.localCachePredictedRate = predictedPromptCacheRate;
        // Counted for the turn's token budget. Input tokens dominate on a long
        // run (the whole history is resent each step), which is exactly the
        // spend a step cap was a crude proxy for. `inputTokens` is net of the
        // cached part, so add the cache read back: a cached token is still a
        // token the model had to read.
        spentTokens += response.usage.inputTokens + (response.usage.cacheReadTokens ?? 0) + response.usage.outputTokens;
      }
      if (usageTotals && response.usage) {
        usageTotals.inputTokens += response.usage.inputTokens;
        usageTotals.outputTokens += response.usage.outputTokens;
        if (typeof response.usage.cacheReadTokens === 'number') {
          usageTotals.cacheReadTokens = (usageTotals.cacheReadTokens ?? 0) + response.usage.cacheReadTokens;
        }
        if (typeof response.usage.cacheCreationTokens === 'number') {
          usageTotals.cacheCreationTokens = (usageTotals.cacheCreationTokens ?? 0) + response.usage.cacheCreationTokens;
        }
        if (typeof predictedPromptCacheRate === 'number') {
          usageTotals.localCachePredictedRate = predictedPromptCacheRate;
        }
        const tier = runtime.dispatchTier;
        if (tierUsage && tier) {
          const bucket = tierUsage.get(tier) ?? { inputTokens: 0, outputTokens: 0, calls: 0, provider: runtime.provider.name, model: runtime.provider.model };
          bucket.inputTokens += response.usage.inputTokens;
          bucket.outputTokens += response.usage.outputTokens;
          bucket.calls += 1;
          // The tier's chain may have failed over inside `tierProvider`; the
          // runtime identity follows whoever actually answered, so the last
          // write is the model that served this tier this time.
          bucket.provider = runtime.provider.name;
          bucket.model = runtime.provider.model;
          tierUsage.set(tier, bucket);
        }
      }
      runtime.lastPromptCacheBasis = promptCacheBasis;
      // Emit a real per-turn context/cache snapshot so the desktop can show the
      // context-capacity breakdown and cache-hit-rate from genuine numbers.
      if (response.usage) {
        const contextStats = buildContextStats(runtime, packed, response.usage, projectContext, toolStrategy);
        runtime.lastContextStats = contextStats;
        if (contextStats.providerCacheReported === true && Number(contextStats.cacheReadTokens) > 0) {
          runtime.lastCacheStats = contextStats;
        }
        runtime.ui.contextStats(contextStats);
      }
      runtime.ui.modelEnd();
    } catch (error) {
      runtime.ui.modelEnd();
      throwIfCancelled(runtime);
      if (!reactiveCompactionUsed && isContextOverflowError(error)) {
        const micro = microcompactMessages(runtime.session.messages, { keepRecentToolResults: 0, minBytes: 2_000 });
        if (micro.cleared.length > 0) {
          reactiveCompactionUsed = true;
          runtime.session.messages = [
            {
              role: 'user',
              content: `${SUMMARY_PREFIX}\nReactive microcompact cleared old tool results after a context overflow. Re-run a cleared tool if its detail is needed.`,
              createdAt: new Date().toISOString(),
            },
            ...micro.messages,
          ];
          await runtime.sessions.save(runtime.session);
          runtime.ui.info(locale === 'zh'
            ? `请求超过上下文限制，已清理 ${micro.cleared.length} 个旧工具结果并重试。`
            : `The request exceeded the context limit; cleared ${micro.cleared.length} old tool result(s) and retrying.`);
          continue;
        }
      }
      const fallbackActions = planLocalFallback(prompt, runtime.session);
      if (fallbackActions.length > 0) {
        runtime.session.providerContinuation = undefined;
        runtime.ui.assistant(
          locale === 'zh'
            ? `模型请求失败：${errorMessage(error)}。改用本地兜底。`
            : `Model request failed: ${errorMessage(error)}. Falling back to local tool planning.`,
        );
        for (const action of fallbackActions) {
          throwIfCancelled(runtime);
          const execution = await executeToolAction(runtime, action, locale);
          await appendToolActionResult(runtime, execution);
          throwIfCancelled(runtime);
          if (!execution.ok) {
            // Never invent a generic reason: `output` is what the tool actually
            // said, and dropping it leaves the user with a bare "tool failed".
            const reason = execution.reason ?? execution.output ?? `工具 ${action.tool} 执行失败（未返回说明）`;
            return {
              ok: false,
              session: runtime.session,
              reason,
              finalAnswer: reason,
              hadTerminalFailure: true,
              outcome: execution.outcome ?? 'failed',
            };
          }
          lastToolName = action.tool;
        }
        const message = locale === 'zh'
          ? '本地兜底步骤已执行，结果已保留。'
          : 'Local fallback steps ran and their results were retained.';
        runtime.ui.assistant(message);
        await runtime.sessions.appendFinalAnswer(runtime.session, message);
        return { ok: false, session: runtime.session, reason: errorMessage(error), finalAnswer: message, hadTerminalFailure: true, suppressUserError: true, outcome: 'failed' };
      }

      // Retain successful tool results when the model follow-up fails, without confirming the task.
      const recovered = recoverFromSuccessfulTools(runtime, lastToolName, locale, turnToolStart);
      if (recovered) {
        // Read-only observations need the actual follow-up failure in the
        // preserved answer so the user can distinguish "evidence captured" from
        // "task completed". Artifact-producing writes keep the compact result
        // card only; suppressUserError prevents the desktop from adding a
        // duplicate red error banner for those recoverable partial results.
        const recoveredTool = lastToolName ? runtime.tools.get(lastToolName) : undefined;
        const visible = recoveredTool?.risk === 'read'
          ? appendRecoveredProviderFailure(recovered, errorMessage(error), locale)
          : recovered;
        runtime.ui.assistant(visible);
        await runtime.sessions.appendFinalAnswer(runtime.session, visible);
        return { ok: false, session: runtime.session, reason: errorMessage(error), finalAnswer: visible, hadTerminalFailure: true, suppressUserError: true, outcome: 'failed' };
      }

      const message = locale === 'zh'
        ? `模型请求失败：${friendlyModelError(errorMessage(error))}。工具若已执行，结果仍保留在会话里；可重试或换 /cache、磁盘等本地命令。`
        : `Model request failed: ${friendlyModelError(errorMessage(error))}. If tools already ran, results remain in session; retry or use local commands.`;
      runtime.ui.assistant(message);
      await runtime.sessions.appendFinalAnswer(runtime.session, message);
      return {
        ok: false,
        session: runtime.session,
        reason: message,
        finalAnswer: message,
        hadTerminalFailure: true,
        outcome: 'failed',
      };
    }

    let sawTool = false;
    const responseToolOutputs: Array<{ callId: string; output: string }> = [];
    const maxActionsPerResponse = resolveMaxActionsPerResponse();
    const responseActions: AgentAction[] = [];
    const cappedActions: Array<Extract<AgentAction, { type: 'tool' }>> = [];
    let responseToolActionCount = 0;
    let actionCapTruncated = false;
    /** Whether this step produced a new observation, an action or a refusal. */
    let stepProgressed = false;
    for (const action of response.actions) {
      if (action.type !== 'tool') {
        // Once the tool cap is crossed, ignore trailing prose so the model has
        // to receive the synthetic tool failures and continue from a clean
        // follow-up request instead of declaring success over omitted work.
        if (!actionCapTruncated) responseActions.push(action);
        continue;
      }
      // Providers may reuse action objects between responses. Preparation is
      // valid only within this response, where retry checks and dispatch share it.
      preparedToolActions.delete(action);
      if (responseToolActionCount >= maxActionsPerResponse) {
        actionCapTruncated = true;
        cappedActions.push(action);
        continue;
      }
      responseToolActionCount += 1;
      responseActions.push(action);
    }
    if (cappedActions.length > 0) {
      const capMessage = locale === 'zh'
        ? `本次模型响应包含 ${responseToolActionCount + cappedActions.length} 个工具动作，已执行前 ${responseToolActionCount} 个；其余 ${cappedActions.length} 个已暂缓，请根据这些失败记录继续规划。`
        : `This model response contained ${responseToolActionCount + cappedActions.length} tool actions. The first ${responseToolActionCount} were accepted; ${cappedActions.length} were deferred so the next step can continue deliberately.`;
      runtime.ui.info(capMessage);
      for (const action of cappedActions) {
        const refusal = locale === 'zh'
          ? `工具 ${action.tool} 未在本次响应中执行：单次响应最多处理 ${maxActionsPerResponse} 个工具动作。请在下一步继续调用，不要假设它已经完成。`
          : `Tool ${action.tool} was deferred: this response is limited to ${maxActionsPerResponse} tool actions. Continue it in the next step; do not assume it ran.`;
        runtime.ui.toolStart(action.tool, action.input, action.callId);
        runtime.ui.toolResult(action.tool, { ok: false, output: refusal }, action.callId);
        await runtime.sessions.appendToolCall(runtime.session, {
          tool: action.tool,
          input: action.input,
          ok: false,
          output: refusal,
          providerCallId: action.callId,
        });
        if (action.callId) responseToolOutputs.push({ callId: action.callId, output: refusal });
      }
      sawTool = true;
    }
    const saveToolContinuation = async () => {
      if (!response.continuation || !responseToolOutputs.length || runtime.provider.name !== 'openai-responses') return;
      const answered = new Set(responseToolOutputs.map(output => output.callId));
      const pendingIds = [
        ...(response.continuation.pendingCalls ?? []).map(call => call.callId),
        ...response.actions.flatMap(action => action.type === 'tool' && action.callId ? [action.callId] : []),
      ];
      // A terminal failure can leave later serial actions undispatched. Such
      // a response cannot be resumed with a partial function_call_output set.
      runtime.session.providerContinuation = pendingIds.every(callId => answered.has(callId))
        ? { responseId: response.continuation.responseId, toolOutputs: responseToolOutputs }
        : undefined;
      await runtime.sessions.save(runtime.session);
    };
    for (let actionIndex = 0; actionIndex < responseActions.length; actionIndex += 1) {
      throwIfCancelled(runtime);
      const action = responseActions[actionIndex]!;
      if (action.type === 'message') {
        if (!action.content.trim()) continue;
        const card = maybeUpgradeMetaMessage(runtime, action.content, lastToolName, locale);
        const content = card ?? action.content;
        runtime.ui.assistant(content);
        await runtime.sessions.appendFinalAnswer(runtime.session, content);
        finalAnswer = content;
        continue;
      }

      // Model sometimes re-issues create_docx after it already succeeded — do not re-run.
      const duplicate = duplicateSuccessfulCreate(runtime, action.tool, action.input, turnToolStart);
      if (duplicate) {
        runtime.ui.info(
          locale === 'zh'
            ? `跳过重复工具 ${action.tool}（本轮已成功执行过相同操作）。`
            : `Skipping duplicate ${action.tool} (same call already succeeded this turn).`,
        );
        lastToolName = action.tool;
        sawTool = true;
        if (action.callId) responseToolOutputs.push({ callId: action.callId, output: duplicate.output });
        continue;
      }

      // Only an explicit parallelSafe marker opts a tool into a parallel read batch.
      // In particular, risk=read alone is not sufficient because some read tools
      // populate repository/navigation/semantic caches as part of execution.
      const batch: Array<Extract<AgentAction, { type: 'tool' }>> = [action];
      if (isParallelSafeAction(runtime, action)) {
        while (actionIndex + batch.length < responseActions.length) {
          const next = responseActions[actionIndex + batch.length];
          if (!isParallelSafeAction(runtime, next)) break;
          if (batch.some((existing) => parallelActionsConflict(runtime, existing, next))) break;
          batch.push(next);
        }
      }

      // Survey turn: a blind edit is refused until something has been read.
      // The instruction above is the nudge; this is the guarantee. Refusals are
      // recorded as real tool results so the model sees why on its next step.
      if (surveyTurn && !surveyed && surveyRefusals < MAX_SURVEY_REFUSALS) {
        const workspaceRoot = runtime.config.workspaceRoot;
        const edits = batch.filter((item) => surveyBlocksTool(item.tool, item.input, workspaceRoot));
        if (edits.length > 0) {
          for (const item of edits) {
            const refusal = surveyRefusal(item.tool);
            await runtime.sessions.appendToolCall(runtime.session, {
              tool: item.tool,
              input: item.input,
              ok: false,
              output: refusal,
              providerCallId: item.callId,
            });
            if (item.callId) responseToolOutputs.push({ callId: item.callId, output: refusal });
            runtime.ui.info(locale === 'zh'
              ? `拒绝在调查之前调用 ${item.tool}：先读相关代码。`
              : `Refused ${item.tool} before any reading: survey the code first.`);
          }
          surveyRefusals += 1;
          stepProgressed = true;
          batch.splice(0, batch.length, ...batch.filter((item) => !surveyBlocksTool(item.tool, item.input, workspaceRoot)));
          if (batch.length === 0) {
            // Nothing left to run, but the turn must continue: the model now has
            // the refusal and a step to act on it.
            sawTool = true;
            continue;
          }
        }
      }

      sawTool = true;
      const batchController = batch.length > 1 ? new AbortController() : undefined;
      const toolSignal = batchController
        ? (runtime.requestSignal ? AbortSignal.any([runtime.requestSignal, batchController.signal]) : batchController.signal)
        : runtime.requestSignal;
      const executeWithRouteGuard = (item: Extract<AgentAction, { type: 'tool' }>) => {
        const fingerprint = toolActionFingerprint(runtime, item);
        const previous = failedToolCalls.get(fingerprint);
        const tool = runtime.tools.get(item.tool);
        // A timed-out write may already have taken effect. Only observations
        // can safely replay, and even those get at most one real retry.
        const canReplay = isReadOnlyObservation(tool);
        if (previous && (!canReplay || !previous.transient || previous.attempts >= 2
          || previous.outcome === 'blocked' || previous.outcome === 'cancelled' || previous.approvalDeclined)) {
          return Promise.resolve(repeatedFailedToolExecution(runtime, item, locale, previous));
        }
        return executeToolAction(runtime, item, locale, toolSignal);
      };
      const executeSafely = async (item: Extract<AgentAction, { type: 'tool' }>): Promise<ToolActionExecution> => {
        try {
          if (pendingRecoveryRoute) {
            const recovery = pendingRecoveryRoute;
            const sameRoute = toolActionFingerprint(runtime, item) === recovery.fingerprint;
            const action: ToolRecoveryEvent['action'] = sameRoute ? 'retry_same' : 'switch_route';
            runtime.ui.toolRecovery({
              tool: item.tool,
              ...(item.callId ? { toolCallId: item.callId } : {}),
              phase: 'route',
              action,
              attempt: sameRoute ? recovery.attempts + 1 : 1,
              reason: recovery.reason,
              previousTool: recovery.tool,
              nextTool: item.tool,
              transient: recovery.transient,
              stage: workflowStageForTool(item.tool, item.input),
            });
            activeRecoveryRoute = {
              previousTool: recovery.tool,
              nextTool: item.tool,
              attempt: sameRoute ? recovery.attempts + 1 : 1,
              action,
            };
            pendingRecoveryRoute = undefined;
          }
          queuePromptReminders(await promptRuntime.beforeToolCall({
            name: item.tool,
            input: item.input,
            risk: runtime.tools.get(item.tool)?.risk,
          }));
          const completed = await executeWithRouteGuard(item);
          // A tool can report cancellation without the outer runtime having
          // received a stop request. Propagate it before awaiting the rest of
          // the batch so a sibling waiting on its signal can settle.
          if (completed.outcome === 'cancelled') batchController?.abort(new CancelledError());
          return completed;
        } catch (error) {
          const output = locale === 'zh'
            ? `工具 ${item.tool} 调用抛出未处理异常：${errorMessage(error)}`
            : `Tool ${item.tool} threw an unhandled execution error: ${errorMessage(error)}`;
          runtime.ui.toolStart(item.tool, item.input, item.callId);
          runtime.ui.toolResult(item.tool, { ok: false, output }, item.callId);
          return {
            ok: false,
            output,
            reason: output,
            record: { tool: item.tool, input: item.input, ok: false, output, providerCallId: item.callId },
          };
        }
      };
      const executions = batch.length > 1
        ? await Promise.all(batch.map((item) => executeSafely(item)))
        : [await executeSafely(action)];
      for (let batchIndex = 0; batchIndex < batch.length; batchIndex += 1) {
        const completed = executions[batchIndex]!;
        await appendToolActionResult(runtime, completed);
        const toolName = batch[batchIndex]!.tool;
        queuePromptReminders(await promptRuntime.afterToolCall({
          name: toolName,
          input: batch[batchIndex]!.input,
          risk: runtime.tools.get(toolName)?.risk,
          ok: completed.record.ok,
          output: completed.output,
        }));
        if (!completed.record.ok) {
          // The first failure supplies evidence about a route. Suppressing
          // the identical failure again supplies none, even though its
          // diagnostic text contains an increasing attempt count.
          const fingerprint = toolActionFingerprint(runtime, batch[batchIndex]!);
          if (!observedFailureRoutes.has(fingerprint)) stepProgressed = true;
          // Retry history may reset after success; evidence that this same
          // route already failed must survive that reset, or flapping reads
          // can keep presenting one old failure as new progress forever.
          observedFailureRoutes.add(fingerprint);
        } else if (!isReadOnlyObservation(runtime.tools.get(toolName))) {
          stepProgressed = true;
        } else {
          const fingerprint = toolActionFingerprint(runtime, batch[batchIndex]!);
          const observation = observationFingerprint(completed);
          if (!observation || readObservations.get(fingerprint) !== observation) stepProgressed = true;
          if (observation) readObservations.set(fingerprint, observation);
        }
        const callId = batch[batchIndex]!.callId;
        if (callId) responseToolOutputs.push({ callId, output: completed.output ?? completed.reason ?? '' });
      }
      // Persist every executed result before stopping. Cancellation wins over
      // any earlier failure in the batch and uses the outer turn finalizer,
      // which clears a response chain that may still have undispatched calls.
      if (executions.some(completed => completed.outcome === 'cancelled')) throw new CancelledError();
      throwIfCancelled(runtime);
      for (let batchIndex = 0; batchIndex < batch.length; batchIndex += 1) {
        const batchAction = batch[batchIndex]!;
        const toolResult = executions[batchIndex]!;
        const toolName = batchAction.tool;
        lastToolName = batchAction.tool;
        if (toolResult.ok && toolName === 'write_file') initialWriteCompleted = true;
        const fingerprint = toolActionFingerprint(runtime, batchAction);
        const transient = !toolResult.record.ok && isTransientToolFailure(toolResult.output);
        if (!toolResult.record.ok) {
          const previous = failedToolCalls.get(fingerprint);
          failedToolCalls.set(fingerprint, {
            attempts: (previous?.attempts ?? 0) + 1,
            transient,
            output: previous?.output ?? toolResult.output,
            outcome: toolResult.outcome,
            approvalDeclined: toolResult.approvalDeclined,
          });
        } else {
          failedToolCalls.delete(fingerprint);
        }
        // A successful read is what unlocks the edit tools for the rest of this
        // turn; a failed one does not, or a typo'd path would open the gate.
        if (toolResult.ok && SURVEY_READ_TOOLS.has(batchAction.tool)) surveyed = true;
        if (!toolResult.ok) {
          const reason = toolFailureReason(toolResult, batchAction.tool, locale);
          if (!toolResult.approvalDeclined) consecutiveToolFailures += 1;
          totalToolFailures += 1;
          const outcome = toolResult.outcome ?? 'failed';
          lastStepFailed = true;
          if (outcome === 'blocked') consecutiveBlockedFailures += 1;
          // A cancellation is the user pressing stop: never retried. A block is
          // retried exactly MAX_BLOCKED_RETRIES times, so the comparison is
          // strict: hitting the cap means "no retry left".
          const blockedOut = outcome === 'blocked' && consecutiveBlockedFailures > MAX_BLOCKED_RETRIES;
          const repeatedRouteExhausted = (failedToolCalls.get(fingerprint)?.attempts ?? 0) >= MAX_SAME_ROUTE_FAILURES;
          const routeAttempts = failedToolCalls.get(fingerprint)?.attempts ?? 1;
          if (blockedOut || repeatedRouteExhausted) {
            const terminalReason = repeatedRouteExhausted && outcome !== 'blocked'
              ? `${reason}；同一路线已失败 ${routeAttempts} 次，停止重复调用。`
              : reason;
            runtime.ui.toolRecovery({
              tool: batchAction.tool,
              ...(batchAction.callId ? { toolCallId: batchAction.callId } : {}),
              phase: 'blocked',
              action: 'stop',
              attempt: routeAttempts,
              totalFailures: totalToolFailures,
              outcome,
              reason: terminalReason,
              previousTool: batchAction.tool,
              nextTool: batchAction.tool,
              transient,
              terminal: true,
              stage: workflowStageForTool(batchAction.tool, batchAction.input),
            });
            activeRecoveryRoute = undefined;
            // The final answer is written here, not in appendToolActionResult:
            // a refusal that the model gets a chance to work around must not
            // leave a "stopped here" line in the transcript first.
            await saveToolContinuation();
            await runtime.sessions.appendFinalAnswer(runtime.session, reason);
            return {
              ok: false,
              session: runtime.session,
              reason,
              finalAnswer: reason,
              hadTerminalFailure: true,
              outcome,
            };
          }
          pendingRecoveryHint = outcome === 'blocked'
            ? buildBlockedRecoveryHint(batchAction.tool, reason, locale, consecutiveBlockedFailures, MAX_BLOCKED_RETRIES + 1)
            : buildToolRecoveryHint(batchAction.tool, reason, locale, totalToolFailures);
          runtime.ui.toolRecovery({
            tool: batchAction.tool,
            ...(batchAction.callId ? { toolCallId: batchAction.callId } : {}),
            phase: 'failure',
            action: outcome === 'blocked' || !transient ? 'switch_route' : 'retry_same',
            attempt: routeAttempts,
            totalFailures: totalToolFailures,
            outcome,
            reason,
            hint: pendingRecoveryHint,
            transient,
            terminal: false,
            stage: workflowStageForTool(batchAction.tool, batchAction.input),
          });
          pendingRecoveryRoute = {
            fingerprint,
            tool: batchAction.tool,
            attempts: routeAttempts,
            reason,
            transient,
          };
          activeRecoveryRoute = undefined;
          if (runtime.provider.name === 'openai-responses' && batchAction.callId) {
            const outgoing = responseToolOutputs.find(item => item.callId === batchAction.callId);
            if (outgoing) outgoing.output += `\n\n${pendingRecoveryHint}`;
          }
          runtime.ui.info(locale === 'zh'
            ? `${batchAction.tool} 失败，换一种做法（${outcome === 'blocked' ? `被拦 ${consecutiveBlockedFailures}/${MAX_BLOCKED_RETRIES + 1}` : `已记录 ${totalToolFailures} 次失败`}）`
            : `${batchAction.tool} failed; trying another route (${outcome === 'blocked' ? `blocked ${consecutiveBlockedFailures}/${MAX_BLOCKED_RETRIES + 1}` : `${totalToolFailures} failures recorded`})`);
          // Keep the turn alive: remaining actions in this batch still run, and
          // the next step sees the failure plus the recovery instruction.
          continue;
        }
        if (toolResult.ok && activeRecoveryRoute) {
          runtime.ui.toolRecovery({
            tool: toolName,
            phase: 'resolved',
            action: 'continue',
            attempt: activeRecoveryRoute.attempt,
            reason: `恢复路径已成功：${activeRecoveryRoute.previousTool} → ${activeRecoveryRoute.nextTool}`,
            previousTool: activeRecoveryRoute.previousTool,
            nextTool: activeRecoveryRoute.nextTool,
            stage: workflowStageForTool(toolName, batch[batchIndex]!.input),
          });
          activeRecoveryRoute = undefined;
        }
        consecutiveToolFailures = 0;
        consecutiveBlockedFailures = 0;
        turnRanTool = true;
      }
      actionIndex += batch.length - 1;
    }

    const stepPromptParts = buildToolSystemPromptParts(
      runtime.tools.specs(),
      projectContext,
      toolStrategy,
      {
        workspaceRoot: runtime.config.workspaceRoot,
        desktopBridge: runtime.config.desktopBridge,
        delegation: runtime.config.delegation,
        beginner: runtime.config.profile === 'beginner',
      },
    );
    queuePromptReminders(promptRuntime.afterModelStep({
      toolUseCount: responseActions.filter((action) => action.type === 'tool').length,
      messages: runtime.session.messages,
      systemTexts: [stepPromptParts.stable, stepPromptParts.dynamic].filter((value): value is string => Boolean(value)),
      contextBudgetTokens: autoCompactTokenLimit(resolveModelContextWindow(runtime.provider.model)),
      maxSteps: stepBudget,
    }));

    if (lastStepFailed) finalAnswer = undefined;
    if (stepProgressed || finalAnswer) {
      stuckSteps = 0;
    } else {
      // A planning turn is already bounded by PLANNING_TURN_MAX_STEPS, and its
      // remedy for a model that keeps re-reading is the final-call nudge, not an
      // early exit — so the stall guard must not fire there.
      stuckSteps += 1;
      if (stuckSteps >= MAX_STUCK_STEPS) {
        const message = locale === 'zh'
          ? `连续 ${stuckSteps} 步没有新的工具结果或最终回复，任务已停滞，本回合结束；已执行记录仍保留。换一种方法或告诉我下一步。`
          : `Stagnation: no new tool results or final reply were produced for ${stuckSteps} consecutive steps, so this turn ends. Completed operation records are retained; choose another approach or tell me what to do next.`;
        runtime.ui.assistant(message);
        await saveToolContinuation();
        await runtime.sessions.appendFinalAnswer(runtime.session, message);
        return { ok: false, session: runtime.session, reason: message, finalAnswer: message, hadTerminalFailure: true, outcome: 'failed' };
      }
    }

    throwIfCancelled(runtime);

    await saveToolContinuation();
    if (!sawTool && finalAnswer && runtime.provider.name === 'openai-responses') {
      runtime.session.providerContinuation = undefined;
    }

    if (!sawTool && finalAnswer && !actionCapTruncated) {
      return {
        ok: true,
        session: runtime.session,
        finalAnswer,
        outcome: 'done',
      };
    }

    // If this step only ran tools and the model already emitted a final answer in the same
    // action list, prefer stopping rather than another provider round-trip.
    if (finalAnswer && !actionCapTruncated) {
      return {
        ok: true,
        session: runtime.session,
        finalAnswer,
        outcome: 'done',
      };
    }
  }

  // Falling out of the loop means a budget the user explicitly set was hit.
  // With no budget configured the loop cannot reach here — it exits from one of
  // the returns above — so this path never invents a limit that does not exist.
  const message = stoppedBy === 'tokens'
    ? `Stopped after reaching the token budget (${tokenBudget} tokens).`
    : `Stopped after reaching max steps (${stepBudget ?? runtime.config.maxSteps}).`;
  runtime.ui.assistant(message);
  await runtime.sessions.appendFinalAnswer(runtime.session, message);
  return {
    ok: false,
    session: runtime.session,
    reason: message,
    finalAnswer: message,
    hadTerminalFailure: true,
    outcome: 'failed',
  };
}

type ToolActionExecution = {
  ok: boolean;
  approvalDeclined?: boolean;
  output: string;
  reason?: string;
  outcome?: GitUnitOutcome;
  terminal?: boolean;
  record: {
    tool: string;
    input: unknown;
    ok: boolean;
    output: string;
    data?: unknown;
    providerCallId?: string;
    /** Multimodal parts (screenshots) attached to the tool message. */
    parts?: import('../providers/types.js').MessagePart[];
  };
};

/**
 * computer_screenshot (and computer_window_shot) return the PNG as base64 in
 * `data.computerImage`; turn it into an image part so the model actually sees
 * the screen on the next step. Only the CURRENT turn's screenshot is kept —
 * stripHistoricalImages removes older ones to bound token cost.
 */
function computerScreenshotImageParts(tool: string, result: { ok: boolean; data?: unknown }): import('../providers/types.js').MessagePart[] | undefined {
  if (!['computer_screenshot', 'computer_window_shot', 'background_browser_screenshot', 'background_app_screenshot', 'background_app_click', 'background_app_fill', 'background_app_type', 'background_app_key', 'background_native_window_screenshot'].includes(tool) || result.ok !== true) return undefined;
  const data = result.data as { computerImage?: { mediaType?: unknown; data?: unknown; path?: unknown } } | undefined;
  const image = data?.computerImage;
  if (!image || typeof image.mediaType !== 'string' || typeof image.data !== 'string' || !image.data) return undefined;
  return [
    { type: 'text', text: typeof image.path === 'string' ? `[screenshot ${image.path}]` : '[screenshot]' },
    { type: 'image', mediaType: image.mediaType, data: image.data, path: typeof image.path === 'string' ? image.path : undefined },
  ];
}

async function executeToolAction(
  runtime: AgentRuntime,
  action: Extract<AgentAction, { type: 'tool' }>,
  locale: Locale = 'en',
  signal: AbortSignal | undefined = runtime.requestSignal,
): Promise<ToolActionExecution> {
  throwIfCancelled(runtime);
  if (runtime.droppedToolNames?.has(action.tool)) {
    const message = locale === 'zh'
      ? `工具 ${action.tool} 本轮未发送给模型：当前端点最多接受 ${runtime.lastTurnSentToolCount ?? runtime.tools.list().length} 个工具。请改用本轮已提供的工具，或切换到合适的工具作用域后再调用，不要重复提交这个工具。`
      : `Tool ${action.tool} was omitted from this turn because the endpoint accepts at most ${runtime.lastTurnSentToolCount ?? runtime.tools.list().length} tools. Use a tool present in this turn or change the tool scope; do not repeat this unavailable call.`;
    runtime.ui.toolStart(action.tool, action.input, action.callId);
    runtime.ui.toolResult(action.tool, { ok: false, output: message }, action.callId);
    return {
      ok: false,
      output: message,
      reason: message,
      record: { tool: action.tool, input: action.input, ok: false, output: message, providerCallId: action.callId },
    };
  }
  const discoveryGate = applicationDiscoveryGate(runtime, action.tool, action.input);
  if (discoveryGate) {
    runtime.ui.toolStart(action.tool, action.input, action.callId);
    runtime.ui.toolResult(action.tool, { ok: false, output: discoveryGate, outcome: 'failed' }, action.callId);
    return {
      ok: false,
      output: discoveryGate,
      reason: discoveryGate,
      record: { tool: action.tool, input: action.input, ok: false, output: discoveryGate, providerCallId: action.callId },
    };
  }
  // Aggregate health is diagnostic only. A missing target or a failed command
  // in another session cannot disable this tool. The turn-local route guard
  // suppresses repeated failures without blocking other targets or sessions.
  runtime.ui.toolStart(action.tool, action.input, action.callId);
  const toolWork = prepareToolAction(runtime, action).call.execute({
    signal,
    workspaceRoot: runtime.config.workspaceRoot,
    approval: runtime.config.approval,
    confirm: resolveToolConfirm(runtime),
    checkpoints: runtime.checkpoints,
    hooks: runtime.hooks,
    beforeConfirm: () => runtime.ui.pauseSpinnerForPrompt(),
    afterConfirm: () => runtime.ui.resumeSpinnerAfterPrompt(),
    networkAllowlist: runtime.config.network?.enabled === false ? [] : runtime.config.network?.allowlist,
    commandJobs: runtime.commandJobs,
    computerAnyApp: runtime.config.computerAnyApp === true,
    computerAllowedApps: runtime.config.allowedApps,
    computerUse: runtime.computerUseActive === true,
    locale,
    // Auto-review: consult a second model call instead of prompting the user,
    // but only for actions the policy layer already decided to prompt for. The
    // registry calls this strictly after its hard-deny branch, so a blocked
    // command can never be revived here. Gated per turn so a reviewer that keeps
    // denying stops being asked.
    autoReview: runtime.config.autoReview === true
      ? async (request) => {
          // Fresh streak per turn: the limit is about a run of refusals within
          // one plan, not a lifetime count that would eventually mute the
          // reviewer forever.
          const gate = runtime.autoReviewGate ?? (runtime.autoReviewGate = new AutoReviewGate());
          if (!gate.shouldConsult(request, true)) {
            return { decision: 'abstain', reason: `自动审核已连续拒绝 ${gate.denialCount} 次，改为询问用户` };
          }
          const decision = await reviewAction(runtime, request, {
            recentContext: latestUserRequest(runtime),
          });
          gate.record(decision);
          // Surfaced to the user as a log line: an action that ran without a
          // prompt must still be visible, or "auto-reviewed" is indistinguishable
          // from "silently allowed".
          if (decision.decision === 'allow') {
            runtime.ui.info(`自动审核允许 ${request.tool}：${decision.rationale}`);
          } else if (decision.decision === 'deny') {
            runtime.ui.info(`自动审核拒绝 ${request.tool}：${decision.rationale}`);
          }
          return decision;
        }
      : undefined,
    // Only the root agent may launch workflow task nodes as sub-agents; a
    // workflow running inside a sub-agent must not nest further.
    subAgentRunner: (runtime.subAgentDepth ?? 0) === 0 && runtime.runSubAgentTurn
      ? async (goal, options) => {
          const { runSubAgent, expertIdForSubAgentRequest } = await import('../subagent/runner.js');
          const result = await runSubAgent(
            {
              id: 'wf-' + randomUUID().slice(0, 6),
              goal,
              // `readonly` selects the read-only expert, whose toolFilter is
              // the boundary that makes the flag real.
              expert: expertIdForSubAgentRequest(options),
              ...(options?.maxSteps ? { maxSteps: options.maxSteps } : {}),
            },
            runtime,
            new Map(),
          );
          if (!result.ok) throw new Error(result.answer);
          return result.answer;
        }
      : undefined,
  });
  // Observations may stop waiting on a non-cooperative reader. State-changing
  // operations still settle before the runtime accepts another turn, since
  // an aborted wait cannot undo a side effect already in flight.
  const result: ToolResult = await (isReadOnlyObservation(runtime.tools.get(action.tool))
    ? abortable(toolWork, signal) : toolWork).catch(error => {
    if (!signal?.aborted) throw error;
    return { ok: false, output: locale === 'zh' ? `工具 ${action.tool} 已取消。` : `Tool ${action.tool} cancelled.`, outcome: 'cancelled' as const };
  });
  // Feed the circuit breaker with this attempt's outcome (success resets the
  // consecutive-failure counter; failures accumulate toward a cooldown trip).
  // A payload the provider could not parse is the model's formatting mistake,
  // not the tool's health: counting it cooled every file tool down in sequence
  // and pushed the model to route around the very tool it needed.
  const cancelled = runtime.cancelRequested?.() === true || signal?.aborted === true;
  const approvalDeclined = !result.ok && (result.outcome === 'approval_declined' || (!result.outcome && isCancelledOutput(result.output)));
  const unparsedArguments = isRecord(action.input) && typeof action.input.raw === 'string';
  const invalidInput = isRecord(result.data) && result.data.invalidInput === true;
  const policyBlocked = result.outcome === 'blocked' || (!result.outcome && isTerminalToolFailure(result.output));
  const toolHealth = healthFor(runtime);
  if (!cancelled && !approvalDeclined && !policyBlocked && result.outcome !== 'cancelled' && !unparsedArguments && !invalidInput) {
    toolHealth.observe(action.tool, result.ok === true);
  }
  runtime.ui.toolResult(action.tool, result, action.callId);
  const recoveryHint = result.ok || cancelled ? undefined : recoveryHintForToolFailure(action.tool, result.output);
  // Health is advisory here. The tracker is process-wide for diagnostics, so
  // it must never hard-disable a tool in another session. Once a tool has
  // tripped its consecutive-failure threshold, however, the current model
  // should be told to change route instead of blindly trying more variants.
  const healthHint = result.ok || cancelled || !toolHealth.inCooldown(action.tool)
    ? undefined
    : toolHealth.cooldownMessage(action.tool);
  const successHint = result.ok && !cancelled ? nextStepHint(action.tool, result.output, result.output?.length ?? 0) : undefined;
  const hint = recoveryHint || healthHint || successHint;
  const output = hint
    ? `${result.output}\n${locale === 'zh' ? (result.ok ? '建议' : '恢复提示') : (result.ok ? 'Hint' : 'Recovery hint')}: ${hint}`
    : result.output;
  const screenshotParts = computerScreenshotImageParts(action.tool, result);
  const screenshotImage = screenshotParts?.find(part => part.type === 'image');
  const recordData = screenshotImage
    ? { ...(result.data as Record<string, unknown>), computerImage: { mediaType: screenshotImage.mediaType, path: screenshotImage.path } }
    : result.data;
  const record = {
    tool: action.tool,
    input: action.input,
    ok: result.ok,
    output,
    data: recordData,
    providerCallId: action.callId,
    // A fresh screenshot rides to the model as a multimodal image part on the
    // tool message (see appendToolActionResult → SessionStore.appendToolCall).
    ...(screenshotParts ? { parts: screenshotParts } : {}),
  };
  if (cancelled) return { ok: false, output, reason: output, outcome: 'cancelled', terminal: true, record };
  if (!result.ok && result.outcome === 'cancelled') {
    return { ok: false, output, reason: output, outcome: 'cancelled', terminal: true, record };
  }
  if (!result.ok) {
    const reason = locale === 'zh'
      ? `在 ${action.tool} 失败后停止：${output}`
      : `Stopped after ${action.tool} failed: ${output}`;
    const terminal = result.outcome === 'blocked' || (!result.outcome && isTerminalToolFailure(result.output));
    if (terminal) {
      return {
        ok: false,
        output,
        reason,
        outcome: 'blocked',
        terminal: true,
        record,
      };
    }
    // Recoverable failure: the turn continues, but the user still has to be
    // told what went wrong — the tool's own output is the only useful part.
    const failureDetail = result.output?.trim() || (locale === 'zh' ? '未返回说明' : 'no output');
    runtime.ui.info(
      recoveryHint
        ? (locale === 'zh' ? `工具 ${action.tool} 失败：${failureDetail}；恢复提示：${recoveryHint}` : `${action.tool} failed: ${failureDetail}; recovery hint: ${recoveryHint}`)
        : (locale === 'zh' ? `工具 ${action.tool} 失败：${failureDetail}；交给模型继续恢复` : `${action.tool} failed: ${failureDetail}; asking model to recover`),
    );
    return { ok: false, output, record, approvalDeclined };
  }
  return { ok: true, output, record };
}

function isTransientToolFailure(output: string): boolean {
  return /\bHTTP\s+(408|425|429|5\d\d)\b/i.test(output)
    || /timed out|timeout|econnreset|connection reset|temporarily unavailable|network/i.test(output);
}

function isReadOnlyObservation(tool: Pick<ToolDefinition, 'name' | 'risk'> | undefined): boolean {
  return tool?.risk === 'read'
    || (tool?.risk === 'network' && (tool.name === 'web_search' || tool.name === 'fetch_url'));
}

function isContextOverflowError(error: unknown): boolean {
  const text = errorMessage(error).toLowerCase();
  return /prompt[_ -]?too[_ -]?long|context[_ -]?(?:length|window|limit)|maximum context|too many tokens|413/.test(text);
}

function repeatedFailedToolExecution(
  runtime: AgentRuntime,
  action: Extract<AgentAction, { type: 'tool' }>,
  locale: Locale,
  previous: { attempts: number; transient: boolean; output: string; outcome?: GitUnitOutcome; approvalDeclined?: boolean },
): ToolActionExecution {
  const message = locale === 'zh'
    ? `已阻止重复失败调用：${action.tool} 使用相同参数此前已失败 ${previous.attempts} 次。请更换工具、参数、路径或来源；不要继续重复同一调用。原始错误：${previous.output}`
    : `Repeated failed call blocked: ${action.tool} already failed ${previous.attempts} time(s) with the same input. Change the tool, arguments, path, or source instead of repeating it. Original error: ${previous.output}`;
  runtime.ui.toolStart(action.tool, action.input, action.callId);
  const result = { ok: false, output: message };
  runtime.ui.toolResult(action.tool, result, action.callId);
  return {
    ok: false,
    output: message,
    reason: message,
    outcome: previous.outcome,
    approvalDeclined: previous.approvalDeclined,
    record: { tool: action.tool, input: action.input, ok: false, output: message, providerCallId: action.callId },
  };
}

async function appendToolActionResult(
  runtime: AgentRuntime,
  execution: ToolActionExecution,
) {
  await runtime.sessions.appendToolCall(
    runtime.session,
    {
      tool: execution.record.tool,
      input: execution.record.input,
      ok: execution.record.ok,
      output: execution.record.output,
      data: execution.record.data,
      providerCallId: execution.record.providerCallId,
    },
    execution.record.parts?.length ? { parts: execution.record.parts } : undefined,
  );
  if (execution.record.tool === APPLICATION_DISCOVERY_TOOL_NAME) {
    await persistApplicationDiscovery(runtime, execution.record.data, execution.record.output, execution.record.ok);
  } else if (execution.record.ok && ['web_search', 'fetch_url', 'background_browser_inspect'].includes(execution.record.tool)
    && runtime.session.applicationDiscovery?.phase === 'research_required') {
    runtime.session.applicationDiscovery = {
      ...runtime.session.applicationDiscovery,
      phase: 'researched',
      routes: [...runtime.session.applicationDiscovery.routes, `researched with ${execution.record.tool}`],
      updatedAt: new Date().toISOString(),
    };
    await runtime.sessions.save(runtime.session);
  }
  // The stop line is written by the caller when it decides to give up: a refusal
  // it may still work around must not leave "stopped here" in the transcript.
  return execution;
}

const APPLICATION_CONTROL_TOOLS = new Set([
  'computer_open', 'computer_wait_window', 'computer_activate', 'computer_elements', 'computer_press',
  'computer_window_shot', 'computer_click', 'computer_drag', 'computer_type', 'computer_key',
  'computer_scroll', 'computer_close',
  'background_native_press', 'background_native_fill',
]);

export type ApplicationDiscoveryGateState = {
  active: boolean;
  controlTool: boolean;
  currentTurnDiscovered: boolean;
  persisted?: import('../session/store.js').ApplicationDiscoveryState;
  actionTarget?: string;
  researchInCurrentTurn: boolean;
};

/**
 * Pure policy decision for software-control actions.
 *
 * Keeping this separate from AgentRuntime makes the route guard directly
 * testable: a failed discovery result never becomes permission to click/type,
 * and a research-required result cannot be reused until an official source was
 * actually consulted.
 */
export function applicationDiscoveryGateMessage(
  tool: string,
  state: ApplicationDiscoveryGateState,
): string | undefined {
  if (!state.active || !state.controlTool) return undefined;
  const persisted = state.persisted;
  const persistedMatches = Boolean(
    persisted
      && persisted.phase !== 'failed'
      && (!state.actionTarget || containsTarget(state.actionTarget, persisted.target)),
  );
  if (!state.currentTurnDiscovered && !persistedMatches) {
    return `Tool ${tool} is gated until local software discovery runs. Call discover_application with the target first, or computer_list_windows/background_native_elements when the target is already an open native window; if local evidence is absent, use web_search and fetch_url before choosing a control route.`;
  }
  if (persisted?.phase === 'research_required' && !state.researchInCurrentTurn) {
    return `Local discovery found no usable evidence for "${persisted.target}". Research the official usage with web_search and fetch_url before calling ${tool}; then choose a route supported by the source.`;
  }
  return undefined;
}

function applicationDiscoveryGate(runtime: AgentRuntime, tool: string, input: unknown): string | undefined {
  const discoveryTools = new Set([APPLICATION_DISCOVERY_TOOL_NAME, 'computer_list_windows', 'background_native_elements']);
  const turnStart = runtime.applicationDiscoveryTurnStart ?? 0;
  const currentTurnDiscovered = runtime.session.toolCalls.slice(turnStart).some((call) => call.ok && discoveryTools.has(call.tool));
  const persisted = runtime.session.applicationDiscovery;
  const actionTarget = applicationActionTarget(runtime, tool, input);
  const researchCalls = runtime.session.toolCalls.slice(turnStart).some((call) => call.ok && ['web_search', 'fetch_url', 'background_browser_inspect'].includes(call.tool));
  return applicationDiscoveryGateMessage(tool, {
    active: runtime.applicationControlActive === true,
    controlTool: APPLICATION_CONTROL_TOOLS.has(tool),
    currentTurnDiscovered,
    persisted,
    actionTarget,
    researchInCurrentTurn: researchCalls,
  });
}

function applicationActionTarget(runtime: AgentRuntime, tool: string, input: unknown): string | undefined {
  if (input && typeof input === 'object' && !Array.isArray(input)) {
    const record = input as Record<string, unknown>;
    for (const key of ['window', 'target', 'path', 'appId']) {
      if (typeof record[key] === 'string' && record[key].trim()) return record[key].trim();
    }
  }
  const current = runtime.session.messages.at(-1);
  const content = current?.role === 'user' ? current.content : '';
  if (content && /(?:另一个|different|other|换成|改用|打开|启动)/i.test(content)) return content;
  return undefined;
}

function containsTarget(value: string, target: string): boolean {
  const left = value.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '');
  const right = target.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '');
  return Boolean(left && right && (left.includes(right) || right.includes(left)));
}

function formatPersistedApplicationDiscovery(state: import('../session/store.js').ApplicationDiscoveryState | undefined): string {
  if (!state) return '';
  const evidence = state.evidence.slice(0, 4).join(' | ');
  return [
    '[DISCOVERED APPLICATION STATE]',
    `target=${state.target}`,
    `phase=${state.phase}`,
    state.routes.length ? `routes=${state.routes.join(' | ')}` : undefined,
    evidence ? `evidence=${evidence}` : undefined,
    'Reuse this state only for the same target; rediscover when the target changes.',
  ].filter((line): line is string => Boolean(line)).join('\n');
}

async function persistApplicationDiscovery(runtime: AgentRuntime, data: unknown, output: string, ok: boolean) {
  const payload = data as Partial<ApplicationDiscoveryPayload> | undefined;
  const target = typeof payload?.target === 'string' && payload.target.trim()
    ? payload.target.trim()
    : 'unknown target';
  const routes = output.split(/\r?\n/).filter((line) => line.startsWith('route:')).map((line) => line.slice('route:'.length).trim());
  const evidence = [
    ...(Array.isArray(payload?.processes) ? payload.processes.slice(0, 8).map((item) => typeof item === 'object' && item !== null ? JSON.stringify(item) : String(item)) : []),
    ...(Array.isArray(payload?.commands) ? payload.commands.slice(0, 8).map((item) => typeof item === 'object' && item !== null ? JSON.stringify(item) : String(item)) : []),
    ...(Array.isArray(payload?.shortcuts) ? payload.shortcuts.slice(0, 8).map((item) => typeof item === 'object' && item !== null ? JSON.stringify(item) : String(item)) : []),
    ...(Array.isArray(payload?.registryApps) ? payload.registryApps.slice(0, 8).map((item) => typeof item === 'object' && item !== null ? JSON.stringify(item) : String(item)) : []),
    ...(Array.isArray(payload?.candidateExecutables) ? payload.candidateExecutables.slice(0, 8).map((item) => typeof item === 'object' && item !== null ? JSON.stringify(item) : String(item)) : []),
    ...(Array.isArray(payload?.projectEntries) ? payload.projectEntries.slice(0, 8).map((item) => typeof item === 'object' && item !== null ? JSON.stringify(item) : String(item)) : []),
  ];
  runtime.session.applicationDiscovery = {
    target,
    phase: !ok ? 'failed' : payload?.researchRequired === true ? 'research_required' : 'discovered',
    routes,
    evidence,
    updatedAt: new Date().toISOString(),
  };
  await runtime.sessions.save(runtime.session);
}

/**
 * The user's most recent request, used as the reviewer's authorization evidence.
 *
 * Only user messages count: the reviewer's whole trust model rests on "did the
 * user ask for this", and assistant text or tool output is exactly the material
 * a prompt injection would arrive in.
 */
function latestUserRequest(runtime: AgentRuntime): string | undefined {
  const messages = runtime.session.messages ?? [];
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const message = messages[i]!;
    if (message.role !== 'user') continue;
    // Skip the framework's own injected blocks (memories, skills, planning).
    const content = message.content ?? '';
    if (content.startsWith('<relevant-project-memories>') || content.startsWith('<global-memory>') || content.startsWith('<planning-turn')) continue;
    return content;
  }
  return undefined;
}

/**
 * The reason to report for a failed tool call.
 *
 * Guarantees a non-empty, informative string. A bare "tool failed" tells the
 * user nothing they cannot already see, and it used to be what surfaced whenever
 * a caller forgot to set `reason` — so the real cause (the tool's own output)
 * was thrown away at the exact moment it mattered most.
 */
function toolFailureReason(
  execution: Pick<ToolActionExecution, 'reason' | 'output'>,
  tool: string,
  locale: Locale,
): string {
  const reason = execution.reason?.trim();
  if (reason) return reason;
  const output = execution.output?.trim();
  if (output) {
    return locale === 'zh'
      ? `工具 ${tool} 执行失败：${output}`
      : `Tool ${tool} failed: ${output}`;
  }
  return locale === 'zh'
    ? `工具 ${tool} 执行失败，且没有返回任何说明。`
    : `Tool ${tool} failed without reporting a cause.`;
}

/**
 * What the model is told after a recoverable tool failure.
 *
 * The failure itself is already in the transcript as a tool result; this adds
 * the part a model reliably misses on its own — that stopping is not an option
 * yet, and that repeating the identical call is not a retry. The specific
 * correction comes from `recoveryHintForToolFailure`, so a bad path, a missing
 * anchor and a platform-specific command each get the fix that fits.
 */
function buildToolRecoveryHint(tool: string, reason: string, locale: Locale, attempt: number): string {
  const specific = recoveryHintForToolFailure(tool, reason);
  const lines = [
    `<tool-failure attempt="${attempt}">`,
    locale === 'zh' ? `工具 ${tool} 失败：${reason}` : `Tool ${tool} failed: ${reason}`,
    specific ?? '',
    locale === 'zh'
      ? '不要因此结束回合，也不要重复同一个调用。换一条路：换工具（project_index / list_files / search_text / read_file）、修正路径或参数、或者把命令换成等价的另一种写法。'
      : 'Do not end the turn over this, and do not repeat the same call. Take another route: a different tool (project_index / list_files / search_text / read_file), a corrected path or argument, or an equivalent command.',
    locale === 'zh'
      ? '只有在确实做不到时才收尾，并说明试过哪些方法、各自因为什么失败。'
      : 'Only wrap up if it genuinely cannot be done, and say what you tried and why each attempt failed.',
    '</tool-failure>',
  ];
  return lines.filter((line) => line && line.trim()).join('\n');
}

/**
 * What the model is told after the safety layer blocked a tool call.
 *
 * A block is the policy saying "not this way", not "not at all": usually the
 * model reached for the shell where a dedicated tool does the same job safely.
 * The one thing that must not happen is a rephrased retry — that turns a
 * correction into a bypass attempt — so the instruction says so outright and
 * offers the tool that does the job legitimately.
 */
function buildBlockedRecoveryHint(tool: string, reason: string, locale: Locale, attempt: number, limit: number): string {
  const lines = [
    `<tool-blocked attempt="${attempt}/${limit}">`,
    locale === 'zh' ? `工具 ${tool} 被安全策略拦下：${reason}` : `Tool ${tool} was blocked by policy: ${reason}`,
    locale === 'zh'
      ? '不要绕过拦截，也不要换个写法重试同一条命令。改用专门的工具做同一件事：读文件用 read_file / read_lines，找代码用 search_text / glob_files，看目录用 list_files，改文件用 apply_patch。'
      : 'Do not evade the block and do not rephrase the same command. Use the dedicated tool for the same job: read_file / read_lines to read, search_text / glob_files to find code, list_files to list, apply_patch to edit.',
    locale === 'zh'
      ? '确实做不到时，直接告诉我哪一步被拦、需要什么权限，由我来决定。'
      : 'If it genuinely cannot be done, tell me which step was blocked and what permission it needs, and I will decide.',
    '</tool-blocked>',
  ];
  return lines.filter((line) => line && line.trim()).join('\n');
}

/**
 * A short, human label for what kind of call this step is.
 *
 * Only used in the `Dispatch:` info line — the router already decided, this just
 * explains the decision to whoever is reading the terminal. Kept in sync with
 * `pickStepTier`'s branches on purpose: if you add a branch there, name it here.
 */
function describeStepKind(step: { step: number; planning: boolean; ranTool: boolean; lastStepFailed: boolean }): string {
  if (step.planning) return '计划';
  if (step.lastStepFailed) return '失败恢复';
  if (step.step === 0) return '接手任务';
  if (step.ranTool) return '跟进工具结果';
  return '常规一步';
}

function isParallelSafeAction(
  runtime: AgentRuntime,
  action: AgentAction | undefined,
): action is Extract<AgentAction, { type: 'tool' }> {
  if (!action || action.type !== 'tool') return false;
  const tool = runtime.tools.get(action.tool);
  // The marker is opt-in; retain an explicit read-risk check so write/shell/network
  // tools remain serial even if a plugin is misconfigured with parallelSafe=true.
  return tool?.risk === 'read' && tool.parallelSafe === true;
}

/**
 * Parallel safety is a tool-level opt-in, but the same opt-in tools can still
 * target one mutable observation surface. Serialize same-resource reads so a
 * directory walk, file read, search and repository snapshot cannot race each
 * other and return a mixed view to the model.
 */
function parallelActionsConflict(
  runtime: AgentRuntime,
  left: Extract<AgentAction, { type: 'tool' }>,
  right: Extract<AgentAction, { type: 'tool' }>,
): boolean {
  // Even pathless reads share their retry history when the call is identical.
  // Run them serially so the next guard sees the preceding attempt's result.
  if (toolActionFingerprint(runtime, left) === toolActionFingerprint(runtime, right)) return true;
  const leftKey = parallelResourceKey(runtime, left);
  const rightKey = parallelResourceKey(runtime, right);
  return leftKey !== undefined && leftKey === rightKey;
}

function parallelResourceKey(runtime: AgentRuntime, action: Extract<AgentAction, { type: 'tool' }>): string | undefined {
  const prepared = prepareToolAction(runtime, action).call;
  const input = isRecord(prepared.input) ? prepared.input : {};
  if (prepared.canonicalName.startsWith('git_')) return 'git:workspace';
  if (prepared.canonicalName === 'project_status') return 'workspace:root';
  if (typeof input.path === 'string' || typeof input.targetPath === 'string') {
    const rawPath = typeof input.path === 'string' ? input.path : typeof input.targetPath === 'string' ? input.targetPath : undefined;
    // Use the same validated arguments as execution, then resolve relative
    // paths and dot segments against the actual workspace. Raw model spelling
    // and aliases must not turn one resource into multiple parallel readers.
    const target = resolve(runtime.config.workspaceRoot, rawPath?.trim() || '.');
    return `path:${process.platform === 'win32' ? target.toLowerCase() : target}`;
  }
  return undefined;
}

function resolveConfirm(runtime: AgentRuntime) {
  // Only the interactive REPL installs a confirm callback. Prompt/CI/smoke modes must
  // never block on stdin for git init or other safety confirmations.
  // The desktop bridge overrides `runtime.tools`-side confirm through ToolContext,
  // so this shim is only used for git-safety and task-board style confirms that
  // do not need structured approval requests.
  if (runtime.confirm) {
    return async (message: string, request?: import('../tools/types.js').ApprovalRequest) =>
      runtime.confirm!(message, request);
  }
  if (runtime.config.noInput || runtime.config.prompt !== undefined || runtime.config.ci) return undefined;
  if (process.stdin.isTTY) {
    return async (message: string) => askForApproval(message, { locale: runtime.locale ?? 'en' });
  }
  return undefined;
}

/**
 * Resolve the confirm callback used for tool execution (ToolContext.confirm).
 * Prefers the structured `toolConfirm` if provided (e.g. desktop bridge),
 * otherwise falls back to the plain confirm shim.
 */
function resolveToolConfirm(runtime: AgentRuntime) {
  if (runtime.toolConfirm) {
    return runtime.toolConfirm;
  }
  return resolveConfirm(runtime);
}

/** Collapse noisy Git CRLF / ignored-path dumps into a single short line for the UI. */
function summarizeGitSafetyWarning(message: string) {
  if (!message) return message;
  const hasCrlf = /LF will be replaced by CRLF|CRLF will be replaced by LF/i.test(message);
  const hasIgnored = /paths are ignored by one of your \.gitignore/i.test(message);
  if (hasCrlf || hasIgnored) {
    const parts = [
      hasCrlf ? 'line-ending notices suppressed' : undefined,
      hasIgnored ? 'ignored-path advice suppressed' : undefined,
    ].filter((part): part is string => Boolean(part));
    return `Git safety: snapshot notes (${parts.join(', ')}).`;
  }
  if (message.length > 280) return `${message.slice(0, 277)}...`;
  return message;
}

function maybeUpgradeMetaMessage(
  runtime: AgentRuntime,
  content: string,
  lastToolName: string | undefined,
  locale: Locale,
) {
  // Replace mock meta "Done. I translated..." or empty finals with a real conclusion card.
  if (content && !isMetaTranslatedDone(content)) return undefined;
  const preferred = lastToolName
    ?? [...runtime.session.toolCalls].reverse().find((call) => call.ok && call.output.trim())?.tool;
  if (!preferred) return undefined;
  for (let index = runtime.session.toolCalls.length - 1; index >= 0; index -= 1) {
    const call = runtime.session.toolCalls[index];
    if (call?.tool === preferred && call.ok && call.output.trim()) {
      const card = formatResultCard({
        tool: call.tool,
        output: call.output,
        data: call.data,
        locale,
      });
      if (card) return card;
    }
  }
  if (runtime.config.profile === 'beginner') {
    const call = runtime.session.toolCalls.find((item) => item.tool === preferred && item.ok && item.output.trim());
    if (call) return formatGenericResultCard({ tool: call.tool, output: call.output, locale });
  }
  return undefined;
}

function recoverFromSuccessfulTools(
  runtime: AgentRuntime,
  lastToolName: string | undefined,
  locale: Locale,
  fromIndex: number,
) {
  const call = latestSuccessfulTool(runtime, lastToolName, fromIndex);
  if (!call) return undefined;
  const card = formatResultCard({
    tool: call.tool,
    output: call.output,
    data: call.data,
    locale,
  });
  if (card) {
    return card;
  }
  const generic = formatGenericResultCard({ tool: call.tool, output: call.output, locale });
  if (generic) return generic;
  const snippet = call.output.trim().slice(0, 1200);
  return locale === 'zh'
    ? `工具 ${call.tool} 已成功，结果已保留。\n\n${snippet}`
    : `Tool ${call.tool} completed and its result was retained.\n\n${snippet}`;
}

function appendRecoveredProviderFailure(recovered: string, failure: string, locale: Locale): string {
  return locale === 'zh'
    ? `${recovered}\n\n模型后续请求失败：${failure}。以上是本轮已成功获取的结果，任务尚未确认完成。`
    : `${recovered}\n\nThe model follow-up failed: ${failure}. The result above was captured successfully, but the task is not confirmed complete.`;
}

// Load relevant project memories for this turn. Full entries are wrapped as
// reference data with freshness notices; the compact index is loaded separately
// into projectContext so it can remain cacheable until memory is written.
async function loadMemoryBlock(runtime: AgentRuntime, prompt: string): Promise<string | undefined> {
  if (!runtime.memory) return undefined;
  try {
    const entries = await runtime.memory.list({ includeInactive: true });
    if (entries.length === 0) return undefined;
    return buildMemoryDetailBlock(entries, prompt).text || undefined;
  } catch {
    return undefined;
  }
}

async function loadMemoryIndexBlock(runtime: AgentRuntime): Promise<string | undefined> {
  if (!runtime.memory) return undefined;
  try {
    const entries = await runtime.memory.list({ includeInactive: true });
    return buildMemoryIndexBlock(entries).text || undefined;
  } catch {
    return undefined;
  }
}

// The global edit record, rendered small enough to inject every turn. Failure
// is swallowed: a memory problem must never break a turn.
async function loadGlobalMemoryBlock(runtime: AgentRuntime): Promise<string | undefined> {
  try {
    const summary = await loadGlobalMemorySummary({ workspaceRoot: runtime.config.workspaceRoot });
    return summary?.markdown;
  } catch {
    return undefined;
  }
}

// Scan workspace skills and match them against the task prompt. Returns the
// injectable skill block, or undefined when no skill matches / skills dir is
// absent. Swallows all failures so a broken skill never breaks a turn.
async function loadSkillBlock(runtime: AgentRuntime, prompt: string): Promise<string | undefined> {
  try {
    const { scanSkills, matchSkills, buildSkillBlock } = await import('../skills/index.js');
    const { skills } = await scanSkills(runtime.config.workspaceRoot);
    if (skills.length === 0) return undefined;
    const matches = matchSkills(prompt, skills);
    if (matches.length === 0) return undefined;
    const block = buildSkillBlock(matches);
    return block || undefined;
  } catch {
    return undefined;
  }
}

// Recall past-failure lessons relevant to this prompt. Returns the injectable
// <past-reflections> block (and bumps hit counters), or undefined when nothing
// matches. Swallows all failures so a reflection problem never breaks a turn.
async function loadReflectionBlock(runtime: AgentRuntime, prompt: string): Promise<string | undefined> {
  if (!runtime.reflections) return undefined;
  try {
    const entries = await runtime.reflections.list();
    if (entries.length === 0) return undefined;
    const relevant = runtime.reflections.selectRelevant(entries, prompt);
    if (relevant.length === 0) return undefined;
    trackBackgroundWrite(runtime.reflections.touchHits(relevant.map((e) => e.id)));
    return runtime.reflections.buildBlock(relevant) || undefined;
  } catch {
    return undefined;
  }
}

function buildPromptCacheBasis(
  messages: import('../providers/types.js').AgentMessage[],
  tools: import('../providers/types.js').ProviderToolSpec[],
  projectContext?: string,
  toolStrategy?: string,
  identity?: import('../providers/protocol.js').PromptIdentity,
): PromptCacheBasis {
  const stableParts = buildToolSystemPromptParts(tools, projectContext, toolStrategy, identity);
  // The sliding breakpoint caches tools + system + ALL messages except the
  // last one (the newest message after the breakpoint is the only uncached
  // increment). Align the local prediction with that real cached range.
  const cachedMessages = messages.slice(0, -1);
  const messageBlock = cachedMessages.map((message) => {
    const parts = (message.parts ?? [])
      .map((part) => part.type === 'text' ? part.text : `[image:${part.mediaType}:${part.path ?? ''}]`)
      .join('');
    return `${message.role}|${message.name ?? ''}|${message.content}|${parts}`;
  }).join('\n');
  const stablePrefix = [stableParts.stable, messageBlock].filter(Boolean).join('\n===messages===\n');
  const lastMessageChars = messages.length > 0 ? JSON.stringify(messages[messages.length - 1]).length : 0;
  return { stablePrefix, totalChars: stablePrefix.length + lastMessageChars };
}

function predictPromptCacheReuse(previous: PromptCacheBasis | undefined, current: PromptCacheBasis): number | undefined {
  if (!previous || previous.totalChars <= 0 || current.totalChars <= 0) return undefined;
  const shared = commonPrefixLength(previous.stablePrefix, current.stablePrefix);
  if (shared <= 0) return 0;
  return Math.max(0, Math.min(1, shared / current.totalChars));
}

function commonPrefixLength(left: string, right: string): number {
  const limit = Math.min(left.length, right.length);
  let index = 0;
  while (index < limit && left.charCodeAt(index) === right.charCodeAt(index)) index += 1;
  return index;
}

// The turn's reply already discusses the cache (e.g. a cache_probe answer), so
// a trailing low-cache note would just repeat it. Detect that to suppress the
// proactive hint.
function answerIsAboutCache(answer: string): boolean {
  const compact = answer.replace(/\s+/g, '');
  return /缓存命中|命中率|缓存探针|Cacheprobe|cachehit|hitrate|averagehitrate|缓存效率|缓存健康/i.test(compact);
}

// Attempt to auto-record a memory from the final answer of a successful turn.
// Only summaries that pass the usefulness / de-dup filters are persisted.
async function recordTurnMemory(runtime: AgentRuntime, finalAnswer: string): Promise<void> {
  if (!runtime.memory) return;
  const { isUsefulMemoryText, isDuplicateMemory } = await import('../memory/extract.js');
  const { deriveKeywords } = await import('../memory/store.js');
  const summary = finalAnswer.slice(0, 280).replace(/\s+/g, ' ').trim();
  if (!isUsefulMemoryText(summary)) return;
  const existing = await runtime.memory.list({ includeInactive: true });
  if (isDuplicateMemory(existing, summary)) return;
  // Lightweight kind classifier (mirrors extract.ts classifySuccessKind).
  const lower = summary.toLowerCase();
  const kind = /约定|convention|always use|必须使用/.test(lower) ? 'convention'
    : /use |must|never|不要|必须|prefer/.test(lower) ? 'decision'
    : 'note';
  await runtime.memory.add({ kind, summary, keywords: deriveKeywords(summary), source: { type: 'system' } });
}

// Reflexion: persist a terminal failure as a lesson entry. The topic is the
// task prompt (truncated); the failure is the reason plus the last tool that
// ran; the lesson is derived heuristically from the failure text.
async function recordTurnReflection(
  runtime: AgentRuntime,
  prompt: string,
  coreResult: { reason?: string; finalAnswer?: string },
): Promise<void> {
  if (!runtime.reflections) return;
  const { deriveLesson } = await import('../reflection/types.js');
  const lastCall = [...runtime.session.toolCalls].reverse().find((call) => !call.ok);
  const reason = coreResult.reason ?? coreResult.finalAnswer ?? 'unknown failure';
  const isMaxSteps = reason.includes('max steps');
  const kind = isMaxSteps ? 'max_steps' : 'exception';
  const failure = lastCall
    ? `${reason}（最后失败工具: ${lastCall.tool} → ${lastCall.output.slice(0, 120)}）`
    : reason;
  await runtime.reflections.add({
    topic: prompt.slice(0, 160),
    failure,
    lesson: deriveLesson(failure, kind),
    kind,
  });
}

function latestSuccessfulTool(runtime: AgentRuntime, lastToolName: string | undefined, fromIndex = 0) {
  const preferred = lastToolName
    ?? runtime.session.toolCalls.slice(fromIndex).reverse().find((call) => call.ok && call.output.trim())?.tool;
  if (!preferred) return undefined;
  for (let index = runtime.session.toolCalls.length - 1; index >= fromIndex; index -= 1) {
    const call = runtime.session.toolCalls[index];
    if (call?.tool === preferred && call.ok && call.output.trim()) return call;
  }
  return undefined;
}

function friendlyModelError(message: string) {
  const lower = message.toLowerCase();
  if (lower.includes('terminated') || lower.includes('aborted') || lower.includes('econnreset') || lower.includes('socket')) {
    return '连接被中断/终止（常见于流式 SSE 超时或代理掐断）';
  }
  if (lower.includes('timeout')) return '请求超时';
  if (lower.includes('401') || lower.includes('invalid api key') || lower.includes('invalid token')) {
    return '鉴权失败（API key / base URL 不匹配）';
  }
  // API error bodies arrive as `… failed: 400 {"error":{"message":"…"}}` —
  // collapse the JSON blob to `status + error.message` so chat output stays
  // one readable line instead of a raw dump.
  //
  // The message itself is JSON-escaped, so a provider that quotes the model
  // name (`Model "b/qwen3.8-flash" is not supported`) arrives as
  // `Model \"b/qwen3.8-flash\" is…`. Matching `[^"]` stopped at the first
  // backslash-escaped quote, and the truncated capture rendered in chat as
  // `404 Model \` — the operator lost the one sentence that said what to fix.
  // Unescape the raw capture rather than trying to teach the regex about
  // escapes; every JSON string body uses the same three sequences.
  const statusAndMessage = message.match(/(\d{3})\b[\s\S]*?"message"\s*:\s*"((?:[^"\\]|\\.){1,200})"/);
  if (statusAndMessage) return `${statusAndMessage[1]} ${unescapeJsonString(statusAndMessage[2])}`;
  return message;
}

function unescapeJsonString(value: string) {
  return value
    .replace(/\\"/g, '"')
    .replace(/\\n/g, ' ')
    .replace(/\\t/g, ' ')
    .replace(/\\u([0-9a-fA-F]{4})/g, (_, hex) => String.fromCharCode(parseInt(hex, 16)))
    .replace(/\\\\/g, '\\');
}

/** Creation operations whose exact current-turn duplicates can reuse a result. */
function isCreationTool(tool: string) {
  return tool === 'create_docx' || tool === 'rename_file';
}

function toolActionFingerprint(runtime: AgentRuntime, action: Extract<AgentAction, { type: 'tool' }>): string {
  return prepareToolAction(runtime, action).fingerprint;
}

function prepareToolAction(runtime: AgentRuntime, action: Extract<AgentAction, { type: 'tool' }>) {
  const cached = preparedToolActions.get(action);
  if (cached?.registry === runtime.tools) return cached;
  const call = runtime.tools.prepare(action.tool, action.input);
  // Aliases, coercion, defaults and discarded fields must share the same
  // retry identity. Keep raw arguments on the action for UI and audit records.
  const prepared = { registry: runtime.tools, call, fingerprint: toolFingerprint(call.canonicalName, call.input) };
  preparedToolActions.set(action, prepared);
  return prepared;
}

function toolFingerprint(tool: string, input: unknown) {
  try {
    return `${tool}:${JSON.stringify(input ?? {}, (_key, value: unknown) => isRecord(value)
      ? Object.fromEntries(Object.keys(value).sort().map(key => [key, value[key]])) : value)}`;
  } catch {
    return `${tool}:[unserializable]`;
  }
}

function observationFingerprint(execution: ToolActionExecution): string | undefined {
  const images = execution.record.parts?.filter(part => part.type === 'image');
  try {
    const value = images?.length ? images.map(part => ({ mediaType: part.mediaType, data: part.data }))
      : { output: execution.record.output, data: execution.record.data };
    return createHash('sha256').update(JSON.stringify(value)).digest('hex');
  } catch {
    return undefined;
  }
}

function duplicateSuccessfulCreate(runtime: AgentRuntime, tool: string, input: unknown, fromIndex: number) {
  if (!isCreationTool(tool)) return undefined;
  const needle = toolFingerprint(tool, input);
  for (let index = runtime.session.toolCalls.length - 1; index >= fromIndex; index -= 1) {
    const call = runtime.session.toolCalls[index];
    if (!call || call.tool !== tool || !call.ok) continue;
    if (toolFingerprint(call.tool, call.input) === needle) return call;
  }
  return undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

/**
 * Whether a failed tool call must end the turn.
 *
 * A user DENYING one approval renders as `cancelled by user`, and that is NOT
 * terminal: denying a tool means "not that way", so the model must get another
 * step to propose an alternative. Cancelling the whole TURN is a different
 * signal, which travels as CancelledError from a safe-boundary poll rather
 * than as a tool output string. Only a policy block is terminal, because
 * retrying a blocked action cannot help.
 */
function isTerminalToolFailure(output: string) {
  return isBlockedOutput(output);
}

function errorMessage(error: unknown) {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Build a REAL per-turn context/cache snapshot for the desktop UI.
 *
 * Honesty contract:
 *   - `inputTokens`/`outputTokens`/`cache*Tokens` are the genuine numbers the
 *     provider API reported for this step (never estimated).
 *   - The per-category breakdown splits the real input-token total by the
 *     MEASURED character proportion of each actual prompt component (system
 *     prompt text, built-in tool schemas, MCP tool schemas, conversation
 *     messages). The total is real; the split is a measured proportion, not a
 *     guess. `skills` is 0 because the CLI has no skill layer today.
 *   - The desktop computes the context-window percentage and cache-hit-rate
 *     from these numbers against the model's known context window.
 */
function buildContextStats(
  runtime: AgentRuntime,
  packed: { messages: import('../providers/types.js').AgentMessage[] },
  usage: import('../providers/types.js').ProviderUsage,
  projectContext?: string,
  toolStrategy?: string,
): Record<string, unknown> {
  const specs = runtime.tools.specs();
  const specChars = (spec: { name: string; description: string; inputHint: string; inputSchema?: Record<string, unknown> }) =>
    spec.name.length + spec.description.length + spec.inputHint.length + (spec.inputSchema ? JSON.stringify(spec.inputSchema).length : 0) + 8;

  const builtinChars = specs
    .filter((spec) => !spec.name.startsWith('mcp_'))
    .reduce((sum, spec) => sum + specChars(spec), 0);
  const mcpChars = specs
    .filter((spec) => spec.name.startsWith('mcp_'))
    .reduce((sum, spec) => sum + specChars(spec), 0);
  // Base system instructions WITHOUT the tool list (tools counted separately),
  // so no component is double-counted. The identity must match the real
  // request's: the delegation block differs by level (~600 chars for eager vs
  // ~100 for off), and measuring the wrong one misreports the context budget.
  const systemPromptChars = buildToolSystemPrompt([], undefined, undefined, {
    workspaceRoot: runtime.config.workspaceRoot,
    desktopBridge: runtime.config.desktopBridge,
    delegation: runtime.config.delegation,
    beginner: runtime.config.profile === 'beginner',
  }).length;
  // Skill instructions injected at step 0 live inside user messages wrapped in
  // <relevant-skills>…</relevant-skills>; measure their real char footprint and
  // exclude it from messageChars so the same bytes are not double-counted.
  const SKILL_OPEN = '<relevant-skills>';
  const SKILL_CLOSE = '</relevant-skills>';
  const stripSkillBlock = (content: string): { text: string; block: string } => {
    const open = content.indexOf(SKILL_OPEN);
    if (open < 0) return { text: content, block: '' };
    const close = content.indexOf(SKILL_CLOSE, open);
    const block = close > open
      ? content.slice(open, close + SKILL_CLOSE.length)
      : content.slice(open);
    return { text: content.replace(block, ''), block };
  };
  let skillsChars = 0;
  const messageChars = packed.messages.reduce((sum, message) => {
    const partsChars = (message.parts ?? []).reduce(
      (acc, part) => acc + (part.type === 'text' ? part.text.length : 0),
      0,
    );
    const { text, block } = typeof message.content === 'string'
      ? stripSkillBlock(message.content)
      : { text: message.content, block: '' };
    skillsChars += block.length;
    return sum + text.length + (message.name?.length ?? 0) + message.role.length + 8 + partsChars;
  }, 0);
  // Project instructions/persona and per-turn strategy are real prompt content
  // but do not fit a named screenshot category; account for them as "other".
  const otherChars = (projectContext?.length ?? 0) + (toolStrategy?.length ?? 0);

  const measured = systemPromptChars + builtinChars + mcpChars + messageChars + skillsChars + otherChars;
  // The whole prompt the model actually read: `inputTokens` is net of the cached
  // part (see usageFromOpenAI), and a cached token still occupies the context
  // window. Distributing only the net part would understate the context
  // percentage by exactly the cache-hit share — on a 98%-cached step the bar
  // would read 2% while the prompt was 400k tokens.
  const input = usage.inputTokens + (usage.cacheReadTokens ?? 0);
  // Distribute the REAL input-token total across measured components by their
  // char proportion. "other" absorbs the remainder (rounding + any prompt bytes
  // not attributed to a named component).
  const share = (chars: number) => (measured > 0 ? Math.round((chars / measured) * input) : 0);
  const messages = share(messageChars);
  const systemTools = share(builtinChars);
  const mcpTools = share(mcpChars);
  const skills = share(skillsChars);
  const systemPrompt = share(systemPromptChars);
  // Start with the measured "other" component; then add any rounding remainder
  // so every real input token is represented exactly once.
  // Let `other` absorb the complete rounding remainder, including a negative
  // remainder when the rounded named buckets overshoot by one token. The
  // displayed categories must sum exactly to the provider's real input total.
  const other = Math.max(0, input - (messages + systemTools + mcpTools + skills + systemPrompt));
  const localCache = collectCacheProbe();
  // 窗口和自动压缩阈值一起报出去，而不是让界面自己乘 0.9：这两个数是压缩策略
  // 的一部分，改动时就该只有一处；界面照抄数字，永远和真实行为一致。
  const contextWindow = resolveModelContextWindow(runtime.provider.model);

  return {
    provider: runtime.provider.name,
    model: runtime.provider.model,
    contextWindow,
    autoCompactLimit: autoCompactTokenLimit(contextWindow),
    inputTokens: usage.inputTokens,
    outputTokens: usage.outputTokens,
    // Distinguish "provider explicitly reported 0" from "provider did not report
    // cache metrics" so the UI never presents missing data as a precise 0%.
    providerCacheReported: usage.cacheReadTokens !== undefined,
    cacheReadTokens: usage.cacheReadTokens ?? 0,
    cacheCreationTokens: usage.cacheCreationTokens ?? 0,
    predictedPromptCacheRate: typeof usage.localCachePredictedRate === 'number'
      ? usage.localCachePredictedRate
      : null,
    localCache: {
      totalHits: localCache.totalHits,
      totalMisses: localCache.totalMisses,
      totalLookups: localCache.totalLookups,
      hitRate: localCache.averageHitRate,
      buckets: localCache.buckets,
    },
    categories: { messages, systemTools, mcpTools, skills, systemPrompt, other },
  };
}
