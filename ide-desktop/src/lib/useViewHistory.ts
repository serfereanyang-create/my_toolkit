import { useCallback, useState, type SetStateAction } from 'react';

/** App views share one navigation history, including functional view updates. */
export function useViewHistory<T>(initial: T) {
  const [history, setHistory] = useState({ entries: [initial], index: 0 });
  const setView = useCallback((next: SetStateAction<T>) => {
    setHistory(current => {
      const previous = current.entries[current.index];
      const value = typeof next === 'function' ? (next as (value: T) => T)(previous) : next;
      if (Object.is(value, previous)) return current;
      const entries = [...current.entries.slice(0, current.index + 1), value];
      return { entries, index: entries.length - 1 };
    });
  }, []);
  const back = useCallback(() => setHistory(current => current.index > 0 ? { ...current, index: current.index - 1 } : current), []);
  const forward = useCallback(() => setHistory(current => current.index < current.entries.length - 1 ? { ...current, index: current.index + 1 } : current), []);
  return { view: history.entries[history.index], setView, back, forward,
    canGoBack: history.index > 0, canGoForward: history.index < history.entries.length - 1 };
}
