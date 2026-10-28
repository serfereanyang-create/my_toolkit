/**
 * Shared reporting for fire-and-forget UI actions.
 *
 * Several panels start a write whose result nobody awaits — a context-menu
 * entry, a row button's `void removeSnapshot(...)`. When that write rejects,
 * nothing changes on screen and no message appears: the click looks ignored.
 * This helper gives those call sites one shape: run the body, and if it
 * rejects, hand the reason to the panel's existing error channel.
 */

/** Electron wraps IPC errors as "Error invoking remote method 'x': Error: <msg>". */
export function cleanIpcError(error: unknown): string {
  const raw = error instanceof Error ? error.message : String(error);
  const match = raw.match(/Error invoking remote method '[^']*':\s*(?:Error:\s*)?(.*)$/s);
  return (match ? match[1] : raw).trim() || '未知错误';
}

/**
 * Run one action body and report a rejection as "<label>失败：<reason>".
 * Never rethrows: callers pass an unawaited (`void`) promise, and a rejection
 * escaping from here is exactly the silent failure this exists to prevent.
 */
export async function runActionReported(
  label: string,
  operation: () => Promise<void>,
  report: (message: string) => void,
): Promise<void> {
  try {
    await operation();
  } catch (error) {
    report(`${label}失败：${cleanIpcError(error)}`);
  }
}
