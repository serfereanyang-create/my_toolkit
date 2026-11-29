export type ProviderType = 'mock' | 'openai' | 'anthropic' | 'custom';
export type ApprovalMode = 'ask' | 'auto' | 'plan' | 'deny';
export type ReasoningEffort = 'auto' | 'off' | 'low' | 'medium' | 'high' | 'max';
export type ToolScope = 'auto' | 'compact' | 'standard' | 'full';
/** The three scopes that actually select a tool surface (`auto` is a request). */
export type ResolvedToolScope = 'compact' | 'standard' | 'full';
/**
 * The CLI's `tool_scope_resolved` event: the scope a turn actually ran with.
 * Field names are the cross-repo contract — see lib/toolScope.ts.
 */
/**
 * Why the effective scope is what it is. Mirrors the CLI's `ToolScopeReason`.
 *
 * The picker already knows *what* is in force; without this it cannot say why,
 * and the widen-only floor is the confusing case — the agent has more tools
 * than the pick implies and the honest answer is "an earlier turn already
 * widened this session", not "the task is complex".
 */
export type ToolScopeReason = 'explicit' | 'task-board' | 'reasoning' | 'complexity' | 'floor';
export type ToolScopeResolvedEvent = {
  type: 'tool_scope_resolved';
  sessionId: string;
  toolScope: ResolvedToolScope;
  requested: ToolScope;
  resolution: 'explicit' | 'auto';
  reason: ToolScopeReason;
  at: number;
};
/** A parsed resolution: `effective` is the wire's `toolScope`, renamed for use. */
export type ToolScopeResolution = {
  sessionId: string;
  effective: ResolvedToolScope;
  requested: ToolScope;
  resolution: 'explicit' | 'auto';
  reason: ToolScopeReason;
  at: number;
};
/**
 * How readily the agent hands work to a sub-agent. Mirrors the CLI's
 * DelegationLevel; the strings must match or the CLI's arg parser rejects them.
 */
export type DelegationLevel = 'off' | 'balanced' | 'eager';
export type ActivityView = 'files' | 'search' | 'sessions' | 'settings';

export type AutomationTrigger =
  | { type: 'cron'; expression: string }
  | { type: 'file_watch'; patterns: string[]; events: Array<'create' | 'modify' | 'delete'>; debounceMs: number }
  | { type: 'git_event'; events: Array<'commit' | 'push' | 'pull'>; branches: string[]; pollIntervalMs: number }
  | { type: 'manual' };

export type AutomationTask = {
  id: string;
  name: string;
  description?: string;
  enabled: boolean;
  trigger: AutomationTrigger;
  action: { type: 'task_board'; goal: string; confirmPlan: true };
  lastRunAt?: string;
  lastRunStatus?: 'success' | 'failed' | 'blocked';
  lastRunError?: string;
  consecutiveFailures: number;
  createdAt: string;
  updatedAt: string;
};

export type AutomationRun = {
  taskId: string;
  status: 'success' | 'failed' | 'blocked';
  reason?: string;
  startedAt: string;
  finishedAt: string;
  trigger: Record<string, unknown>;
};

// Wire protocol used by a provider endpoint. Legacy openai/anthropic values
// remain valid and are normalized to openai-chat/anthropic-messages at runtime.
export type ApiFormat = 'openai' | 'anthropic' | 'openai-chat' | 'openai-responses' | 'anthropic-messages' | 'gemini-generative';

export type ProviderVendor = 'openai' | 'anthropic' | 'google' | 'xai' | 'zhipu' | 'moonshot' | 'deepseek' | 'custom';

// One model entry within a provider. contextWindow persists by model ID and
// drives runtime context budgets and the usage badge. Legacy price fields
// remain compatible with saved catalogs but are not edited in model settings.
// callMode indicates the supported invocation pattern (default: streaming).
export type CustomModelInputType = 'text' | 'image' | 'video' | 'pdf';
export type CustomModelCapability = 'structuredOutput' | 'nativeWebSearch' | 'systemMessages';
export type CustomModel = {
  id: string;
  contextWindow?: number;
  maxOutputTokens?: number;
  inputTypes?: CustomModelInputType[];
  capabilities?: Partial<Record<CustomModelCapability, boolean>>;
  reasoningEfforts?: ReasoningEffort[];
  reasoningParameterMapping?: Record<string, unknown>;
  inputPricePerM?: number;
  outputPricePerM?: number;
  cacheReadPricePerM?: number;
  cacheWritePricePerM?: number;
  callMode?: 'streaming' | 'non-streaming' | 'sync';
};

export type ProviderConfig = {
  id: string;
  type: ProviderType;
  label: string;
  model: string;
  baseUrl: string;
  keyHint?: string;
  // Custom-provider fields (type === 'custom'). apiFormat picks the wire
  // format; models is the selectable catalog shown in the model menu.
  apiFormat?: ApiFormat;
  vendor?: ProviderVendor;
  models?: CustomModel[];
};

export type ThemeMode = 'system' | 'light' | 'dark';

// Free-form UI preferences persisted alongside the core settings. Kept as an
// open record so the mock settings pages can persist without a schema change
// per field; typed keys below document the ones with real effect today.
export type DesktopPreferences = {
  theme?: ThemeMode;
  /** Control spacing independent of the selected UI font size. */
  uiDensity?: 'compact' | 'comfortable';
  /** Width of the left session sidebar in CSS pixels. */
  sidebarWidth?: number;
  /** Names of workspace command plugins enabled for new CLI sessions. */
  workspacePluginTools?: string[];
  reasoningEffort?: ReasoningEffort;
  reasoningEffortByModel?: Record<string, ReasoningEffort>;
  toolScope?: ToolScope;
  taskExecutionMode?: 'auto' | 'plan';
  /** Preferred response language, materialized into workspace persona.md. */
  'gen.responseLanguage'?: 'auto' | 'zh' | 'en';
  /**
   * Auto-review risky actions with a second model call instead of prompting the
   * user. Reaches the CLI as --auto-review.
   */
  autoReview?: boolean;
  /**
   * Sub-agent delegation eagerness. Reaches the CLI as --delegation.
   * Absent means the CLI's default (eager).
   */
  delegation?: DelegationLevel;
  // Git workflow prefs (GitSettings). Injected into .aicode/persona.md so the
  // agent follows branch/PR/commit guidance. Flat keys match savePref patches.
  gitBranchPrefix?: string;
  gitMergeMethod?: 'merge' | 'squash' | 'rebase';
  gitForcePush?: boolean;
  gitDraftPr?: boolean;
  gitReviewMode?: 'inline' | 'separate';
  gitCommitGuide?: string;
  gitPrGuide?: string;
  // Computer control prefs (ComputerSettings).
  computerAnyApp?: boolean;
  computerExecutionMode?: 'background' | 'desktop';
  computerExcel?: boolean;
  computerAllowedApps?: string[];   // list of exe/app names allowed without ask
  // Editor prefs (AppearanceSettings → Monaco). All have real consumers.
  uiFontSize?: number;
  uiChineseFont?: string;
  uiEnglishFont?: string;
  codeFontSize?: number;
  editorTabSize?: number;
  editorMinimap?: boolean;
  editorWordWrap?: boolean;
  // Appearance → background image. `backgroundImage` is the toggle and
  // `backgroundDim` / `backgroundBlur` are the readability controls; the image
  // itself lives in userData/backgrounds (see appearance.* IPC), never here.
  backgroundImage?: boolean;
  backgroundDim?: number;
  backgroundBlur?: number;
  backgroundScope?: 'app' | 'chat';
  /** Bumped on every image change so App.tsx re-reads the stored file. */
  backgroundVersion?: number;
  [key: string]: unknown;
};

export type DesktopSettings = {
  activeProviderId: string;
  approval: ApprovalMode;
  providers: ProviderConfig[];
  recentWorkspaces: string[];
  preferences?: DesktopPreferences;
};

export type SessionMeta = {
  id: string;
  /** Display title; clashes carry a timestamp suffix so rows stay pickable. */
  title: string;
  /** The title without the disambiguation suffix, for the rename box. */
  baseTitle?: string;
  pinned: boolean;
  archived?: boolean;
  updatedAt: string;
  messageCount: number;
};

export type SessionMessage = {
  displayText?: string;
  interrupted?: boolean;
  role: 'system' | 'user' | 'assistant' | 'tool';
  content: string;
  name?: string;
  createdAt?: string;
};

export type SessionRecord = {
  id: string;
  createdAt: string;
  updatedAt: string;
  provider: string;
  model: string;
  workspaceRoot: string;
  messages: SessionMessage[];
  toolCalls?: unknown[];
  finalAnswers?: string[];
  /** Last provider context/cache snapshot persisted by the CLI bridge. */
  contextStats?: ContextStats;
  /** Last persisted snapshot with a real provider cache hit. */
  lastCacheStats?: ContextStats;
};

export type TreeNode = {
  name: string;
  path: string;
  type: 'file' | 'directory';
  children?: TreeNode[];
};

export type ContextCategoryTokens = {
  messages: number;
  systemTools: number;
  mcpTools: number;
  skills: number;
  systemPrompt: number;
  other: number;
};

export type LocalCacheBucket = {
  name: string;
  hits: number;
  misses: number;
  entries?: number;
  filesCached?: number;
  filesParsed?: number;
};

export type ContextStats = {
  provider: string;
  model: string;
  /**
   * 模型窗口与自动压缩阈值，由 CLI 的 context_stats 一起报上来。
   * 界面不自己乘 0.9：阈值属于压缩策略，只有一处定义才不会出现「界面说还剩
   * 84k、实际早就压缩过」这种两套算法打架。旧版 CLI 不带这两个字段，界面会
   * 如实显示「窗口未知」。
   */
  contextWindow?: number;
  autoCompactLimit?: number;
  inputTokens: number;
  outputTokens: number;
  providerCacheReported: boolean;
  cacheReadTokens: number;
  cacheCreationTokens: number;
  predictedPromptCacheRate: number | null;
  categories: ContextCategoryTokens;
  localCache: {
    totalHits: number;
    totalMisses: number;
    totalLookups: number;
    hitRate: number | null;
    buckets: LocalCacheBucket[];
  };
};

export type AgentEvent = {
  type: string;
  [key: string]: unknown;
};

export type WorkStage = 'discover' | 'research' | 'route' | 'execute' | 'verify';

/**
 * One structured decision in the tool-failure recovery chain. The original
 * error remains on tool_result; these fields explain the route decision that
 * followed it so the desktop can show recovery without parsing prose.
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
  stage?: WorkStage;
};

export type ToolChatItem = {
  cancelled?: boolean;
  /** Ended without tool_result/thinking_end; a non-running status does not imply success. */
  incomplete?: boolean;
  id: string;
  kind: 'tool';
  /** Provider tool-call identity used to keep concurrent same-name calls separate. */
  toolCallId?: string;
  status: 'running' | 'done' | 'failed';
  tool: string;
  /** Workflow stage inferred from or emitted with the tool event. */
  stage?: WorkStage;
  input?: unknown;
  output?: string;
  ok?: boolean;
  added?: number;
  removed?: number;
  /** Wall-clock timestamp when the tool started (ms since epoch) */
  startedAt?: number;
  /** How long the tool took to complete in milliseconds */
  durationMs?: number;
  /** computer_screenshot: PNG as a data URL, rendered inline on the tool card. */
  screenshot?: string;
};

export type ChatItem =
  | { id: string; kind: 'user'; text: string; ts?: number; internalTask?: boolean }
  | { id: string; kind: 'assistant'; text: string }
  // UX-3 fix: dedicated 'error' kind so system errors (API key missing, bridge
  // crash, etc.) render with a distinct error style rather than as AI replies.
  | { id: string; kind: 'error'; text: string }
  // Context compaction divider (Codex "正在压缩上下文" → "上下文已自动压缩").
  // 'running' rows flip to 'done'/'failed' when the follow-up event arrives.
  | { id: string; kind: 'compaction'; phase: 'running' | 'done' | 'failed'; auto: boolean; before?: number; after?: number; reason?: string }
  // A finished code review (CLI /review). The report is ALSO written into the
  // CLI's session history, so it survives a reload; this row is what renders it
  // as findings with click-to-jump while the session is live.
  | { id: string; kind: 'review'; label: string; ok: boolean; error?: string; unparsed?: boolean; findings: ReviewFinding[]; outcome?: 'correct' | 'incorrect' | 'unknown'; explanation?: string; subSessionId?: string; durationMs?: number }
  | ToolChatItem
  | { id: string; kind: 'approval'; requestId: string; tool: string; message: string; input?: unknown; risk?: 'read' | 'write' | 'shell' | 'network'; diff?: PendingDiff; decided?: 'allow_once' | 'allow_session' | 'deny'; autoReason?: string }
  // A single agent working round: the tool steps it ran, the distinct files it
  // changed (with real per-file diff counts and checkpoint ids for undo), plus
  // genuine elapsed time and added/removed totals summed from tool results.
  | {
      id: string;
      kind: 'turn';
      startedAt: number;
      endedAt?: number;
      /** Union of approval/input waits; overlapping requests pause only once. */
      pausedAt?: number;
      pausedMs?: number;
      pendingApprovals?: string[];
      pendingInputs?: string[];
      cancelled?: boolean;
      /** A turn rebuilt from a saved session. Its step timestamps are only the
       *  moments messages were written, so the real working duration is gone;
       *  claiming a number (usually "0 秒") is worse than showing none. */
      elapsedUnknown?: boolean;
      steps: ToolChatItem[];
      files: TurnFileChange[];
      added: number;
      removed: number;
      undo?: 'idle' | 'undoing' | 'undone' | 'failed';
      /** Codex-style per-turn footer: real context/cache numbers stamped from
       *  the latest context_stats snapshot while this turn was running. */
      ctxTokens?: number;
      cacheRate?: number | null;
    };

// One distinct file changed during a turn. `checkpointIds` are the CLI backup
// ids to revert (a file written twice in one turn has multiple).
export type TurnFileChange = { path: string; added: number; removed: number; checkpointIds: string[] };

/**
 * One finding from an AI code review, as the CLI parsed it out of the
 * reviewer's rubric-shaped reply.
 *
 * `priority` is deliberately optional: the reviewer may not state one, and
 * showing "未分级" is honest where defaulting to P2 would invent a severity.
 * Likewise `unparsed` on the review row distinguishes "the reviewer found
 * nothing" from "the reviewer's reply could not be read" — the two look
 * identical if you only count findings.
 */
export type ReviewFinding = {
  title: string;
  body: string;
  /** 0-3 (P0-P3), absent when the reviewer did not state one. */
  priority?: number;
  confidenceScore?: number;
  filePath?: string;
  lineStart?: number;
  lineEnd?: number;
};

export type TaskSummary = {
  title: string;
  expanded: boolean;
};

export type ContextCompactionState = {
  tier: 'passthrough' | 'soft' | 'hard';
  budgetChars: number;
  usedChars: number;
  messagesDropped: number;
  summaryGenerated: boolean;
};

export type TaskBoardStatus = 'draft' | 'active' | 'completed' | 'blocked' | 'cancelled';
export type TaskItemStatus = 'pending' | 'in_progress' | 'done' | 'blocked' | 'cancelled' | 'skipped';
export type TaskVerificationAttempt = {
  id: string;
  phase: 'initial' | 'repair';
  status: 'running' | 'passed' | 'failed' | 'skipped' | 'cancelled' | 'incomplete';
  startedAt: string;
  finishedAt?: string;
  summary: string;
  results: Array<{
    name: 'typecheck' | 'test' | 'build' | 'configuration';
    command: string;
    status: 'running' | 'passed' | 'failed' | 'skipped' | 'cancelled';
    exitCode?: number | null;
    durationMs: number;
    output: string;
    reason?: string;
  }>;
};

export type TaskBoard = {
  error?: string;
  id: string;
  title: string;
  goal: string;
  status: TaskBoardStatus;
  runtimeMode: 'idle' | 'planning' | 'awaiting_confirm' | 'executing' | 'paused';
  activeTaskId?: string;
  /**
   * The plan document the model wrote, in Markdown. Only present when the model
   * genuinely planned the task; boards built from the CLI's step template have
   * no prose body and the card skips the plan section entirely.
   */
  planMarkdown?: string;
  /** Wall-clock ms when this board was first received; drives the goal elapsed timer. */
  startedAt?: number;
  tasks: Array<{
    id: string;
    title: string;
    status: TaskItemStatus;
    dependsOn: string[];
    /**
     * A single acceptance sentence. The CLI declares `acceptance?: string`
     * (cli/src/tasks/types.ts), so this is NOT a list — rendering it as one used
     * to throw inside the card and take the whole app down with it, because the
     * ErrorBoundary wraps the app root.
     */
    acceptance?: string;
    detail?: string;
    /** How the CLI names a finished task's summary. */
    resultSummary?: string;
    verification?: TaskVerificationAttempt[];
    error?: string;
    startedAt?: string;
    finishedAt?: string;
  }>;
};

/**
 * One unit of work as the CLI's supervisor reports it. The CLI aggregates
 * subagents, board tasks, and turns into a single stream so the UI can answer
 * "what is running and is any of it stuck" without joining three event types.
 */
export type SupervisedUnit = {
  id: string;
  kind: 'subagent' | 'task' | 'turn';
  label: string;
  status: 'running' | 'done' | 'failed' | 'cancelled' | 'interrupted';
  parentId?: string;
  /** Segment index when a sub-agent rolled over into a new session (1 = first). */
  segment?: number;
  steps: number;
  startedAt: number;
  updatedAt: number;
  finishedAt?: number;
  error?: string;
  sessionId?: string;
  expert?: string;
};

export type SupervisorSnapshot = {
  units: SupervisedUnit[];
  running: number;
  done: number;
  failed: number;
  steps: number;
  longestRunningMs?: number;
  /** Sub-agent runs this session has produced, and which experts they used. */
  delegated?: number;
  delegatedExperts?: string[];
};

/**
 * A message the user submitted while the agent was busy.
 *
 * Held instead of rejected: a running turn used to make a new submission fail
 * outright ("Agent turn already running"), which lost whatever the user typed.
 * Queueing keeps their place in line and sends it when the turn ends.
 *
 * `files` mirrors `AttachedFile` structurally rather than importing it —
 * lib/ipc.ts reads `window.zcodeDesktop` at module scope, so types.ts must not
 * depend on it.
 */
export type QueuedMessage = {
  id: string;
  sessionId: string;
  text: string;
  files?: Array<{ path: string; name: string; size: number }>;
  createdAt: number;
};

export type WorkLogEntry = {
  id: string;
  ts: number;
  type: 'model' | 'thinking' | 'tool' | 'recovery' | 'info' | 'approval' | 'task' | 'error';
  phase: 'started' | 'running' | 'done' | 'failed' | 'info';  title: string;
  stage?: WorkStage;
  detail?: string;
  tool?: string;
  /** Provider tool-call identity used to update the correct live activity row. */
  toolCallId?: string;
  durationMs?: number;
  data?: unknown;
};

export type AppState = {
  workspaceRoot: string;
  activeView: ActivityView;
  settings: DesktopSettings | null;
  tree: TreeNode[];
  chat: ChatItem[];
  agentStatus: 'offline' | 'starting' | 'ready' | 'running';
  bottomOpen: boolean;
  activeSessionId: string | null;
  /** Latest genuine context/cache snapshot emitted by the running CLI turn. */
  contextStats: ContextStats | null;
  /** Task summary card shown in the top bar. */
  taskSummary: TaskSummary | null;
  /** Context compaction state for visualization. */
  contextCompaction: ContextCompactionState | null;
  /** Right-side preview sidebar state. */
  preview: PreviewState;
  /** Left session sidebar width in CSS pixels. */
  sidebarWidth: number;
  /** Pending file diffs waiting for user accept/reject */
  pendingDiffs: PendingDiff[];
  /** Side chat panel state */
  sideChatOpen: boolean;
  sideChatWidth: number;
  /** Browser panel state */
  browserOpen: boolean;
  browserWidth: number;
  workLog: WorkLogEntry[];
  workPanelOpen: boolean;
  workPhase: 'idle' | 'thinking' | 'exploring' | 'executing' | 'done' | 'failed';
  /** The workflow stage currently being advanced by the foreground turn. */
  activeWorkStage: WorkStage | null;
  taskBoard: TaskBoard | null;
  taskExecutionMode: 'auto' | 'plan';
  /**
   * Aggregate progress across every unit of work in the session, as reported by
   * the CLI supervisor. Null until the first update arrives.
   */
  supervisor: SupervisorSnapshot | null;
  /**
   * Session ids with a turn in flight, including conversations that are not on
   * screen. Each conversation has its own CLI child, so several can work at once.
   */
  runningSessions: string[];
  /**
   * Pending approval count per session id. A background conversation blocked on
   * an approval is invisible otherwise — the user would see a stalled session
   * with no explanation.
   */
  sessionApprovals: Record<string, number>;
  /**
   * Messages waiting for their turn to be sent, in submission order. Each entry
   * names the session it belongs to, so a queue survives switching conversations.
   */
  messageQueue: QueuedMessage[];
  queuePausedSessions?: string[];
  readySessions: string[];
  guardRequests: GuardConfirmation[];
  /** Renderer-owned session views; arrays/objects share the reducer's immutable references. */
  sessionSnapshots: Record<string, SessionRuntimeSnapshot>;
};

export type SessionRuntimeSnapshot = Pick<AppState,
  'chat' | 'agentStatus' | 'contextStats' | 'taskSummary' | 'contextCompaction'
  | 'pendingDiffs' | 'workLog' | 'workPhase' | 'activeWorkStage' | 'taskBoard' | 'supervisor'>;

export type GuardConfirmation = {
  requestId: string;
  sessionId: string;
  title: string;
  question: string;
  options: Array<{ label: string; description?: string }>;
};

// ─── Pending diff types ───────────────────────────────────────────────────────

export type PendingDiff = {
  id: string;
  path: string;
  originalContent: string;
  modifiedContent: string;
  status: 'pending' | 'accepted' | 'rejected';
};

// ─── Preview sidebar types ────────────────────────────────────────────────────

export type PreviewKind = 'image' | 'pdf' | 'docx' | 'xlsx' | 'pptx' | 'doc_unsupported' | 'html' | 'text' | 'web' | 'browser' | 'audio' | 'video' | 'live';

export type PreviewFileDescriptor = {
  absolutePath: string;
  relativePath: string;
  name: string;
  ext: string;
  kind: PreviewKind;
  size: number;
  token: string;
  source?: 'picked' | 'artifact';
};

export type ProjectDescriptor = {
  absolutePath: string;
  relativePath: string;
  name: string;
  framework: string;
  pkgManager: string;
  lockfile: string | null;
  hasNodeModules: boolean;
  scripts: Record<string, string>;
  recommendedScript: string | null;
  staticEntry: string | null;
  needsInstall: boolean;
  token: string;
};

export type PreviewTab = {
  id: string;
  title: string;
  kind: PreviewKind;
  descriptor: PreviewFileDescriptor | ProjectDescriptor;
  sessionId?: string;
  liveBrowser?: { sessionId: string; browserId: string; workspaceRoot: string };
  liveClosed?: boolean;
  webUrl?: string;
  currentUrl?: string;
  nativePage?: 'waiting' | 'retry' | 'error' | 'crashed' | 'stopped' | null;
  retryAttempt?: number;
  retryDelay?: number;
  pageColors?: { top: string; bottom: string } | null;
  favicon?: string | null;
  /** Allowed port for navigation policy */
  allowedPort?: number;
  status: 'loading' | 'ready' | 'error' | 'installing' | 'starting';
  error?: string;
  runtimeAction?: 'static' | 'dev' | 'install';
  zoom: number;
  /** Navigation availability for web previews */
  canGoBack?: boolean;
  canGoForward?: boolean;
  /** Fit-to-width mode for docx/pdf */
  fitWidth: boolean;
  /**
   * Bumped whenever the file changed on disk and the pane should re-render.
   *
   * The panes are plain React components, so a re-render needs a reason. Keying
   * the pane on this (rather than on `descriptor.relativePath`) is what makes an
   * agent's edit to 报表.xlsx actually redraw the open pane — without it the
   * component's effect deps never change and the old bytes stay on screen.
   */
  revision?: number;
};

export type PreviewLayout = 'single' | 'grid';

export type BrowserAnnotation = {
  kind: 'element' | 'region';
  url: string;
  title: string;
  tag: string;
  selector?: string;
  text?: string;
  rect: { x: number; y: number; width: number; height: number };
  color?: string;
  font?: string;
};

export type PreviewState = {
  open: boolean;
  width: number;
  tabs: PreviewTab[];
  activeTabId: string | null;
  layout: PreviewLayout;
};

