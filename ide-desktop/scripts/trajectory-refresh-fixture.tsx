import { useState } from 'react';
import { flushSync } from 'react-dom';
import { createRoot } from 'react-dom/client';
import type { TrajectoryRecord } from '../src/lib/ipc';
import '../src/styles.css';

type Reply = { ok: boolean; records?: TrajectoryRecord[]; error?: string };
type Call = {
  index: number;
  sessionId: string;
  startedAt: number;
  completedAt?: number;
  state: 'pending' | 'fulfilled' | 'rejected';
};
type Pending = { resolve: (reply: Reply) => void; reject: (failure: Error) => void };
const pending = new Map<number, Pending>();
const storedRecords = new Map<string, string[]>();
let hostMutations = 0;

function record(marker: string, index: number): TrajectoryRecord {
  return {
    requestId: `request-${marker}`,
    turnId: `turn-${marker}`,
    step: index + 1,
    startedAt: '2026-10-29T08:00:00.000Z',
    completedAt: '2026-10-29T08:00:01.640Z',
    durationMs: 1640,
    ok: true,
    model: marker,
    provider: 'trajectory-refresh-fixture',
    requestMessageCount: 3,
    requestTail: [{ role: 'user', content: `PROMPT_${marker}` }],
    responseText: `REPLY_${marker}`,
    toolNames: ['read_file'],
    promptChars: 2400,
    usage: { inputTokens: 480, outputTokens: 64 },
    streamMetrics: {
      transport: 'sse',
      durationMs: 1640,
      timeToFirstEventMs: 70,
      timeToFirstOutputMs: 120,
      eventCount: 8,
      outputDeltaCount: 6,
      outputChars: 96,
      interEventP50Ms: 37,
      interEventP95Ms: 83,
      maxInterEventMs: 110,
    },
  };
}

function takePending(index: number, state: 'fulfilled' | 'rejected'): Pending {
  const operation = pending.get(index);
  if (!operation) throw new Error(`Missing pending trajectory request ${index}`);
  pending.delete(index);
  review.calls[index].completedAt = performance.now();
  review.calls[index].state = state;
  return operation;
}

const review = {
  scenario: '',
  calls: [] as Call[],
  errors: [] as Array<{ scenario: string; kind: string; message: string }>,
  maxConcurrentBySession: {} as Record<string, number>,
  reset: (_sessionId: string | null, _scenario: string) => {},
  seed: (sessionId: string, markers: string[]) => storedRecords.set(sessionId, markers),
  finish: (index: number, markers?: string[]) => {
    const call = review.calls[index];
    if (!call) throw new Error(`Missing trajectory call ${index}`);
    const values = markers ?? storedRecords.get(call.sessionId) ?? [];
    takePending(index, 'fulfilled').resolve({ ok: true, records: values.map(record) });
  },
  reject: (index: number, message: string) => takePending(index, 'rejected').reject(new Error(message)),
  snapshot: () => {
    const host = document.getElementById('trajectory-host');
    const panel = host?.querySelector('.trajectory-panel');
    const button = panel?.querySelector<HTMLButtonElement>('button[aria-label="刷新模型轨迹"]');
    return {
      selectedSession: host?.dataset.sessionId ?? null,
      mounted: host?.dataset.mounted === 'true',
      panelExists: Boolean(panel),
      rowModels: Array.from(panel?.querySelectorAll('.traj-model') ?? [], element => element.textContent),
      rowText: Array.from(panel?.querySelectorAll('.traj-row') ?? [], element => element.textContent),
      summary: panel?.querySelector('.trajectory-summary')?.textContent ?? '',
      recordCount: Number(panel?.querySelector('.trajectory-summary strong')?.textContent ?? 0),
      text: panel?.textContent ?? '',
      error: panel?.querySelector('[role="alert"]')?.textContent ?? '',
      busy: button?.disabled ?? null,
      ariaBusy: button?.getAttribute('aria-busy') ?? null,
      hostHtml: host?.innerHTML ?? '',
      hostMutations,
      pending: Array.from(pending.keys()),
      calls: review.calls.map(call => ({ ...call })),
      maxConcurrentBySession: { ...review.maxConcurrentBySession },
      errors: review.errors.map(error => ({ ...error })),
    };
  },
};

(window as unknown as { trajectoryRefreshReview: typeof review }).trajectoryRefreshReview = review;
(window as unknown as { zcodeDesktop: unknown }).zcodeDesktop = {
  sessions: {
    trajectory: (sessionId: string): Promise<Reply> => new Promise((resolve, reject) => {
      const index = review.calls.length;
      review.calls.push({ index, sessionId, startedAt: performance.now(), state: 'pending' });
      pending.set(index, { resolve, reject });
      const concurrent = review.calls.filter(call => call.sessionId === sessionId && call.state === 'pending').length;
      review.maxConcurrentBySession[sessionId] = Math.max(review.maxConcurrentBySession[sessionId] ?? 0, concurrent);
    }),
  },
};

window.addEventListener('error', event => {
  review.errors.push({ scenario: review.scenario, kind: 'error', message: event.message });
});
window.addEventListener('unhandledrejection', event => {
  const message = event.reason instanceof Error ? event.reason.message : String(event.reason);
  review.errors.push({ scenario: review.scenario, kind: 'unhandledrejection', message });
  event.preventDefault();
});

async function mount() {
  const { ModelTrajectoryPanel } = await import('../src/components/ModelTrajectoryPanel');
  const container = document.getElementById('root');
  if (!container) throw new Error('Missing trajectory fixture root');
  const root = createRoot(container);
  let generation = 0;
  const observer = new MutationObserver(changes => {
    for (const change of changes) {
      const element = change.target instanceof Element ? change.target : change.target.parentElement;
      if (element?.closest('#trajectory-host')) hostMutations += 1;
    }
  });
  observer.observe(container, { childList: true, characterData: true, attributes: true, subtree: true });

  function Harness({ initialSession }: { initialSession: string | null }) {
    const [sessionId, setSessionId] = useState<string | undefined>(initialSession ?? undefined);
    const [mounted, setMounted] = useState(true);
    const select = (next: string | undefined) => flushSync(() => setSessionId(next));
    return <main>
      <nav aria-label="轨迹回归控制">
        <button id="select-session-a" onClick={() => select('session-A')}>会话 A</button>
        <button id="select-session-b" onClick={() => select('session-B')}>会话 B</button>
        <button id="clear-session" onClick={() => select(undefined)}>清空选择</button>
        <button id="unmount-panel" onClick={() => flushSync(() => setMounted(false))}>卸载面板</button>
        <button id="mount-panel" onClick={() => flushSync(() => setMounted(true))}>挂载面板</button>
      </nav>
      <section id="trajectory-host" data-session-id={sessionId ?? ''} data-mounted={String(mounted)}>
        {mounted ? <ModelTrajectoryPanel sessionId={sessionId} /> : <span data-testid="unmounted">面板已卸载</span>}
      </section>
    </main>;
  }

  review.reset = (sessionId, scenario) => {
    flushSync(() => root.render(null));
    observer.takeRecords();
    pending.clear();
    storedRecords.clear();
    review.calls = [];
    review.maxConcurrentBySession = {};
    review.scenario = scenario;
    hostMutations = 0;
    flushSync(() => root.render(<Harness key={++generation} initialSession={sessionId} />));
  };
  document.documentElement.dataset.trajectoryRefreshReady = 'true';
}

void mount().catch(failure => {
  document.documentElement.dataset.trajectoryRefreshError = failure instanceof Error ? failure.message : String(failure);
  throw failure;
});
