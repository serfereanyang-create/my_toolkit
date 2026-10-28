import { useEffect, useRef, useState } from 'react';

type AnalysisRequest = { sequence: number };

export function useAnalysisRequest(scope: string, active: boolean) {
  const identity = JSON.stringify([scope, active]);
  const currentIdentity = useRef(identity);
  const sequence = useRef(0);
  const pending = useRef<AnalysisRequest | null>(null);
  const [pendingSequence, setPendingSequence] = useState<number | null>(null);

  if (currentIdentity.current !== identity) {
    currentIdentity.current = identity;
    pending.current = null;
  }

  useEffect(() => () => { pending.current = null; }, []);

  function begin(): AnalysisRequest | null {
    if (!active || pending.current) return null;
    const request = { sequence: ++sequence.current };
    pending.current = request;
    setPendingSequence(request.sequence);
    return request;
  }

  const isCurrent = (request: AnalysisRequest) => pending.current === request;
  function finish(request: AnalysisRequest) {
    if (!isCurrent(request)) return;
    pending.current = null;
    setPendingSequence(null);
  }

  return { begin, isCurrent, finish, loading: active && pending.current !== null && pending.current.sequence === pendingSequence };
}
