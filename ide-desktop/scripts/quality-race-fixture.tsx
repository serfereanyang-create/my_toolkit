import React, { useState } from 'react';
import { createRoot } from 'react-dom/client';
import '../src/styles.css';
import '../src/workspace-shell.css';

type Panel = 'coverage' | 'performance' | 'refactor' | 'dashboard';
type Inputs = { visible: boolean; file?: string; content: string; startLine: number; endLine: number; workspaceRoot: string };
type QualityResult = { ok: boolean; data?: unknown; output?: string; error?: string };
type HistoryRecord = { schemaVersion: number; tool: string; capturedAt: string; revision?: string; input?: Record<string, unknown>; result?: QualityResult };
type LatestReply = { record?: HistoryRecord | null; error?: string; deferred?: boolean };
type Pending = { resolve: (value: unknown) => void; reject: (reason: Error) => void };
const pending = new Map<number, Pending>();
const pendingLatest = new Map<number, Pending>();
const latestReplies = new Map<string, LatestReply>();

function takePending(operations: Map<number, Pending>, index: number, kind: string): Pending {
  const operation = operations.get(index);
  if (!operation) throw new Error(`Missing pending ${kind} call ${index}`);
  operations.delete(index);
  return operation;
}

function resultData(name: string, marker: string): Record<string, unknown> {
  if (name === 'analyze_complexity') return {
    totalFiles: 1, totalFunctions: 100, averageCyclomatic: 2, averageCognitive: 3,
    distribution: { low: 99, moderate: 1, high: 0, critical: 0 },
    hotspots: [{ name: marker, kind: 'function', line: 1, metrics: { cyclomatic: 2, cognitive: 3, maxNesting: 1, parameters: 1, loc: 10 }, risk: 'moderate' }],
    files: [{ path: `${marker}.ts`, highRiskCount: 0, functions: [] }],
  };
  if (name === 'detect_code_smells') return {
    totalSmells: 1, byType: { 'magic-number': 1 }, bySeverity: { info: 0, minor: 1, major: 0, critical: 0 },
    topSmells: [{ type: 'magic-number', severity: 'minor', message: marker, file: `${marker}.ts`, line: 1, symbol: marker }],
  };
  if (name === 'analyze_dependencies') return {
    totalModules: 100, externalDependencies: 2, circularDependencies: [],
    godModules: [{ module: `${marker}.ts`, dependentCount: 10 }], isolatedModules: [],
  };
  if (name === 'analyze_performance') return { issues: [], algorithmComplexities: {}, memoryLeakRisks: [], optimizationSuggestions: [marker], estimatedScore: 87 };
  if (name === 'analyze_coverage') return { files: [], summary: { totalFiles: 1, totalLines: 10, coveredLines: 5, lineCoverage: 50, totalBranches: 2, coveredBranches: 1, branchCoverage: 50, totalFunctions: 2, coveredFunctions: 1, functionCoverage: 50 }, worstFiles: [{ path: marker, coverage: 50 }], uncoveredFiles: [] };
  return { result: { variableAnalysis: { inputs: [], outputs: [], internal: [] }, isSafe: true, warnings: [], extractedMethod: marker, callSite: marker } };
}
let revisionLabel = 'revision-0';
let revisionAvailable = true;
const revisionPolls = new Map<number, () => void>();
const nativeSetInterval = window.setInterval.bind(window);
const nativeClearInterval = window.clearInterval.bind(window);
let timerId = -1;
window.setInterval = ((handler: TimerHandler, delay?: number, ...args: unknown[]) => {
  if (delay === 5000 && typeof handler === 'function') {
    const id = timerId--;
    revisionPolls.set(id, handler as () => void);
    return id;
  }
  return nativeSetInterval(handler, delay, ...args);
}) as typeof window.setInterval;
window.clearInterval = ((id?: number) => {
  if (id !== undefined && revisionPolls.delete(id)) return;
  nativeClearInterval(id);
}) as typeof window.clearInterval;
const review = {
  calls: [] as Array<{ name: string; input: Record<string, unknown>; revision?: string }>,
  latestCalls: [] as Array<{ name: string }>,
  prompts: [] as string[],
  reset: (_panel: Panel, _latest: Record<string, LatestReply> = {}) => {},
  change: (_patch: Partial<Inputs>) => {},
  changeRevision: (label: string, available = true) => { revisionLabel = label; revisionAvailable = available; },
  pollRevision: () => revisionPolls.forEach(poll => poll()),
  result: (index: number): QualityResult => ({ ok: true, data: resultData(review.calls[index].name, `QUALITY_RESULT_${index}`), output: '' }),
  finish: (index: number, result: QualityResult | boolean = false) => {
    const operation = takePending(pending, index, 'quality');
    if (result === true) operation.reject(new Error(`LATE_FAILURE_${index}`));
    else operation.resolve(typeof result === 'object' ? result : review.result(index));
  },
  reject: (index: number, message = `LATE_FAILURE_${index}`) => takePending(pending, index, 'quality').reject(new Error(message)),
  setLatest: (name: string, record: HistoryRecord | null) => { latestReplies.set(name, { record }); },
  failLatest: (name: string, message = `LATEST_FAILURE_${name}`) => { latestReplies.set(name, { error: message }); },
  deferLatest: (name: string) => { latestReplies.set(name, { deferred: true }); },
  finishLatest: (index: number, record: HistoryRecord | null = null) => takePending(pendingLatest, index, 'latest').resolve(record),
  rejectLatest: (index: number, message = `LATEST_FAILURE_${index}`) => takePending(pendingLatest, index, 'latest').reject(new Error(message)),
};
(window as unknown as { qualityRace: typeof review }).qualityRace = review;
(window as unknown as { zcodeDesktop: unknown }).zcodeDesktop = {
  git: {
    status: async () => ({ ok: true, branch: 'main', staged: [], unstaged: [], untracked: [] }),
    log: async () => ({ ok: true, commits: [{ shortHash: 'fixture' }] }),
  },
  quality: {
    revision: async () => ({ available: revisionAvailable, label: revisionAvailable ? revisionLabel : '', dirtyCount: 1, error: revisionAvailable ? undefined : '变更内容超过版本检查的读取上限' }),
    latest: (name: string) => {
      const index = review.latestCalls.length;
      review.latestCalls.push({ name });
      const reply = latestReplies.get(name);
      if (reply?.deferred) return new Promise((resolve, reject) => { pendingLatest.set(index, { resolve, reject }); });
      if (reply?.error !== undefined) return Promise.reject(new Error(reply.error));
      return Promise.resolve(reply?.record ?? null);
    },
    invoke: (name: string, input: Record<string, unknown>, revision?: string) => new Promise((resolve, reject) => {
      const index = review.calls.length;
      review.calls.push({ name, input, revision });
      pending.set(index, { resolve, reject });
    }),
  },
};

async function mount() {
  const [{ CoveragePanel }, { PerformancePanel }, { RefactorPanel }, { QualityDashboard }] = await Promise.all([
    import('../src/components/CoveragePanel'), import('../src/components/PerformancePanel'), import('../src/components/RefactorPanel'),
    import('../src/components/QualityDashboard'),
  ]);
  const root = createRoot(document.getElementById('root')!);
  let nonce = 0;
  function Harness({ panel }: { panel: Panel }) {
    const [input, setInput] = useState<Inputs>({ visible: true, file: 'src/first.ts', content: 'const original = 1;\nreturn original;', startLine: 1, endLine: 2, workspaceRoot: 'C:/quality-first' });
    review.change = (patch) => setInput(previous => ({ ...previous, ...patch }));
    const onClose = () => setInput(previous => ({ ...previous, visible: false }));
    return <main>
      {panel === 'coverage' && <CoveragePanel visible={input.visible} onClose={onClose} workspaceRoot={input.workspaceRoot} />}
      {panel === 'performance' && <PerformancePanel visible={input.visible} file={input.file} onClose={onClose} workspaceRoot={input.workspaceRoot} />}
      {panel === 'refactor' && <RefactorPanel visible={input.visible} onClose={onClose} workspaceRoot={input.workspaceRoot} selectedCode={input.file ? { file: input.file, content: input.content, startLine: input.startLine, endLine: input.endLine, startColumn: 1 } : undefined} onAskAgent={prompt => review.prompts.push(prompt)} />}
      {panel === 'dashboard' && <QualityDashboard visible={input.visible} onClose={onClose} workspaceRoot={input.workspaceRoot} />}
    </main>;
  }
  review.reset = (panel, latest = {}) => {
    review.calls = [];
    review.latestCalls = [];
    review.prompts = [];
    revisionLabel = 'revision-0';
    revisionAvailable = true;
    pending.clear();
    pendingLatest.clear();
    latestReplies.clear();
    Object.entries(latest).forEach(([name, reply]) => latestReplies.set(name, reply));
    root.render(<Harness key={++nonce} panel={panel} />);
  };
  document.documentElement.dataset.qualityRaceReady = 'true';
}
void mount();
