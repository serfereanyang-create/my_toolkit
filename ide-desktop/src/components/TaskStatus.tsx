import { useEffect, useRef, useState, type CSSProperties } from 'react';
import type { AppState } from '../types';
import type { AppAction } from '../lib/state';
import { formatCompactDuration, taskOutputStatus } from '../lib/outputProgress';

export function TaskStatus({ state, dispatch, onCancel }: { state: AppState; dispatch: React.Dispatch<AppAction>; onCancel?: () => void }) {
  const status = taskOutputStatus(state);
  const [, tick] = useState(0);
  const [motionOffset] = useState(() => `-${Date.now() % 2000}ms`);
  const streamClock = useRef<{ turnId: string; at: number } | null>(null);
  if (status?.streamingChars && streamClock.current?.turnId !== status.turnId) streamClock.current = { turnId: status.turnId, at: Date.now() };
  if (!status?.streamingChars) streamClock.current = null;
  const active = !!status && !status.paused;
  useEffect(() => { if (!active) return; const timer = setInterval(() => tick(value => value + 1), 1000); return () => clearInterval(timer); }, [active]);
  if (!status) return null;
  const seconds = streamClock.current ? Math.max(.4, (Date.now() - streamClock.current.at) / 1000) : 0;
  const rate = seconds ? Math.round(status.streamingChars / seconds) : 0;
  return <div className="task-status-wrap"><section className={`task-status${status.paused ? ' paused' : ''}`} style={{ '--task-motion-offset': motionOffset } as CSSProperties} aria-label="当前任务进度">
    <div className="task-status-head">
      <button type="button" className="task-status-summary" onClick={() => dispatch({ type: 'work/toggle' })} title="查看工作详情">
        <span className="task-status-dot" aria-hidden="true">•</span>
        <span className="task-status-title" role="status">{status.title}</span>
        <span className="task-status-time" aria-live="off">{formatCompactDuration(status.elapsedMs)}</span>
        {status.streamingChars > 0 && <span className="workflow-progress-stream">生成中 {status.streamingChars} 字{rate ? ` · ${rate} 字/秒` : ''}</span>}
      </button>
      {onCancel && <button type="button" className="task-status-stop" onClick={onCancel} aria-label="停止当前轮次"><kbd>Esc</kbd> 停止</button>}
    </div>
    <div className="task-status-details" title={status.details.join('\n')}>{status.details.slice(0, 3).map(detail => `└ ${detail}`).join('\n')}</div>
  </section></div>;
}
