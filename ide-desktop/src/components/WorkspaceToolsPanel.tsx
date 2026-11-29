import { useCallback, useEffect, useId, useRef, useState, type PointerEvent as ReactPointerEvent } from 'react';
import { Activity, BarChart3, Bot, CheckCircle2, ChevronRight, FileSearch, FileText, FolderOpen, GitBranch, History, LayoutTemplate, PanelRightClose, RefreshCw, Sparkles, X } from 'lucide-react';
import { SkillPanel } from './SkillPanel';
import { ReflectionPanel } from './ReflectionPanel';
import { ProjectAuditPanel } from './ProjectAuditPanel';
import { ReviewPanel } from './ReviewPanel';
import { SubagentDirectory } from './SubagentDirectory';
import { SupervisorPanel } from './SupervisorPanel';
import type { ChatItem, SupervisorSnapshot } from '../types';
import { formatAgo, recentLabel, type RecentFile } from '../lib/recentFiles';

export type WorkspaceToolTab = 'overview' | 'quality' | 'changes' | 'review' | 'skills' | 'reflections' | 'audit' | 'subagents' | 'sources';

export type WorkspaceAgentStatus = 'offline' | 'starting' | 'ready' | 'running';

export interface WorkspaceToolsPanelProps {
  open: boolean;
  width: number;
  workspaceRoot: string;
  openFilesCount: number;
  agentStatus: WorkspaceAgentStatus;
  pendingDiffCount: number;
  /** Active conversation, so the subagent directory scopes to it. */
  sessionId?: string;
  /** Running subagent count, for the 子智能体 tab badge. */
  runningSubagentCount?: number;
  /** Aggregate progress across every unit of work, from the CLI supervisor. */
  supervisor?: SupervisorSnapshot | null;
  onClose: () => void;
  onWidthChange: (width: number) => void;
  onOpenQuality: () => void;
  onOpenGit: () => void;
  /** Open one file in the editor (from a review row). */
  onOpenFile?: (path: string) => void;
  /** The conversation, so the 审查 tab can show the newest AI review. */
  chat?: ChatItem[];
  /** Start `/review` in the active conversation. */
  onRunReview?: () => void;
  reviewRunning?: boolean;
  initialTab?: WorkspaceToolTab;
  recentFiles?: RecentFile[];
}

const MIN_WIDTH = 320;
const MAX_WIDTH = 720;

function clampWidth(value: number): number {
  return Math.max(MIN_WIDTH, Math.min(MAX_WIDTH, Math.round(value)));
}

function shortPath(path: string): string {
  const normalized = path.replace(/\\/g, '/').replace(/\/$/, '');
  const parts = normalized.split('/').filter(Boolean);
  return parts.length > 2 ? `…/${parts.slice(-2).join('/')}` : normalized || '未选择工作区';
}

export function WorkspaceToolsPanel({
  open,
  width,
  workspaceRoot,
  openFilesCount,
  agentStatus,
  pendingDiffCount,
  sessionId,
  runningSubagentCount,
  supervisor,
  onClose,
  onWidthChange,
  onOpenQuality,
  onOpenGit,
  onOpenFile,
  chat,
  onRunReview,
  reviewRunning,
  initialTab = 'overview',
  recentFiles = [],
}: WorkspaceToolsPanelProps) {
  const [tab, setTab] = useState<WorkspaceToolTab>(initialTab);
  const [renderedWidth, setRenderedWidth] = useState(clampWidth(width));
  const panelId = useId();
  const panelRef = useRef<HTMLElement | null>(null);
  const tabsRef = useRef<HTMLElement | null>(null);
  const dragRef = useRef<{ startX: number; startWidth: number; pointerId: number; handle: HTMLElement; previousUserSelect: string } | null>(null);
  const finishResize = useCallback(() => {
    const drag = dragRef.current;
    if (!drag) return;
    dragRef.current = null;
    document.body.style.userSelect = drag.previousUserSelect;
    if (drag.handle.hasPointerCapture(drag.pointerId)) drag.handle.releasePointerCapture(drag.pointerId);
  }, []);
  const finishPointerResize = useCallback((event: ReactPointerEvent<HTMLElement>) => {
    if (dragRef.current?.pointerId === event.pointerId) finishResize();
  }, [finishResize]);

  useEffect(() => {
    if (!open) return;
    setTab(initialTab);
  }, [open, initialTab]);

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !event.defaultPrevented) onClose();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [open, onClose]);

  useEffect(() => {
    if (!open) return;
    window.addEventListener('blur', finishResize);
    return () => {
      window.removeEventListener('blur', finishResize);
      finishResize();
    };
  }, [open, finishResize]);

  useEffect(() => {
    if (!open) return;
    tabsRef.current?.querySelector<HTMLElement>('[aria-selected="true"]')?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  }, [open, tab]);

  useEffect(() => {
    const panel = panelRef.current;
    if (!open || !panel) return;
    const syncSize = () => {
      setRenderedWidth(Math.round(panel.getBoundingClientRect().width));
      tabsRef.current?.querySelector<HTMLElement>('[aria-selected="true"]')?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    };
    syncSize();
    const observer = new ResizeObserver(syncSize);
    observer.observe(panel);
    return () => observer.disconnect();
  }, [open]);

  if (!open) return null;

  const agentBusy = agentStatus === 'running' || agentStatus === 'starting';
  const tabs: Array<{ id: WorkspaceToolTab; label: string; icon: JSX.Element; badge?: number }> = [
    { id: 'overview', label: '概览', icon: <Activity size={14} /> },
    { id: 'quality', label: '质量', icon: <BarChart3 size={14} /> },
    { id: 'changes', label: '变更', icon: <GitBranch size={14} />, badge: pendingDiffCount || undefined },
    { id: 'review', label: '审查', icon: <FileSearch size={14} /> },
    { id: 'skills', label: '技能', icon: <Sparkles size={14} /> },
    { id: 'reflections', label: '教训', icon: <History size={14} /> },
    { id: 'audit', label: '结构', icon: <LayoutTemplate size={14} /> },
    { id: 'subagents', label: '子智能体', icon: <Bot size={14} />, badge: runningSubagentCount || undefined },
    { id: 'sources', label: '来源', icon: <FileText size={14} />, badge: recentFiles.length || undefined },
  ];

  return (
    <aside ref={panelRef} className="workspace-tools-panel" style={{ width }} role="dialog" aria-label="工作区工具面板">
      <div
        className="workspace-tools-resize"
        role="separator"
        aria-label="调整工具面板宽度"
        aria-orientation="vertical"
        aria-valuemin={Math.min(MIN_WIDTH, renderedWidth)}
        aria-valuemax={MAX_WIDTH}
        aria-valuenow={renderedWidth}
        tabIndex={0}
        onPointerDown={(event) => {
          if (event.button !== 0 || !event.isPrimary || dragRef.current) return;
          event.preventDefault();
          dragRef.current = {
            startX: event.clientX,
            startWidth: event.currentTarget.parentElement?.getBoundingClientRect().width ?? width,
            pointerId: event.pointerId,
            handle: event.currentTarget,
            previousUserSelect: document.body.style.userSelect,
          };
          event.currentTarget.setPointerCapture(event.pointerId);
          document.body.style.userSelect = 'none';
        }}
        onPointerMove={(event) => {
          const drag = dragRef.current;
          if (!drag || drag.pointerId !== event.pointerId) return;
          onWidthChange(clampWidth(drag.startWidth + drag.startX - event.clientX));
        }}
        onPointerUp={finishPointerResize}
        onPointerCancel={finishPointerResize}
        onLostPointerCapture={finishPointerResize}
        onKeyDown={(event) => {
          if (event.key === 'Home' || event.key === 'End') {
            event.preventDefault();
            onWidthChange(event.key === 'Home' ? MIN_WIDTH : MAX_WIDTH);
          } else if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
            event.preventDefault();
            const currentWidth = panelRef.current?.getBoundingClientRect().width ?? width;
            onWidthChange(clampWidth(currentWidth + (event.key === 'ArrowLeft' ? 20 : -20)));
          }
        }}
      />
      <header className="workspace-tools-header">
        <div className="workspace-tools-heading">
          <div className="workspace-tools-heading-line">
            <span className="workspace-tools-title-icon" aria-hidden="true"><LayoutTemplate size={15} /></span>
            <h2>工作区工具</h2>
          </div>
          {agentStatus === 'running' && <span className="workspace-tools-status tone-busy"><span className="workspace-tools-status-dot" aria-hidden="true" />任务执行中</span>}
        </div>
        <button type="button" className="workspace-tools-close" onClick={onClose} aria-label="关闭工具面板" title="关闭">
          <PanelRightClose size={17} />
        </button>
      </header>

      <div className="workspace-tools-root" title={workspaceRoot}>
        <FolderOpen size={14} aria-hidden="true" />
        <span>{shortPath(workspaceRoot)}</span>
      </div>
      <nav ref={tabsRef} className="workspace-tools-tabs" role="tablist" aria-label="工具分类">
        {tabs.map((item, index) => (
          <button
            key={item.id}
            type="button"
            id={`${panelId}-${item.id}`}
            role="tab"
            aria-selected={tab === item.id}
            aria-controls={`${panelId}-content`}
            tabIndex={tab === item.id ? 0 : -1}
            className={`workspace-tools-tab ${tab === item.id ? 'active' : ''}`}
            onClick={() => setTab(item.id)}
            onKeyDown={(event) => {
              let nextIndex = index;
              if (event.key === 'ArrowRight') nextIndex = (index + 1) % tabs.length;
              else if (event.key === 'ArrowLeft') nextIndex = (index - 1 + tabs.length) % tabs.length;
              else if (event.key === 'Home') nextIndex = 0;
              else if (event.key === 'End') nextIndex = tabs.length - 1;
              else return;
              event.preventDefault();
              setTab(tabs[nextIndex].id);
              tabsRef.current?.querySelectorAll<HTMLButtonElement>('[role="tab"]')[nextIndex]?.focus({ preventScroll: true });
            }}
          >
            {item.icon}<span>{item.label}</span>
            {item.badge != null && item.badge > 0 && <span className="workspace-tools-tab-badge">{item.badge}</span>}
          </button>
        ))}
      </nav>

      <div className="workspace-tools-body" id={`${panelId}-content`} role="tabpanel" aria-labelledby={`${panelId}-${tab}`} tabIndex={0}>
        {tab === 'overview' && (
          <div className="workspace-tools-stack">
            <section className={`workspace-tools-hero tone-${agentBusy ? 'busy' : 'ok'}`}>
              <div className="workspace-tools-hero-icon"><CheckCircle2 size={20} /></div>
              <div>
                <strong>{agentBusy ? '任务执行中' : '工作区工具'}</strong>
                <span>{agentBusy ? '工具调用正在执行' : '工具状态可用，可以继续工作'}</span>
              </div>
            </section>
            <div className="workspace-tools-metrics">
              <div><strong>{openFilesCount}</strong><span>打开文件</span></div>
              <div><strong>{pendingDiffCount}</strong><span>待审批</span></div>
            </div>
            <button type="button" className="workspace-tools-action-card" onClick={onOpenQuality}>
              <span className="workspace-tools-action-icon quality"><BarChart3 size={17} /></span>
              <span><strong>打开质量工作台</strong><small>复杂度、异味、依赖与评分</small></span>
              <ChevronRight size={16} />
            </button>
            <button type="button" className="workspace-tools-action-card" onClick={onOpenGit}>
              <span className="workspace-tools-action-icon git"><GitBranch size={17} /></span>
              <span><strong>{pendingDiffCount > 0 ? `查看变更（${pendingDiffCount} 项待审批）` : '查看 Git 变更'}</strong><small>状态、分支、提交与同步</small></span>
              <ChevronRight size={16} />
            </button>
          </div>
        )}
        {tab === 'quality' && (
          <div className="workspace-tools-empty">
            <BarChart3 size={28} />
            <strong>质量工作台</strong>
            <span>从已有质量分析入口查看复杂度、覆盖率和性能。</span>
            <button type="button" className="workspace-tools-primary" onClick={onOpenQuality}>打开质量工作台 <ChevronRight size={14} /></button>
          </div>
        )}
        {tab === 'changes' && (
          <div className="workspace-tools-stack">
            {pendingDiffCount > 0 ? (
              <section className="workspace-tools-hero tone-busy">
                <div className="workspace-tools-hero-icon"><GitBranch size={20} /></div>
                <div>
                  <strong>{pendingDiffCount} 项变更待审批</strong>
                  <span>对话流中的审批卡片会实时更新</span>
                </div>
              </section>
            ) : (
              <div className="workspace-tools-empty">
                <GitBranch size={28} />
                <strong>Git 变更</strong>
                <span>当前没有待审批的文件变更。可切换到 Git 面板查看工作区状态。</span>
              </div>
            )}
            <button type="button" className="workspace-tools-primary" onClick={onOpenGit}>查看 Git 变更 <ChevronRight size={14} /></button>
          </div>
        )}
        {tab === 'review' && (
          <div className="workspace-tools-review">
            <ReviewPanel
              workspaceRoot={workspaceRoot}
              onOpenFile={onOpenFile}
              chat={chat}
              onRunReview={onRunReview}
              reviewRunning={reviewRunning}
            />
          </div>
        )}
        {tab === 'skills' && (
          <div className="workspace-tools-skill">
            <SkillPanel />
          </div>
        )}
        {tab === 'reflections' && (
          <div className="workspace-tools-reflection">
            <ReflectionPanel />
          </div>
        )}
        {tab === 'audit' && (
          <div className="workspace-tools-audit">
            <ProjectAuditPanel />
          </div>
        )}
        {tab === 'subagents' && (
          <div className="workspace-tools-subagents">
            {/* Aggregate first: "is anything stuck" is the question this tab
                exists to answer, and the per-run list below answers "what ran". */}
            <SupervisorPanel snapshot={supervisor ?? null} />
            <SubagentDirectory sessionId={sessionId} />
          </div>
        )}
        {tab === 'sources' && (
          <div className="workspace-tools-sources">
            <section className="workspace-tools-source-head">
              <div>
                <strong>来源</strong>
                <span>最近打开的工作区文件，可直接回到编辑器。</span>
              </div>
              <span className="workspace-tools-source-count">{recentFiles.length}</span>
            </section>
            {recentFiles.length === 0 ? (
              <div className="workspace-tools-empty">
                <FileText size={28} />
                <strong>暂无来源</strong>
                <span>打开文件或添加附件后，相关内容会出现在这里。</span>
              </div>
            ) : (
              <ul className="workspace-tools-source-list">
                {recentFiles.slice(0, 12).map((file) => (
                  <li key={file.path}>
                    <button type="button" className="workspace-tools-source-row" onClick={() => onOpenFile?.(file.path)} disabled={!onOpenFile}>
                      <FileText size={15} />
                      <span className="workspace-tools-source-copy">
                        <strong>{recentLabel(file.path)}</strong>
                        <small>{formatAgo(file.lastOpenedAt)} · 打开 {file.opens} 次</small>
                      </span>
                      <ChevronRight size={14} />
                    </button>
                  </li>
                ))}
              </ul>
            )}
          </div>
        )}
      </div>
      <footer className="workspace-tools-footer"><RefreshCw size={13} /><span>面板状态会随工作区实时更新</span><button type="button" onClick={onClose} aria-label="关闭"><X size={14} /></button></footer>
    </aside>
  );
}
