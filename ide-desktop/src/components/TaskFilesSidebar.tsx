import { FileEdit, FileText, LocateFixed } from 'lucide-react';
import type { CurrentTaskFiles, TaskFile } from '../lib/taskFiles';
import { taskFileSummary } from '../lib/taskFiles';

export function TaskFilesSidebar({ task, onOpen }: { task: CurrentTaskFiles | null; onOpen: (file: TaskFile) => void }) {
  if (!task || task.files.length === 0) return null;
  const summary = taskFileSummary(task.files);
  const heading = summary.editedCount > 0 ? `已编辑 ${summary.editedCount} 个文件` : `已关联 ${summary.totalCount} 个文件`;
  const details = summary.editedCount > 0
    ? <span className="task-files-sidebar-stats"><b className="task-files-sidebar-added">+{summary.added}</b><b className="task-files-sidebar-removed">-{summary.removed}</b></span>
    : <span className="task-files-sidebar-stats">本次任务</span>;

  return <section className="task-files-sidebar" aria-label="当前任务文件快速定位">
    <header className="task-files-sidebar-header">
      <span className="task-files-sidebar-icon" aria-hidden="true"><FileEdit size={17} /></span>
      <div className="task-files-sidebar-heading">
        <strong>{heading}</strong>
        {details}
      </div>
      <span className={`task-files-sidebar-state${task.running ? ' running' : ''}`}>{task.running ? '运行中' : '已完成'}</span>
    </header>
    <div className="task-files-sidebar-list">
      {task.files.map(file => <button
        type="button"
        className="task-files-sidebar-row"
        key={file.path}
        title={`快速定位：${file.path}`}
        aria-label={`快速定位 ${file.name}`}
        onClick={() => onOpen(file)}
      >
        <FileText size={15} aria-hidden="true" />
        <span className="task-files-sidebar-copy">
          <strong>{file.name}</strong>
          <small>{file.source === 'read' ? '已读取' : file.source === 'changed' ? '已变更' : '已生成'} · {file.path}</small>
        </span>
        {file.added + file.removed > 0 && <span className="task-files-sidebar-diff"><b>+{file.added}</b><b>−{file.removed}</b></span>}
        <LocateFixed size={14} aria-hidden="true" />
      </button>)}
    </div>
  </section>;
}
