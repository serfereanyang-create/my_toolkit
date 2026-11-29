import { useEffect, useRef, type Dispatch } from 'react';
import { desktop, type WorkAreaPresentation } from './ipc';
import type { AppAction } from './state';
import { presentationTab } from './workArea';
import { appNotice } from '../components/ToastLayer';

export function useWorkArea(workspaceRoot: string, sessionId: string | null, dispatch: Dispatch<AppAction>) {
  const current = useRef({ workspaceRoot, sessionId });
  current.current = { workspaceRoot, sessionId };
  const pending = useRef(new Map<string, WorkAreaPresentation[]>());
  const lastOrder = useRef(0);
  const tabOrders = useRef(new Map<string, number>());
  function display(event: WorkAreaPresentation) {
    if (event.kind === 'browser-closed' && event.browserId) { dispatch({ type: 'preview/browserClosed', sessionId: event.sessionId, browserId: event.browserId }); return; }
    const tab = presentationTab(event);
    if (!tab) return;
    if (event.order < (tabOrders.current.get(tab.id) ?? -1)) return;
    tabOrders.current.set(tab.id, event.order);
    const reveal = event.order >= lastOrder.current && event.reveal !== false;
    if (event.reveal !== false) lastOrder.current = Math.max(lastOrder.current, event.order);
    dispatch({ type: 'preview/present', tab, reveal });
  }
  useEffect(() => {
    if (typeof desktop.preview.onPresentation !== 'function') return;
    return desktop.preview.onPresentation(event => {
      if (event.workspaceRoot.replace(/\\/g, '/').toLowerCase() !== current.current.workspaceRoot.replace(/\\/g, '/').toLowerCase()) return;
      // A fresh conversation intentionally has no preview owner. Do not queue
      // a late presentation from the conversation that was just left: that
      // async recovery callback would otherwise repopulate the new chat with
      // an old result tab. Selecting the old conversation later performs a
      // durable restore from its history.
      if (!current.current.sessionId) return;
      if (event.sessionId === current.current.sessionId) display(event);
      else {
        const rows = pending.current.get(event.sessionId) || [];
        pending.current.set(event.sessionId, [...rows.slice(-11), event]);
        if (pending.current.size > 32) pending.current.delete(pending.current.keys().next().value!);
      }
    });
  }, [dispatch]);
  useEffect(() => {
    lastOrder.current = 0;
    tabOrders.current.clear();
    if (!sessionId) return;
    const rows = pending.current.get(sessionId) || [];
    pending.current.delete(sessionId);
    for (const event of rows) if (event.workspaceRoot.replace(/\\/g, '/').toLowerCase() === workspaceRoot.replace(/\\/g, '/').toLowerCase()) display(event);
    let cancelled = false;
    if (typeof desktop.preview.restorePresentation === 'function') {
      void desktop.preview.restorePresentation(sessionId).then(result => {
        if (!cancelled && !result.ok) appNotice('上次结果暂时无法打开', [result.error, '文件可能已移动或删除，请恢复文件后重试，或让智能体重新生成。'].filter(Boolean).join('\n'), 'info');
      }).catch(error => {
        if (!cancelled) appNotice('上次结果暂时无法打开', `${error instanceof Error ? error.message : String(error)}\n可以重新选择会话重试，或让智能体重新生成。`, 'info');
      });
    }
    return () => { cancelled = true; };
  }, [workspaceRoot, sessionId, dispatch]);
  useEffect(() => () => { pending.current.clear(); }, [workspaceRoot]);
}
