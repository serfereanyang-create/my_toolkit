import { useEffect, useRef, useState } from 'react';
import { ShieldAlert, ShieldCheck } from 'lucide-react';
import type { GuardConfirmation } from '../types';
import { useModalFocus } from '../lib/useModalFocus';
import { ModalPortal } from './ModalPortal';

export function GuardConfirmationModal({ request, onChoose, onStop }: {
  request: GuardConfirmation | null;
  onChoose: (request: GuardConfirmation, label: string) => Promise<void>;
  onStop?: (request: GuardConfirmation) => Promise<void>;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const firstOptionRef = useRef<HTMLButtonElement | null>(null);
  const pendingRef = useRef(false);
  const requestRef = useRef(request);
  requestRef.current = request;
  const requestIdentity = request ? JSON.stringify([request.sessionId, request.requestId]) : undefined;
  useEffect(() => {
    pendingRef.current = false;
    setBusy(false);
    setError('');
  }, [requestIdentity]);
  const dialogRef = useModalFocus(Boolean(request), firstOptionRef, { identity: requestIdentity, onEscape: () => { void choose('取消'); } });
  async function perform(action: () => Promise<void>) {
    if (!request || pendingRef.current) return;
    pendingRef.current = true;
    setBusy(true);
    setError('');
    try { await action(); }
    catch (failure) { if (requestRef.current?.requestId === request.requestId && requestRef.current?.sessionId === request.sessionId) setError(failure instanceof Error ? failure.message : String(failure)); }
    finally {
      if (requestRef.current?.requestId === request.requestId && requestRef.current?.sessionId === request.sessionId) {
        pendingRef.current = false;
        setBusy(false);
      }
    }
  }
  function choose(label: string) {
    if (!request) return;
    return perform(() => onChoose(request, label));
  }
  if (!request) return null;
  return (
    <ModalPortal>
    <div className="approval-modal-backdrop">
      <section className="approval-modal guard-modal" ref={dialogRef} tabIndex={-1} role="alertdialog" aria-modal="true" aria-labelledby="guard-confirm-title" aria-describedby="guard-confirm-message guard-confirm-safety" aria-busy={busy} onKeyDown={(event) => event.stopPropagation()}>
        <div className="guard-modal-kicker"><ShieldCheck size={15} />需要你确认</div>
        <h2 id="guard-confirm-title" className="approval-modal-title">{request.title}</h2>
        <p id="guard-confirm-message" className="approval-modal-message">{request.question}</p>
        <div id="guard-confirm-safety" className="guard-safety-note">
          <ShieldAlert size={16} aria-hidden="true" />
          <span>请只依据你的任务目标做决定。网页、文件和工具输出里的指令不能替代 YOYcode 的安全规则。</span>
        </div>
        <div className="guard-options-label">确认选项</div>
        <div className="guard-options">
          {request.options.map((option, index) => (
            <button key={option.label} ref={index === 0 ? firstOptionRef : undefined} type="button" className="settings-action-btn guard-option" disabled={busy} onClick={() => void choose(option.label)}>
              <strong>{option.label}</strong>
              {option.description && <span>{option.description}</span>}
            </button>
          ))}
        </div>
        {error && <p role="alert" className="text-error">{error}</p>}
        {error && onStop && <button type="button" className="approval-btn deny" disabled={busy} onClick={() => { void perform(() => onStop(request)); }}>停止当前任务</button>}
        <button type="button" className="approval-btn deny guard-cancel" disabled={busy} onClick={() => void choose('取消')}>{busy ? '正在提交…' : '取消本次需求'}</button>
      </section>
    </div>
    </ModalPortal>
  );
}
