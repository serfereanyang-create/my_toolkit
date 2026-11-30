import { useEffect, useRef, useState } from 'react';
import { FilePlus, LoaderCircle, MessageSquare, Clock, Settings, Search, HelpCircle, Pin, FolderOpen, Check, X, MoreHorizontal, ChevronDown, LayoutGrid } from 'lucide-react';
import type { AppState, SessionMeta } from '../types';
import { HelpMenu, type HelpAction } from './HelpMenu';
import { ConversationContextMenu, type ConvoAction } from './ConversationContextMenu';
import { TagEditorDialog } from './TagEditorDialog';
import { sessionMatchesTag, tagCloud, tagColorIndex } from '../lib/sessionTags';
import { MAX_SIDEBAR_WIDTH, MIN_SIDEBAR_WIDTH } from '../lib/state';
import './rail-workbench.css';

type MainView = 'newtab' | 'chat' | 'files' | 'search' | 'snippets' | 'bookmarks' | 'history' | 'stats' | 'git' | 'automation' | 'settings' | 'editor' | 'quality' | 'memory';

// ── Rename dialog ─────────────────────────────────────────────────────────────
function RenameDialog({ initialTitle, onConfirm, onCancel }: {
  initialTitle: string;
  onConfirm: (title: string) => void;
  onCancel: () => void;
}) {
  const [value, setValue] = useState(initialTitle);
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    inputRef.current?.select();
  }, []);

  function handleConfirm() {
    const trimmed = value.trim();
    if (trimmed) onConfirm(trimmed);
  }

  return (
    <div className="rename-overlay" onMouseDown={(e) => { if (e.target === e.currentTarget) onCancel(); }}>
      <div className="rename-dialog" role="dialog" aria-modal="true">
        <div className="rename-dialog-head">
          <span>重命名会话</span>
          <button className="rename-close" onClick={onCancel} aria-label="关闭"><X size={15} /></button>
        </div>
        <div className="rename-dialog-body">
          <input
            ref={inputRef}
            className="rename-input"
            value={value}
            onChange={(e) => setValue(e.target.value)}
            onKeyDown={(e) => {
              if (e.nativeEvent.isComposing || e.keyCode === 229) return;
              if (e.key === 'Enter') { e.preventDefault(); handleConfirm(); }
              if (e.key === 'Escape') { e.preventDefault(); onCancel(); }
            }}
            autoFocus
          />
        </div>
        <div className="rename-dialog-foot">
          <button className="rename-btn-cancel" onClick={onCancel}>取消</button>
          <button className="rename-btn-confirm" onClick={handleConfirm} disabled={!value.trim()}>确认</button>
        </div>
      </div>
    </div>
  );
}

function SessionItem({ session, active, running, approvals, onOpen, onOpenActions, onRename }: {
  session: SessionMeta;
  active: boolean;
  /** The session has a live turn. */
  running: boolean;
  /** Count of unresolved approvals, shown with an attention dot and label. */
  approvals: number;
  onOpen: () => void;
  onOpenActions: (x: number, y: number) => void;
  onRename: (title: string) => void;
}) {
  const [editing, setEditing] = useState(false);
  // Older session listing responses may carry a canonical baseTitle; never
  // persist a display-only label when that compatibility field is present.
  const displayTitle = session.baseTitle ?? session.title;
  const editableTitle = displayTitle;
  const [draft, setDraft] = useState(editableTitle);
  const inputRef = useRef<HTMLInputElement>(null);
  const titleRef = useRef<HTMLSpanElement>(null);
  const [titleOverflow, setTitleOverflow] = useState(0);
  const statusLabel = approvals > 0 ? `待审批 ${approvals}` : running ? '运行中' : '';
  const showActions = (event: React.MouseEvent<HTMLButtonElement>) => {
    const anchor = event.currentTarget.getBoundingClientRect();
    onOpenActions(anchor.right, anchor.bottom + 4);
  };

  useEffect(() => {
    if (editing) {
      setDraft(editableTitle);
      setTimeout(() => { inputRef.current?.select(); }, 0);
    }
  }, [editing, editableTitle]);

  useEffect(() => {
    if (editing) return;
    const node = titleRef.current;
    if (!node) return;
    const measure = () => {
      setTitleOverflow(Math.max(0, node.scrollWidth - node.clientWidth));
    };
    measure();
    const observer = typeof ResizeObserver === 'function' ? new ResizeObserver(measure) : undefined;
    observer?.observe(node);
    window.addEventListener('resize', measure);
    return () => {
      observer?.disconnect();
      window.removeEventListener('resize', measure);
    };
  }, [editing, session.title, statusLabel]);

  function commit() {
    const trimmed = draft.trim();
    if (trimmed && trimmed !== editableTitle) onRename(trimmed);
    setEditing(false);
  }

  function cancel() {
    setDraft(editableTitle);
    setEditing(false);
  }

  if (editing) {
    return (
      <div className="rail-convo rail-convo-editing">
        {session.pinned ? <Pin size={14} /> : <Clock size={15} />}
        <input
          ref={inputRef}
          className="rail-rename-input"
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          onKeyDown={(e) => {
            if (e.nativeEvent.isComposing || e.keyCode === 229) return;
            if (e.key === 'Enter') { e.preventDefault(); commit(); }
            if (e.key === 'Escape') { e.preventDefault(); cancel(); }
          }}
          onBlur={commit}
          autoFocus
        />
        <button className="rail-rename-btn" onMouseDown={(e) => { e.preventDefault(); commit(); }} title="确认"><Check size={12} /></button>
        <button className="rail-rename-btn" onMouseDown={(e) => { e.preventDefault(); cancel(); }} title="取消"><X size={12} /></button>
      </div>
    );
  }

  return (
    <div className={`rail-session ${active ? 'active' : ''}`} data-session-id={session.id}>
    <button
      type="button"
      className={`rail-convo ${active ? 'active' : ''}`}
      title={displayTitle}
      aria-label={`${displayTitle}${statusLabel ? `，${statusLabel}` : ''}`}
      aria-current={active ? 'page' : undefined}
      onClick={onOpen}
      onDoubleClick={() => setEditing(true)}
      onContextMenu={(event) => { event.preventDefault(); onOpenActions(event.clientX, event.clientY); }}
    >
      <span className="rail-session-marker" aria-hidden="true">
        {approvals > 0 ? (
          <span className="rail-status-dot" title={`${approvals} 个待审批`} />
        ) : running ? (
          <LoaderCircle size={14} className="rail-status-spin" />
        ) : session.pinned ? (
          <Pin size={13} />
        ) : <MessageSquare size={13} />}
      </span>
      <span className="rail-session-copy">
        <span
          ref={titleRef}
          className="rail-convo-title"
          data-title-overflow={titleOverflow > 0 ? 'true' : undefined}
          style={{ '--rail-title-distance': `${titleOverflow}px` } as React.CSSProperties}
        >
          <span className="rail-convo-title-text">{displayTitle}</span>
        </span>
        {statusLabel && <span className={`rail-session-status ${approvals > 0 ? 'waiting' : 'working'}`}>{statusLabel}</span>}
      </span>
    </button>
    <button type="button" className="rail-convo-more" aria-label={`更多操作：${displayTitle}`} title="更多操作" onClick={showActions}>
      <MoreHorizontal size={15} />
    </button>
    </div>
  );
}

export function Rail({ state, sessions, sessionTags, mainView, shortcuts, runningIds, approvals, onNewChat, onOpenWorkspace, onSelectView, onHelpAction, onConvoAction, onOpenSession, onSetTags, onWidthChange, onWidthCommit, onDismiss }: {
  state: AppState;
  sessions: SessionMeta[];
  /** sessionId -> tags, from the workspace sidecar store (iteration 18). */
  sessionTags: Record<string, string[]>;
  mainView: MainView;
  /** Real resolved chords for the primary rows' kbd hints. */
  shortcuts?: { newChat?: string; search?: string };
  /** Sessions with a live turn (drives the status spinner). */
  runningIds?: string[];
  /** Unresolved approval counts per session (drives the attention dot). */
  approvals?: Record<string, number>;
  onNewChat: () => void;
  onOpenWorkspace: () => void;
  onSelectView: (view: MainView) => void;
  onHelpAction: (action: HelpAction) => void;
  onConvoAction: (action: ConvoAction, sessionId: string) => void;
  onOpenSession: (sessionId: string) => void;
  onSetTags: (sessionId: string, tags: string[]) => void;
  onWidthChange?: (width: number) => void;
  onWidthCommit?: (width: number) => void;
  onDismiss?: () => void;
}) {
  const [helpOpen, setHelpOpen] = useState(false);
  const [ctx, setCtx] = useState<{ x: number; y: number; session: string } | null>(null);
  const [renaming, setRenaming] = useState<{ id: string; title: string } | null>(null);
  // Iteration 18: tag editor target + active tag filter for the session list.
  const [tagEdit, setTagEdit] = useState<{ id: string } | null>(null);
  const [deleting, setDeleting] = useState<{ id: string } | null>(null);
  const [tagFilter, setTagFilter] = useState<string | null>(null);
  const [sessionsCollapsed, setSessionsCollapsed] = useState(() => {
    if (typeof window === 'undefined') return false;
    return window.localStorage.getItem('yoycode.rail.sessions-collapsed.v1') === 'true';
  });
  const resizeRef = useRef<{ startX: number; startWidth: number; pointerId: number } | null>(null);
  const widthRef = useRef(state.sidebarWidth);
  widthRef.current = state.sidebarWidth;
  const workspaceName = state.workspaceRoot ? state.workspaceRoot.split(/[\\/]/).filter(Boolean).pop() : '无项目';

  function setWidth(width: number) {
    const next = Math.round(Math.max(MIN_SIDEBAR_WIDTH, Math.min(MAX_SIDEBAR_WIDTH, width)));
    widthRef.current = next;
    onWidthChange?.(next);
  }

  function finishResize(event?: React.PointerEvent<HTMLElement>) {
    const resize = resizeRef.current;
    if (!resize) return;
    resizeRef.current = null;
    if (event && event.currentTarget.hasPointerCapture(event.pointerId)) event.currentTarget.releasePointerCapture(event.pointerId);
    onWidthCommit?.(widthRef.current);
  }

  function handleResizeKey(event: React.KeyboardEvent<HTMLElement>) {
    if (event.key === 'ArrowLeft' || event.key === 'ArrowRight' || event.key === 'Home' || event.key === 'End') {
      event.preventDefault();
      const next = event.key === 'Home'
        ? MIN_SIDEBAR_WIDTH
        : event.key === 'End'
          ? MAX_SIDEBAR_WIDTH
          : state.sidebarWidth + (event.key === 'ArrowRight' ? 16 : -16);
      setWidth(next);
      onWidthCommit?.(widthRef.current);
    }
  }

  const cloud = tagCloud(sessionTags);
  const visibleSessions = sessions.filter((s) => sessionMatchesTag(sessionTags, s.id, tagFilter));
  const editTarget = tagEdit ? sessions.find((s) => s.id === tagEdit.id) : null;
  const runningSet = runningIds ?? [];
  const approvalCounts = approvals ?? {};

  useEffect(() => {
    try { window.localStorage.setItem('yoycode.rail.sessions-collapsed.v1', String(sessionsCollapsed)); } catch { /* storage may be unavailable */ }
  }, [sessionsCollapsed]);

  const renderSession = (session: SessionMeta) => (
    <SessionItem
      key={session.id}
      session={session}
      active={state.activeSessionId === session.id}
      running={runningSet.includes(session.id)}
      approvals={approvalCounts[session.id] ?? 0}
      onOpen={() => onOpenSession(session.id)}
      onOpenActions={(x, y) => setCtx({ x, y, session: session.id })}
      onRename={(title) => onConvoAction('rename' as ConvoAction, session.id + '::' + title)}
    />
  );

  return (
    <aside className="rail rail-workbench" id="session-sidebar" aria-label="项目与会话" role={onDismiss ? 'dialog' : undefined} aria-modal={onDismiss ? true : undefined}>
      <div className="rail-head rail-project-head">
        <button type="button" className="rail-workspace" onClick={onOpenWorkspace} title={state.workspaceRoot || '打开文件夹'} aria-label={`切换项目：${workspaceName}`}>
          <span className="rail-project-icon" aria-hidden="true"><FolderOpen size={18} /></span>
          <span className="rail-project-copy">
            <span className="rail-project-name">{workspaceName}</span>
          </span>
          <ChevronDown size={14} aria-hidden="true" />
        </button>
        {onDismiss && <button type="button" className="sidebar-toggle rail-dismiss" aria-label="关闭侧栏" onClick={onDismiss}><X size={17} /></button>}
      </div>

      <div className="rail-primary">
        <button type="button" className="rail-primary-row rail-primary-new" onClick={onNewChat}>
          <FilePlus size={16} />
          <span>新对话</span>
          {shortcuts?.newChat && <kbd className="rail-kbd">{shortcuts.newChat}</kbd>}
        </button>
        <button type="button" className={`rail-primary-row ${mainView === 'search' ? 'active' : ''}`} aria-pressed={mainView === 'search'} onClick={() => onSelectView('search')}>
          <Search size={16} />
          <span>搜索</span>
          {shortcuts?.search && <kbd className="rail-kbd">{shortcuts.search}</kbd>}
        </button>
      </div>

      <div className="rail-scroll">
        <nav className="rail-viewbar rail-navigation" aria-label="视图切换">
          <span className="rail-viewbar-label">导航</span>
          <button
            type="button"
            className={`rail-view ${mainView === 'newtab' ? 'active' : ''}`}
            title="新标签页"
            aria-label="新标签页"
            aria-pressed={mainView === 'newtab'}
            onClick={() => onSelectView('newtab')}
          >
            <LayoutGrid size={15} /><span>工作区概览</span>
          </button>
          <button
            type="button"
            className={`rail-view ${mainView === 'chat' ? 'active' : ''}`}
            title="对话"
            aria-label="对话"
            aria-pressed={mainView === 'chat'}
            onClick={() => onSelectView('chat')}
          >
            <MessageSquare size={15} /><span>当前对话</span>
          </button>
        </nav>

        <section className="rail-history" aria-labelledby="session-sidebar-history-title">
          <div className="rail-history-head">
            <button
              type="button"
              className="rail-history-toggle"
              aria-expanded={!sessionsCollapsed}
              aria-controls="session-sidebar-history-list"
              onClick={() => setSessionsCollapsed((collapsed) => !collapsed)}
            >
              <ChevronDown size={14} aria-hidden="true" />
              <h2 id="session-sidebar-history-title">最近</h2>
            </button>
            <span className="rail-history-count">{visibleSessions.length}</span>
          </div>
          {!sessionsCollapsed && cloud.length > 0 && (
            <div className="rail-tagbar" aria-label="按标签筛选会话">
              {cloud.map(({ tag, count }) => (
                <button
                  key={tag}
                  type="button"
                  className={`tag-chip filter small c${tagColorIndex(tag)}${tagFilter === tag ? ' active' : ''}`}
                  title={tagFilter === tag ? '取消筛选' : `只显示带「${tag}」的会话`}
                  aria-pressed={tagFilter === tag}
                  onClick={() => setTagFilter((prev) => (prev === tag ? null : tag))}
                >
                  {tag}<span className="tag-count">{count}</span>
                </button>
              ))}
              {tagFilter && (
                <button type="button" className="tag-filter-clear" onClick={() => setTagFilter(null)} title="清除筛选" aria-label="清除标签筛选"><X size={12} /></button>
              )}
            </div>
          )}
          {!sessionsCollapsed && <div id="session-sidebar-history-list">
            {visibleSessions.length === 0
              ? <p className="rail-empty">{sessions.length === 0 ? '暂无会话' : '没有匹配该标签的会话'}</p>
              : visibleSessions.map(renderSession)}
          </div>}
        </section>
      </div>

      {ctx && (
        <ConversationContextMenu
          x={ctx.x}
          y={ctx.y}
          onClose={(restoreFocus) => {
            setCtx(null);
            if (restoreFocus) requestAnimationFrame(() => document.querySelector<HTMLButtonElement>(`[data-session-id="${CSS.escape(ctx.session)}"] .rail-convo-more`)?.focus());
          }}
          onPick={(action) => {
            const session = ctx.session;
            setCtx(null);
            if (action === 'rename') {
              const meta = sessions.find((s) => s.id === session);
              setRenaming({ id: session, title: meta?.baseTitle ?? meta?.title ?? '' });
            } else if (action === 'edit-tags') {
              setTagEdit({ id: session });
            } else if (action === 'remove') {
              // Deleting a session removes its file from disk; there is no undo
              // and it is not in the OS recycle bin. The menu entry is one click
              // away from 归档, which does keep the record, so the destructive
              // one has to confirm first.
              setDeleting({ id: session });
            } else {
              // The handler owns its own error reporting (App reports a
              // rejected write on the agent error channel), so the returned
              // Promise is only detached here — never silently rejected.
              void Promise.resolve(onConvoAction(action, session)).catch(() => undefined);
            }
          }}
        />
      )}

      {tagEdit && editTarget && (
        <TagEditorDialog
          sessionTitle={editTarget.title}
          initialTags={sessionTags[tagEdit.id] ?? []}
          allTags={cloud.map((c) => c.tag)}
          onConfirm={(tags) => { onSetTags(tagEdit.id, tags); setTagEdit(null); }}
          onCancel={() => setTagEdit(null)}
        />
      )}

      {renaming && (
        <RenameDialog
          initialTitle={renaming.title}
          onConfirm={(title) => { onConvoAction('rename', renaming.id + '::' + title); setRenaming(null); }}
          onCancel={() => setRenaming(null)}
        />
      )}

      {deleting && (
        <div className="rename-overlay" onMouseDown={(e) => { if (e.target === e.currentTarget) setDeleting(null); }}>
          <div className="rename-dialog" role="alertdialog" aria-modal="true" aria-label="确认删除会话">
            <div className="rename-dialog-head">
              <span>永久删除聊天？</span>
              <button className="rename-close" onClick={() => setDeleting(null)} aria-label="关闭"><X size={15} /></button>
            </div>
            <div className="rename-dialog-body">
              <p className="rename-dialog-note">
                「{sessions.find((s) => s.id === deleting.id)?.title || '未命名会话'}」的记录会从磁盘删除，无法恢复，也不会进入回收站。
                如果只是想让它从列表里消失，请改用<strong>归档聊天</strong>。
              </p>
            </div>
            <div className="rename-dialog-foot">
              <button className="rename-btn-cancel" onClick={() => setDeleting(null)}>取消</button>
              <button className="rename-btn-confirm"
                onClick={() => { onConvoAction('remove', deleting.id); setDeleting(null); }}>
                永久删除
              </button>
            </div>
          </div>
        </div>
      )}

      <div className="rail-foot">
        <button type="button" className={`rail-item rail-settings ${mainView === 'settings' ? 'active' : ''}`} aria-pressed={mainView === 'settings'} onClick={() => onSelectView('settings')}>
          <Settings size={16} /><span>设置</span>
          <ChevronDown size={13} className="rail-settings-chevron" aria-hidden="true" />
        </button>
        <div className="rail-foot-anchor">
          {helpOpen && (
            <HelpMenu
              onClose={() => setHelpOpen(false)}
              onPick={(action) => { setHelpOpen(false); onHelpAction(action); }}
            />
          )}
          <button
            type="button"
            className={`rail-item rail-help ${helpOpen ? 'active' : ''}`}
            aria-expanded={helpOpen}
            onClick={() => setHelpOpen((open) => !open)}
          >
            <HelpCircle size={17} /> 帮助
          </button>
        </div>
      </div>
      <div
        className="rail-resize-handle"
        role="separator"
        aria-label="调整侧边栏宽度"
        aria-orientation="vertical"
        aria-valuemin={MIN_SIDEBAR_WIDTH}
        aria-valuemax={MAX_SIDEBAR_WIDTH}
        aria-valuenow={state.sidebarWidth}
        tabIndex={0}
        title="拖动调整宽度，双击恢复默认"
        onPointerDown={(event) => {
          resizeRef.current = { startX: event.clientX, startWidth: state.sidebarWidth, pointerId: event.pointerId };
          event.currentTarget.setPointerCapture(event.pointerId);
        }}
        onPointerMove={(event) => {
          const resize = resizeRef.current;
          if (!resize || resize.pointerId !== event.pointerId) return;
          setWidth(resize.startWidth + event.clientX - resize.startX);
        }}
        onPointerUp={finishResize}
        onPointerCancel={finishResize}
        onLostPointerCapture={finishResize}
        onKeyDown={handleResizeKey}
        onDoubleClick={() => { setWidth(232); onWidthCommit?.(232); }}
      />
    </aside>
  );
}
