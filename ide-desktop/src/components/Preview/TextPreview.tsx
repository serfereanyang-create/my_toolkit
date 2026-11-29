import { useEffect, useState } from 'react';
import { desktop } from '../../lib/ipc';
import type { PreviewFileDescriptor, PreviewTab } from '../../types';

export function TextPreview({ tab }: { tab: PreviewTab }) {
  const descriptor = tab.descriptor as PreviewFileDescriptor;
  const [view, setView] = useState<{ path: string; content?: string; error?: string }>({ path: '' });
  useEffect(() => {
    let stale = false;
    setView({ path: descriptor.absolutePath });
    void desktop.editor.readFile(descriptor.absolutePath).then(result => {
      if (!stale) setView({ path: descriptor.absolutePath, ...(result.ok ? { content: result.content ?? '' } : { error: result.error || '无法读取文件' }) });
    }).catch(error => { if (!stale) setView({ path: descriptor.absolutePath, error: error instanceof Error ? error.message : String(error) }); });
    return () => { stale = true; };
  }, [descriptor.absolutePath, tab.revision]);
  if (view.path !== descriptor.absolutePath || view.content === undefined && !view.error) return <p className="preview-spinner" role="status">正在读取文件…</p>;
  if (view.error) return <p className="preview-error" role="alert">{view.error}</p>;
  return <pre className="task-text-preview" aria-label={`文件内容：${descriptor.name}`}>{view.content}</pre>;
}
