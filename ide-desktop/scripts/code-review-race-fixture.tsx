import React, { useState } from 'react';
import { createRoot } from 'react-dom/client';
import { flushSync } from 'react-dom';

type Inputs = { visible: boolean; workspaceRoot?: string; file?: string; code?: string };
type Outcome = 'success' | 'reject' | 'not-ok';
type Reply = { ok: boolean; data?: unknown; output?: string };
type Pending = { resolve: (reply: Reply) => void; reject: (error: Error) => void };

const defaults: Inputs = {
  visible: true,
  workspaceRoot: 'C:/code-review-first',
  file: 'src/first.ts',
  code: 'const first = 1;\nreturn first;',
};
const pending = new Map<number, Pending>();
let currentWorkspaceRoot: string | undefined;
const review = {
  calls: [] as Array<{ name: string; input: Record<string, unknown>; workspaceRoot?: string }>,
  opened: [] as Array<{ path: string; line?: number }>,
  reset: (_patch: Partial<Inputs> = {}) => {},
  change: (_patch: Partial<Inputs>) => {},
  unmount: () => {},
  finish(index: number, outcome: Outcome = 'success') {
    const operation = pending.get(index);
    if (!operation) throw new Error(`Missing pending code review ${index}`);
    pending.delete(index);
    if (outcome === 'reject') {
      operation.reject(new Error(`CODE_REVIEW_FAILURE_${index}`));
      return;
    }
    if (outcome === 'not-ok') {
      operation.resolve({ ok: false, output: `CODE_REVIEW_NOT_OK_${index}` });
      return;
    }
    const marker = `CODE_REVIEW_RESULT_${index}`;
    operation.resolve({
      ok: true,
      data: {
        score: 91,
        summary: marker,
        comments: [{ category: 'correctness', severity: 'warning', line: 7, message: marker }],
        strengths: [],
        improvements: [],
        staticAnalysis: review.calls[index].input.includeStaticAnalysis
          ? { complexity: { averageCyclomatic: 2, averageCognitive: 3, highRiskCount: 0 } }
          : undefined,
      },
      output: '',
    });
  },
};

(window as unknown as { codeReviewRace: typeof review }).codeReviewRace = review;
(window as unknown as { zcodeDesktop: unknown }).zcodeDesktop = {
  quality: {
    invoke(name: string, input: Record<string, unknown>) {
      return new Promise<Reply>((resolve, reject) => {
        const index = review.calls.length;
        review.calls.push({ name, input: JSON.parse(JSON.stringify(input)), workspaceRoot: currentWorkspaceRoot });
        pending.set(index, { resolve, reject });
      });
    },
  },
};

async function mount() {
  const { CodeReviewPanel } = await import('../src/components/CodeReviewPanel');
  const root = createRoot(document.getElementById('root')!);
  let nonce = 0;

  function Harness({ initial }: { initial: Inputs }) {
    const [input, setInput] = useState(initial);
    currentWorkspaceRoot = input.workspaceRoot;
    review.change = patch => flushSync(() => setInput(previous => ({ ...previous, ...patch })));
    return <CodeReviewPanel
      {...input}
      onClose={() => setInput(previous => ({ ...previous, visible: false }))}
      onOpenFile={(path, line) => review.opened.push({ path, line })}
    />;
  }

  review.reset = patch => {
    review.calls = [];
    review.opened = [];
    pending.clear();
    flushSync(() => root.render(<Harness key={++nonce} initial={{ ...defaults, ...patch }} />));
  };
  review.unmount = () => flushSync(() => root.render(null));
  document.documentElement.dataset.codeReviewRaceReady = 'true';
}

void mount().catch(error => console.error(error));
