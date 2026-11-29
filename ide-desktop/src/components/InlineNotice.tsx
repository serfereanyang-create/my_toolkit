import { useEffect, useState } from 'react';
import { X } from 'lucide-react';
import { NOTICE_EVENT } from './ToastLayer';
import { isHiddenAgentError, stripRuntimeDiagnostics } from '../lib/runtimeDiagnostics';

// File/save failures stay in the page flow without a floating toast or modal.
export function InlineNotice() {
  const [notice, setNotice] = useState<{ title: string; body?: string } | null>(null);
  useEffect(() => {
    const onNotice = (event: Event) => {
      const detail = (event as CustomEvent<{ title?: string; body?: string; kind?: string }>).detail;
      if (typeof detail?.title !== 'string' || !detail.title || detail.kind === 'success') return;
      const messages = [detail.title, detail.body].filter((value): value is string => typeof value === 'string' && value.trim().length > 0);
      const message = messages.join('\n');
      if (messages.some((value) => isHiddenAgentError({ type: 'error', message: value })) || isHiddenAgentError({ type: 'error', message })) return;
      const body = typeof detail.body === 'string' ? stripRuntimeDiagnostics(detail.body).trim() : undefined;
      setNotice({ title: detail.title, body: body || undefined });
    };
    window.addEventListener(NOTICE_EVENT, onNotice);
    return () => window.removeEventListener(NOTICE_EVENT, onNotice);
  }, []);
  if (!notice) return null;
  return <div className="inline-notice" role="status">
    <div><strong>{notice.title}</strong>{notice.body && <span>{notice.body}</span>}</div>
    <button type="button" aria-label="收起操作提示" onClick={() => setNotice(null)}><X size={14} /></button>
  </div>;
}
