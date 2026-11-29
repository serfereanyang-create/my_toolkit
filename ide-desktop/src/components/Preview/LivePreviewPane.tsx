import { useEffect, useRef, useState } from 'react';
import { LoaderCircle, RefreshCw } from 'lucide-react';
import { desktop } from '../../lib/ipc';
import type { PreviewTab } from '../../types';
import { panelFailureText } from '../../lib/runtimeDiagnostics';

type LiveOwner = NonNullable<PreviewTab['liveBrowser']>;
const lastFrames = new Map<string, { image: string; closed: boolean }>();
const cacheKey = (target: LiveOwner) => `${target.workspaceRoot.replace(/\\/g, '/').toLowerCase()}:${target.sessionId}:${target.browserId}`;
function cacheFrame(target: LiveOwner, image: string, closed: boolean) {
  if (image.length > 16 * 1024 * 1024) return;
  const key = cacheKey(target);
  lastFrames.delete(key);
  lastFrames.set(key, { image, closed });
  while (lastFrames.size > 6 || [...lastFrames.values()].reduce((total, frame) => total + frame.image.length, 0) > 16 * 1024 * 1024) lastFrames.delete(lastFrames.keys().next().value!);
}
export function releaseLiveFrame(target: LiveOwner) { lastFrames.delete(cacheKey(target)); }

export function LivePreviewPane({ tab }: { tab: PreviewTab }) {
  const target = tab.liveBrowser;
  const [image, setImage] = useState('');
  const [closed, setClosed] = useState(false);
  const [error, setError] = useState('');
  const [attempt, setAttempt] = useState(0);
  const sequence = useRef(-1);
  useEffect(() => {
    if (!target) return;
    const requestId = crypto.randomUUID();
    let disposed = false;
    sequence.current = -1;
    const cached = lastFrames.get(cacheKey(target));
    setImage(cached?.image || '');
    setClosed(tab.liveClosed === true || cached?.closed === true);
    setError('');
    if (tab.liveClosed || cached?.closed) return;
    const unsubscribe = desktop.preview.onLiveFrame(frame => {
      if (disposed || frame.requestId !== requestId || frame.browserId !== target.browserId || frame.sessionId !== target.sessionId || frame.workspaceRoot.replace(/\\/g, '/').toLowerCase() !== target.workspaceRoot.replace(/\\/g, '/').toLowerCase()) return;
      if (frame.error) {
        cacheFrame(target, lastFrames.get(cacheKey(target))?.image || '', false);
        setClosed(false);
        setError(panelFailureText(frame.error, '画面暂时无法显示，请重新连接。'));
        return;
      }
      if (frame.closed) { cacheFrame(target, lastFrames.get(cacheKey(target))?.image || '', true); setClosed(true); return; }
      if (typeof frame.sequence === 'number' && frame.sequence <= sequence.current) return;
      if (typeof frame.data === 'string' && frame.mediaType === 'image/png' && frame.data.length < 24 * 1024 * 1024) {
        sequence.current = frame.sequence ?? sequence.current + 1;
        const source = `data:image/png;base64,${frame.data}`;
        cacheFrame(target, source, false);
        setImage(source);
        setClosed(false);
        setError('');
      }
    });
    void desktop.preview.watchBrowser({ requestId, ...target }).then(result => { if (!disposed && !result.ok) setError(panelFailureText(result.error, '画面暂时无法显示，请重新连接。')); }).catch(cause => { if (!disposed) setError(panelFailureText(cause, '画面暂时无法显示，请重新连接。')); });
    return () => { disposed = true; unsubscribe(); void desktop.preview.unwatchBrowser(requestId); };
  }, [target?.sessionId, target?.browserId, target?.workspaceRoot, tab.liveClosed, attempt]);
  return <section className="work-area-live" aria-label="操作画面" data-live-browser={target?.browserId} data-live-sequence={sequence.current}>
    <div className="work-area-live-status" role="status"><span className={closed || error ? 'is-finished' : 'is-live'} />{closed ? '操作已结束' : error ? '画面连接中断' : '实时画面'}</div>
    {image ? <img className="work-area-live-image" src={image} alt="智能体当前操作的页面" draggable={false} /> : !error && !closed && <div className="work-area-live-loading"><LoaderCircle size={20} className="spin" /><span>正在连接画面…</span></div>}
    {closed && !image && <div className="work-area-live-loading"><span>应用已结束。让智能体重新打开后可继续查看。</span></div>}
    {error && <div className="work-area-live-recovery" role="status"><span>{error}</span>{!closed && <button type="button" className="btn-secondary" onClick={() => setAttempt(value => value + 1)}><RefreshCw size={14} />重新连接</button>}</div>}
  </section>;
}
