import { useEffect, useRef, useState } from 'react';
import { Files, FileText, ArrowUpRight, X } from 'lucide-react';
import type { AppState } from '../types';
import { currentTaskFiles, taskFileSummary, type TaskFile } from '../lib/taskFiles';
import { usePopoverFocus } from '../lib/usePopoverFocus';

export function TaskFilesCard({ state, onOpen }: { state: AppState; onOpen: (file: TaskFile) => void }) {
  const task = currentTaskFiles(state);
  const [open, setOpen] = useState(false);
  const anchor = useRef<HTMLDivElement>(null);
  useEffect(() => { setOpen(false); }, [task?.id, state.activeSessionId]);
  useEffect(() => {
    if (!open) return;
    const outside = (event: MouseEvent) => { if (!anchor.current?.contains(event.target as Node)) setOpen(false); };
    document.addEventListener('mousedown', outside);
    return () => document.removeEventListener('mousedown', outside);
  }, [open]);
  if (!task) return null;
  const summary = taskFileSummary(task.files);
  const heading = summary.editedCount > 0 ? `已编辑 ${summary.editedCount} 个文件` : `任务文件 ${summary.totalCount}`;
  return <div className="task-files-anchor" ref={anchor}>
    <button type="button" className="task-files-trigger" aria-label={`当前任务文件：${task.files.length} 个`} aria-expanded={open} onClick={() => setOpen(value => !value)}>
      <Files size={15} /><span>{heading}</span>{task.files.length > 0 && <b>{task.files.length}</b>}
      {summary.editedCount > 0 && <span className="task-files-trigger-diff"><b>+{summary.added}</b><b>−{summary.removed}</b></span>}
    </button>
    {open && <TaskFileList title={task.title} files={task.files} running={task.running} onClose={() => setOpen(false)} onOpen={file => { setOpen(false); onOpen(file); }} />}
  </div>;
}

function TaskFileList({ title, files, running, onClose, onOpen }: {
  title: string; files: TaskFile[]; running: boolean; onClose: () => void; onOpen: (file: TaskFile) => void;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const summary = taskFileSummary(files);
  usePopoverFocus(ref);
  useEffect(() => {
    const key = (event: KeyboardEvent) => { if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); onClose(); } };
    document.addEventListener('keydown', key);
    return () => document.removeEventListener('keydown', key);
  }, [onClose]);
  return <div className="task-files-card" ref={ref} role="dialog" aria-label="当前任务相关文件">
    <div className="task-files-heading"><div><strong>{summary.editedCount > 0 ? `已编辑 ${summary.editedCount} 个文件` : '任务文件'}</strong>{summary.editedCount > 0 && <span className="task-files-heading-stats"><b>+{summary.added}</b><b>−{summary.removed}</b></span>}<span title={title}>{title}</span></div><button type="button" aria-label="关闭任务文件" onClick={onClose}><X size={14} /></button></div>
    {files.length ? <div className="task-files-list">{files.map(file => <button type="button" className="task-file-row" key={file.path} title={file.path} onClick={() => onOpen(file)}>
      <FileText size={17} /><span className="task-file-copy"><strong>{file.name}</strong><small>{file.source === 'read' ? '已读取' : file.source === 'changed' ? '已变更' : '已生成'} · {file.path}</small></span>
      {file.added + file.removed > 0 && <span className="task-file-diff">+{file.added} −{file.removed}</span>}<ArrowUpRight size={13} />
    </button>)}</div> : <p className="task-files-empty">{running ? '任务进行中，读取或生成的文件会显示在这里。' : '这个任务尚无关联文件。'}</p>}
  </div>;
}
