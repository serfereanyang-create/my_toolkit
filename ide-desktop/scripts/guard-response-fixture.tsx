import { useState } from 'react';
import { createRoot } from 'react-dom/client';
import { flushSync } from 'react-dom';
import { GuardConfirmationModal } from '../src/components/GuardConfirmationModal';
import { submitGuardResponse } from '../src/lib/guardResponse';
import type { GuardConfirmation } from '../src/types';
import '../src/styles.css';
import '../src/workspace-shell.css';

type GuardReply = Awaited<ReturnType<Parameters<typeof submitGuardResponse>[2]['respond']>>;
type GuardCall = { index: number; requestId: string; label: string; sessionId: string };
type Pending = { resolve: (reply: GuardReply) => void; reject: (error: Error) => void };

const pending = new Map<number, Pending>();
let currentRequest: GuardConfirmation | null = null;

function takePending(index: number): Pending {
  const operation = pending.get(index);
  if (!operation) throw new Error(`Missing pending guard response ${index}`);
  pending.delete(index);
  return operation;
}

const review = {
  calls: [] as GuardCall[],
  decisions: [] as string[],
  decisionContexts: [] as Array<{ requestId: string; sessionId: string }>,
  reset: (_request: GuardConfirmation) => {},
  replace: (_request: GuardConfirmation | null) => {},
  finish(index: number, reply: GuardReply) {
    takePending(index).resolve(reply);
  },
  reject(index: number, reason: string) {
    takePending(index).reject(new Error(reason));
  },
  snapshot() {
    return {
      request: currentRequest,
      calls: review.calls.map(call => ({ ...call })),
      decisions: [...review.decisions],
      decisionContexts: review.decisionContexts.map(context => ({ ...context })),
      pending: [...pending.keys()],
    };
  },
};

function respond(requestId: string, label: string, sessionId: string): Promise<GuardReply> {
  const index = review.calls.length;
  review.calls.push({ index, requestId, label, sessionId });
  return new Promise((resolve, reject) => pending.set(index, { resolve, reject }));
}

function Harness({ initial }: { initial: GuardConfirmation }) {
  const [request, setRequest] = useState<GuardConfirmation | null>(initial);
  currentRequest = request;
  review.replace = next => flushSync(() => setRequest(next));
  return (
    <main tabIndex={-1}>
      <p>GuardConfirmationModal + production submitGuardResponse + controlled responses</p>
      <output id="guard-fixture-request">{request?.requestId ?? 'none'}</output>
      <GuardConfirmationModal
        request={request}
        onChoose={(chosenRequest, label) => submitGuardResponse(chosenRequest, label, {
          respond,
          decide(requestId) {
            review.decisions.push(requestId);
            review.decisionContexts.push({ requestId, sessionId: chosenRequest.sessionId });
            setRequest(previous => previous?.requestId === requestId && previous.sessionId === chosenRequest.sessionId ? null : previous);
          },
        })}
      />
    </main>
  );
}

const root = createRoot(document.getElementById('root')!);
review.reset = request => {
  flushSync(() => root.render(null));
  for (const operation of pending.values()) operation.reject(new Error('Guard fixture reset'));
  pending.clear();
  review.calls.length = 0;
  review.decisions.length = 0;
  review.decisionContexts.length = 0;
  flushSync(() => root.render(<Harness initial={request} />));
};

declare global {
  interface Window {
    guardResponseReview: typeof review;
  }
}

window.guardResponseReview = review;
document.documentElement.dataset.guardResponseReady = 'true';
