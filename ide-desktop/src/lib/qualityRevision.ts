/**
 * qualityRevision.ts — 质量分析结果的工作区版本戳
 *
 * 使用主进程提供的 Git index 与变更文件内容指纹，面板可见期间
 * 轮询比较；一旦工作区前进（新提交/文件状态变化），结果标记为过期，
 * 由面板展示"重新分析"入口，而不是展示悄悄失效的旧数据。
 */
import { useEffect, useRef, useState } from 'react';
import { desktop } from './ipc';

export type WorkspaceRevision = {
  available: boolean;
  branch?: string;
  head?: string;
  dirtyCount: number;
  /** Stable label stamped onto analysis results. */
  label: string;
  error?: string;
};

export async function getWorkspaceRevision(): Promise<WorkspaceRevision> {
  try { return await desktop.quality.revision(); }
  catch { return { available: false, dirtyCount: 0, label: '', error: '无法读取工作区版本，结果新鲜度尚未确认' }; }
}

export function useQualityRevision(active: boolean) {
  const [current, setCurrent] = useState<WorkspaceRevision | null>(null);
  const [captured, setCaptured] = useState<string | null>(null);
  const [unverified, setUnverified] = useState<string | null>(null);
  const requestVersion = useRef(0);

  useEffect(() => {
    if (!active) return;
    let cancelled = false;
    const poll = () => {
      const version = ++requestVersion.current;
      getWorkspaceRevision()
        .then((rev) => { if (!cancelled && version === requestVersion.current) setCurrent(rev); })
        .catch(() => { /* git unavailable: revision guard disabled */ });
    };
    poll();
    const timer = setInterval(poll, 5000);
    return () => { cancelled = true; requestVersion.current += 1; clearInterval(timer); };
  }, [active]);

  /** Compare the completed workspace with the revision captured before analysis. */
  const capture = async (isCurrent: () => boolean = () => true, analyzedRevision?: WorkspaceRevision): Promise<void> => {
    const version = ++requestVersion.current;
    try {
      const rev = await getWorkspaceRevision();
      if (!isCurrent() || version !== requestVersion.current) return;
      setCurrent(rev);
      const baseline = analyzedRevision ?? rev;
      setCaptured(baseline.available ? baseline.label : null);
      setUnverified(baseline.available ? null : baseline.error || '无法确认本次分析的起始版本，请重新分析');
    } catch {
      if (isCurrent()) setCaptured(null);
    }
  };

  return {
    capture,
    current,
    stale: captured !== null && current?.available === true && current.label !== captured,
    revisionError: current?.available === false ? current.error || '无法确认工作区版本' : unverified,
  };
}
