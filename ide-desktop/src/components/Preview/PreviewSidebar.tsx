import React, { useEffect, useRef, useState } from 'react';
import { ChevronLeft, ChevronRight, RefreshCw, ZoomIn, ZoomOut, Maximize2, ExternalLink, X, PanelRightClose, FileImage, FileText, Globe, File, FileSpreadsheet, FileSliders, LayoutGrid, Square, Music, PlaySquare, ArrowUpRight, FolderOpen, Plus, MousePointer2 } from 'lucide-react';
import type { BrowserAnnotation, PreviewFileDescriptor, PreviewLayout, PreviewTab } from '../../types';
import type { AppAction } from '../../lib/state';
import { desktop } from '../../lib/ipc';
import { ImagePreview } from './ImagePreview';
import { TextPreview } from './TextPreview';
import { DocxPreview } from './DocxPreview';
import { XlsxPreview } from './XlsxPreview';
import { PptxPreview } from './PptxPreview';
import { MediaPreview } from './MediaPreview';
import { RuntimeStatus } from './RuntimeStatus';
import { NativePreviewPane } from './NativePreviewPane';
import { LivePreviewPane, releaseLiveFrame } from './LivePreviewPane';
import { isNativePreviewKind, nextPreviewTabId } from '../../lib/previewNavigation';
import { nativePaneBridge, nativePaneId } from '../../lib/nativePaneBridge';
import { browserPreviewTab, filePreviewTab, normalizeSidebarUrl, retiredPreviewTabs, sidebarOpenTarget } from '../../lib/sidebarApps';
import { TaskFilesSidebar } from '../TaskFilesSidebar';
import type { CurrentTaskFiles, TaskFile } from '../../lib/taskFiles';
import './sidebar-apps.css';

type Props = { open: boolean; width: number; minWidth?: number; maxWidth?: number; defaultWidth?: number; overlay?: boolean; onWidthChange?: (width: number) => void; onWidthCommit?: (width: number) => void; tabs: PreviewTab[]; activeTabId: string | null; layout: PreviewLayout; dispatch: React.Dispatch<AppAction>; workspaceRoot: string; onPreviewProject?: () => void; onAnnotation?: (annotation: BrowserAnnotation) => void; taskFiles?: CurrentTaskFiles | null; onOpenTaskFile?: (file: TaskFile) => void };
const KIND_ICONS: Record<string, React.ReactNode> = { image: <FileImage size={13} />, pdf: <File size={13} />, docx: <FileText size={13} />, xlsx: <FileSpreadsheet size={13} />, pptx: <FileSliders size={13} />, html: <Globe size={13} />, web: <Globe size={13} />, browser: <Globe size={13} />, audio: <Music size={13} />, video: <PlaySquare size={13} /> };

export function PreviewSidebar({ open, width, minWidth = 300, maxWidth = 1000, defaultWidth = 420, overlay = false, onWidthChange, onWidthCommit, tabs, activeTabId, layout, dispatch, workspaceRoot, onPreviewProject, onAnnotation, taskFiles = null, onOpenTaskFile }: Props) {
  const [actionError, setActionError] = useState('');
  const [launcherOpen, setLauncherOpen] = useState(tabs.length === 0);
  const previousTabs = useRef(tabs);
  const previousActiveTabId = useRef(activeTabId);
  const dragging = useRef<{ startX: number; startWidth: number; lastWidth: number; pointerId: number } | null>(null);
  const [annotationPaneId, setAnnotationPaneId] = useState<string | null>(null);
  const annotationSeen = useRef(0);
  const grid = layout === 'grid';
  const activeTab = tabs.find(tab => tab.id === activeTabId) ?? tabs[0];
  const [dragWidth, setDragWidth] = useState(width);
  const dragFrame = useRef<number | null>(null);

  function resizeWidth(next: number) {
    const value = Math.round(Math.max(minWidth, Math.min(maxWidth, next)));
    setDragWidth(value);
    if (onWidthChange) onWidthChange(value);
    else dispatch({ type: 'preview/setWidth', width: value });
    return value;
  }
  function finishResize(event?: React.PointerEvent<HTMLDivElement>) {
    const drag = dragging.current;
    if (!drag) return;
    dragging.current = null;
    if (dragFrame.current !== null) { cancelAnimationFrame(dragFrame.current); dragFrame.current = null; }
    const value = resizeWidth(drag.lastWidth);
    onWidthCommit?.(value);
    if (event?.currentTarget.hasPointerCapture(drag.pointerId)) event.currentTarget.releasePointerCapture(drag.pointerId);
  }
  useEffect(() => () => {
    dragging.current = null;
    if (dragFrame.current !== null) { cancelAnimationFrame(dragFrame.current); dragFrame.current = null; }
  }, [open, overlay]);

  useEffect(() => {
    if (!dragging.current) setDragWidth(width);
  }, [width]);

  useEffect(() => {
    if (!annotationPaneId) return;
    let disposed = false;
    const poll = async () => {
      try {
        const result = await nativePaneBridge.annotationState(annotationPaneId);
        if (disposed || result.ok === false) return;
        if (result.latest && (result.updatedAt ?? 0) > annotationSeen.current) {
          annotationSeen.current = result.updatedAt ?? Date.now();
          onAnnotation?.(result.latest);
        }
        if (result.active === false && !disposed) setAnnotationPaneId(null);
      } catch { /* the pane may be navigating; the next poll retries */ }
    };
    void poll();
    const timer = window.setInterval(() => void poll(), 300);
    return () => { disposed = true; window.clearInterval(timer); };
  }, [annotationPaneId, onAnnotation]);

  async function toggleAnnotation(tab: PreviewTab) {
    if (tab.kind !== 'browser') return;
    const id = nativePaneId(tab);
    const active = annotationPaneId === id;
    const result = await nativePaneBridge.annotate(id, !active);
    if (result.ok === false) return;
    setAnnotationPaneId(active ? null : id);
    if (!active) annotationSeen.current = 0;
  }

  async function pickFile(category: 'word' | 'excel' | 'powerpoint' | 'video' | 'audio' | 'file') {
    setActionError('');
    if (!workspaceRoot) {
      setActionError('请先打开一个工作区，再选择文件');
      return;
    }
    try {
      const picked = await desktop.preview.pick(category);
      if (!picked.ok) {
        if (!picked.canceled) setActionError(picked.error ?? '无法选择文件');
        return;
      }
      if (picked.files?.length) {
        setLauncherOpen(false);
        for (const descriptor of picked.files) dispatch({ type: 'preview/open', tab: filePreviewTab(descriptor) });
      }
    } catch (cause) {
      setActionError(cause instanceof Error ? cause.message : String(cause));
    }
  }

  function openBrowser(url: string) {
    try {
      setActionError('');
      setLauncherOpen(false);
      dispatch({ type: 'preview/open', tab: browserPreviewTab(url, `browser-${Date.now()}`) });
    } catch (cause) {
      setActionError(cause instanceof Error ? cause.message : String(cause));
    }
  }

  useEffect(() => {
    const tabWasAdded = tabs.some(tab => !previousTabs.current.some(previous => previous.id === tab.id));
    const activeTabChanged = activeTabId !== previousActiveTabId.current;
    const previousActive = previousTabs.current.find(tab => tab.id === activeTabId);
    const activeResultUpdated = activeTab && previousActive && (activeTab.descriptor.token !== previousActive.descriptor.token || activeTab.revision !== previousActive.revision);
    if (tabs.length > 0 && (tabWasAdded || activeTabChanged || activeResultUpdated)) setLauncherOpen(false);
    for (const tab of retiredPreviewTabs(previousTabs.current, tabs)) {
      if (tab.liveBrowser && !tabs.some(current => current.liveBrowser?.sessionId === tab.liveBrowser?.sessionId && current.liveBrowser?.browserId === tab.liveBrowser?.browserId)) releaseLiveFrame(tab.liveBrowser);
      if (isNativePreviewKind(tab.kind)) void nativePaneBridge.close(nativePaneId(tab));
      if (tab.descriptor.token && !tabs.some(current => current.descriptor.token === tab.descriptor.token)) void desktop.preview.stopPreview(tab.descriptor.token);
    }
    previousTabs.current = tabs;
    previousActiveTabId.current = activeTabId;
  }, [activeTabId, tabs]);

  if (!open) return null;

  return <>
    {!overlay && <div className="preview-resize-handle" role="separator" aria-label="调整预览宽度" aria-orientation="vertical" aria-valuemin={minWidth} aria-valuemax={maxWidth} aria-valuenow={dragging.current ? dragWidth : width} tabIndex={0} title="拖动调整宽度，双击恢复比例"
      onPointerDown={event => {
        if (event.button !== 0) return;
        event.preventDefault(); event.currentTarget.focus();
        dragging.current = { startX: event.clientX, startWidth: width, lastWidth: width, pointerId: event.pointerId };
        setDragWidth(width); event.currentTarget.setPointerCapture(event.pointerId);
      }}
      onPointerMove={event => {
        if (!dragging.current || dragging.current.pointerId !== event.pointerId) return;
        dragging.current.lastWidth = Math.max(minWidth, Math.min(maxWidth, dragging.current.startWidth + dragging.current.startX - event.clientX));
        if (dragFrame.current === null) dragFrame.current = window.requestAnimationFrame(() => {
          dragFrame.current = null;
          if (dragging.current) resizeWidth(dragging.current.lastWidth);
        });
      }}
      onPointerUp={finishResize} onPointerCancel={finishResize} onLostPointerCapture={finishResize}
      onDoubleClick={() => { const value = resizeWidth(defaultWidth); onWidthCommit?.(value); }}
      onKeyDown={event => {
        if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
        event.preventDefault();
        const next = event.key === 'Home' ? minWidth : event.key === 'End' ? maxWidth : width + (event.key === 'ArrowLeft' ? 20 : -20);
        const value = resizeWidth(next); onWidthCommit?.(value);
      }} />}
    <aside className={'preview-sidebar sidebar-apps' + (grid ? ' grid-layout' : '')} style={{ width }} aria-label="结果栏" role={overlay ? 'dialog' : undefined} aria-modal={overlay ? true : undefined}>
      <header className="sidebar-apps-header">
        <span className="output-panel-mark" aria-hidden="true"><LayoutGrid size={17} /></span>
        <div><span className="output-panel-eyebrow">工作面板</span><strong title={activeTab?.title}>{activeTab?.title ?? '输出内容'}</strong></div>
        {tabs.length > 0 && <span className="output-panel-count" aria-label={`${tabs.length} 个打开的内容`}>{tabs.length}</span>}
        <button type="button" className="icon-btn" aria-label="关闭预览栏" title="关闭小窗栏" onClick={() => dispatch({ type: 'preview/toggle' })}><PanelRightClose size={16} /></button>
      </header>
      {taskFiles && onOpenTaskFile && <TaskFilesSidebar task={taskFiles} onOpen={onOpenTaskFile} />}
      {tabs.length > 0 && <div className="preview-tabbar" role="tablist" aria-label="预览标签">
        {tabs.map(tab => <div key={tab.id} className={`preview-tab${tab.id === activeTab?.id ? ' active' : ''}`} role="tab" tabIndex={tab.id === activeTab?.id ? 0 : -1} aria-selected={tab.id === activeTab?.id} title={tab.title} data-preview-tab-id={tab.id}
          onClick={() => { setLauncherOpen(false); dispatch({ type: 'preview/activate', id: tab.id }); }}
          onKeyDown={event => {
            if (event.target !== event.currentTarget) return;
            if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); setLauncherOpen(false); dispatch({ type: 'preview/activate', id: tab.id }); }
            if (event.key === 'ArrowLeft' || event.key === 'ArrowRight' || event.key === 'Home' || event.key === 'End') {
              event.preventDefault();
              const next = nextPreviewTabId(tabs.map(item => item.id), tab.id, event.key);
              if (!next) return;
              setLauncherOpen(false);
              dispatch({ type: 'preview/activate', id: next });
              window.requestAnimationFrame(() => document.querySelector<HTMLElement>(`[data-preview-tab-id="${CSS.escape(next)}"]`)?.focus());
            }
          }}>
          {tab.favicon ? <img className="preview-tab-favicon" src={tab.favicon} alt="" /> : KIND_ICONS[tab.kind] ?? <File size={13} />}<span className="preview-tab-label">{tab.title}</span>
          <button type="button" className="preview-tab-close icon-btn" aria-label={`关闭 ${tab.title}`} onClick={event => { event.stopPropagation(); dispatch({ type: 'preview/close', id: tab.id }); }}><X size={11} /></button>
        </div>)}
        <button type="button" className="icon-btn" title="添加小窗应用" aria-label="添加小窗应用" onClick={() => setLauncherOpen(true)}><Plus size={14} /></button>
        <button type="button" className={`icon-btn${grid ? ' active' : ''}`} title={grid ? '切换为单窗口' : '切换为平铺多窗口'} aria-label={grid ? '切换为单窗口' : '切换为平铺多窗口'} aria-pressed={grid} onClick={() => { setLauncherOpen(false); dispatch({ type: 'preview/setLayout', layout: grid ? 'single' : 'grid' }); }}>{grid ? <Square size={14} /> : <LayoutGrid size={14} />}</button>
      </div>}
      {actionError && <p className="sidebar-launcher-error" role="alert">{actionError}</p>}
      {launcherOpen || !tabs.length ? <SidebarLauncher onOpenFile={() => pickFile('file')} onOpenBrowser={openBrowser} onPreviewProject={onPreviewProject ? () => { setLauncherOpen(false); onPreviewProject(); } : undefined} />
        : grid ? <div className="preview-grid">{tabs.map(tab => <section className={`preview-grid-pane${tab.id === activeTab?.id ? ' active' : ''}`} aria-label={tab.title} key={tab.id} onFocusCapture={() => dispatch({ type: 'preview/activate', id: tab.id })}>
          <header className="preview-grid-head"><span className="preview-grid-title">{KIND_ICONS[tab.kind] ?? <File size={13} />}<span className="preview-grid-name" title={tab.title}>{tab.title}</span></span><span className="preview-grid-actions"><button className="icon-btn" type="button" aria-label={`关闭 ${tab.title}`} onClick={() => dispatch({ type: 'preview/close', id: tab.id })}><X size={12} /></button></span></header>
          <Pane tab={tab} dispatch={dispatch} workspaceRoot={workspaceRoot} onError={setActionError} compact annotationActive={annotationPaneId === nativePaneId(tab)} onToggleAnnotation={() => void toggleAnnotation(tab)} />
        </section>)}</div>
          : activeTab && <Pane key={activeTab.id} tab={activeTab} dispatch={dispatch} workspaceRoot={workspaceRoot} onError={setActionError} annotationActive={annotationPaneId === nativePaneId(activeTab)} onToggleAnnotation={activeTab.kind === 'browser' ? () => void toggleAnnotation(activeTab) : undefined} />}
    </aside>
  </>;
}

function SidebarLauncher({ onOpenFile, onOpenBrowser, onPreviewProject }: { onOpenFile: () => Promise<void>; onOpenBrowser: (url: string) => void; onPreviewProject?: () => void }) {
  const [url, setUrl] = useState('');

  function submit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    onOpenBrowser(url);
  }

  return <div className="sidebar-launcher">
    <div className="sidebar-launcher-intro">
      <span className="sidebar-launcher-glyph" aria-hidden="true"><Globe size={24} /></span>
      <h2>打开一个结果</h2>
      <p>在对话旁查看文件、网页或媒体。</p>
    </div>
    <form className="sidebar-url-form" onSubmit={submit}>
      <label htmlFor="sidebar-app-url">打开网页</label>
      <div>
        <input id="sidebar-app-url" value={url} onChange={event => setUrl(event.target.value)} placeholder="输入网址，如 https://..." />
        <button type="submit"><ArrowUpRight size={15} />打开</button>
      </div>
      <small>网页应用在独立小窗中运行，切换标签保留页面。</small>
    </form>
    <div className="sidebar-launcher-actions">
      <button type="button" className="sidebar-open-file" aria-label="打开文件" onClick={() => void onOpenFile()}><File size={16} />打开文件</button>
      {onPreviewProject && <button type="button" className="sidebar-project-link" onClick={onPreviewProject}><FolderOpen size={16} />预览当前工作区的 Web 应用<ArrowUpRight size={14} /></button>}
    </div>
    <p className="sidebar-launcher-note">智能体生成的文档、网页和媒体会自动显示在这里。</p>
  </div>;
}

function Pane({ tab, dispatch, workspaceRoot, onError, compact, annotationActive, onToggleAnnotation }: { tab: PreviewTab; dispatch: React.Dispatch<AppAction>; workspaceRoot: string; onError: (value: string) => void; compact?: boolean; annotationActive?: boolean; onToggleAnnotation?: () => void }) {
  const content = <PreviewContent key={`${tab.id}:${tab.revision ?? 0}`} tab={tab} dispatch={dispatch} workspaceRoot={workspaceRoot} />;
  const colors = tab.pageColors;
  const rgb = colors?.top.match(/[\d.]+/g)?.map(Number);
  const dark = rgb && (.2126 * rgb[0] + .7152 * rgb[1] + .0722 * rgb[2]) < 145;
  const style = colors ? { '--preview-page-top': colors.top, '--preview-page-bottom': colors.bottom, '--preview-page-ink': dark ? '#eeeeec' : '#292929' } as React.CSSProperties : undefined;
  return <div className={`sidebar-pane${tab.kind === 'browser' ? ' browser-pane' : ''}`} style={style}>{tab.kind !== 'live' && <Toolbar tab={tab} dispatch={dispatch} onError={onError} compact={compact} annotationActive={annotationActive} onToggleAnnotation={onToggleAnnotation} />}
    {isNativePreviewKind(tab.kind) && tab.status === 'loading' && <div className="preview-load-progress" role="status" aria-label={tab.nativePage === 'retry' ? `正在恢复页面，第 ${tab.retryAttempt ?? 1} 次重试` : '正在加载页面'}><span /></div>}
    {isNativePreviewKind(tab.kind) ? <NativePreviewPane tab={tab} dispatch={dispatch}>{content}</NativePreviewPane> : <div className="preview-viewport">{content}</div>}
  </div>;
}

function Toolbar({ tab, dispatch, onError, compact, annotationActive, onToggleAnnotation }: { tab: PreviewTab; dispatch: React.Dispatch<AppAction>; onError: (value: string) => void; compact?: boolean; annotationActive?: boolean; onToggleAnnotation?: () => void }) {
  const native = isNativePreviewKind(tab.kind);
  const media = tab.kind === 'video' || tab.kind === 'audio';
  const paneId = nativePaneId(tab);
  const [address, setAddress] = useState(tab.currentUrl || tab.webUrl || '');
  useEffect(() => { setAddress(tab.currentUrl || tab.webUrl || ''); }, [tab.currentUrl, tab.webUrl]);
  async function external() {
    try {
      onError('');
      const result = await desktop.preview.openExternal(sidebarOpenTarget(tab));
      if (!result.ok) throw new Error('error' in result && result.error ? String(result.error) : '系统应用未能打开');
    } catch (cause) { onError(cause instanceof Error ? cause.message : String(cause)); }
  }
  async function navigate(action: 'back' | 'forward' | 'reload' | 'stop') {
    try {
      onError('');
      const result = await nativePaneBridge[action](paneId);
      if (!result.ok) throw new Error('error' in result && result.error ? String(result.error) : '页面操作失败，请重试');
    } catch (cause) { onError(cause instanceof Error ? cause.message : String(cause)); }
  }
  return <div className={`preview-toolbar${compact ? ' compact' : ''}`}>
    <span className="preview-toolbar-title" title={tab.title}>{tab.title}</span>
    {native && <>
      <button type="button" className="icon-btn" aria-label="后退" disabled={!tab.canGoBack} onClick={() => void navigate('back')}><ChevronLeft size={15} /></button>
      <button type="button" className="icon-btn" aria-label="前进" disabled={!tab.canGoForward} onClick={() => void navigate('forward')}><ChevronRight size={15} /></button>
      {tab.status === 'loading' ? <button type="button" className="icon-btn" aria-label="停止加载" title="停止加载" onClick={() => void navigate('stop')}><X size={14} /></button> : <button type="button" className="icon-btn" aria-label="刷新预览" onClick={() => { if (tab.status === 'error') dispatch({ type: 'preview/update', id: tab.id, patch: { status: 'loading', error: undefined, revision: (tab.revision ?? 0) + 1 } }); else void navigate('reload'); }}><RefreshCw size={14} /></button>}
    </>}
    {tab.kind === 'browser' && <form className="sidebar-browser-address" onSubmit={event => { event.preventDefault(); try { const url = normalizeSidebarUrl(address); onError(''); dispatch({ type: 'preview/update', id: tab.id, patch: { webUrl: url, currentUrl: url, status: 'loading', error: undefined, revision: (tab.revision ?? 0) + 1 } }); } catch (cause) { onError(cause instanceof Error ? cause.message : String(cause)); } }}><input aria-label="小窗网页地址" value={address} onChange={event => setAddress(event.target.value)} /><button type="submit" className="icon-btn" aria-label="前往网址"><ArrowUpRight size={14} /></button></form>}
    {tab.kind === 'browser' && onToggleAnnotation && <button type="button" className={`icon-btn annotation-mode-button${annotationActive ? ' active' : ''}`} disabled={!!tab.nativePage || tab.status !== 'ready'} aria-label={annotationActive ? '关闭注释模式' : '开启注释模式'} aria-pressed={annotationActive} title={annotationActive ? '关闭注释模式' : '开启注释模式'} onClick={onToggleAnnotation}><MousePointer2 size={14} /></button>}
    {!native && !media && <>
      <button type="button" className="icon-btn" aria-label="重新加载文件" title="重新加载文件" onClick={() => dispatch({ type: 'preview/update', id: tab.id, patch: { status: 'loading', error: undefined, revision: (tab.revision ?? 0) + 1 } })}><RefreshCw size={14} /></button>
      <button type="button" className="icon-btn" aria-label="缩小预览" onClick={() => dispatch({ type: 'preview/update', id: tab.id, patch: { zoom: Math.max(.25, tab.zoom - .25), fitWidth: false } })}><ZoomOut size={14} /></button><span className="preview-zoom-label">{tab.fitWidth ? '适应' : `${Math.round(tab.zoom * 100)}%`}</span>
      <button type="button" className="icon-btn" aria-label="放大预览" onClick={() => dispatch({ type: 'preview/update', id: tab.id, patch: { zoom: Math.min(4, tab.zoom + .25), fitWidth: false } })}><ZoomIn size={14} /></button>
      <button type="button" className="icon-btn" aria-label="切换适应宽度" aria-pressed={tab.fitWidth} onClick={() => dispatch({ type: 'preview/update', id: tab.id, patch: { fitWidth: !tab.fitWidth } })}><Maximize2 size={14} /></button>
    </>}
    <button type="button" className="sidebar-external-button" title="在系统中打开" aria-label="在系统中打开" onClick={() => void external()}><ExternalLink size={13} />{compact || tab.kind === 'browser' ? '' : ['docx','xlsx','pptx','doc_unsupported'].includes(tab.kind) ? '用本机应用编辑' : '系统打开'}</button>
  </div>;
}

function PreviewContent({ tab, dispatch, workspaceRoot }: { tab: PreviewTab; dispatch: React.Dispatch<AppAction>; workspaceRoot: string }) {
  if (tab.kind === 'live') return <LivePreviewPane tab={tab} />;
  if (tab.kind === 'web') return <RuntimeStatus tab={tab} dispatch={dispatch} workspaceRoot={workspaceRoot} />;
  if (tab.kind === 'audio' || tab.kind === 'video') return <MediaPreview tab={tab} dispatch={dispatch} />;
  if (tab.status === 'error') return <div className="preview-error" role="alert"><p>无法加载小窗</p><p className="preview-error-detail">{tab.error}</p><button type="button" className="btn-secondary preview-retry" onClick={() => dispatch({ type: 'preview/update', id: tab.id, patch: { status: 'loading', error: undefined, revision: (tab.revision ?? 0) + 1 } })}><RefreshCw size={13} />重试预览</button></div>;
  switch (tab.kind) {
    case 'text': return <TextPreview tab={tab} />;
    case 'image': return <ImagePreview tab={tab} />;
    case 'docx': return <DocxPreview tab={tab} dispatch={dispatch} workspaceRoot={workspaceRoot} />;
    case 'xlsx': return <XlsxPreview tab={tab} dispatch={dispatch} />;
    case 'pptx': return <PptxPreview tab={tab} dispatch={dispatch} />;
    case 'doc_unsupported': return <div className="preview-unsupported"><FileText size={36} /><p>这种格式需要用本机应用打开</p><p className="preview-error-detail">{(tab.descriptor as PreviewFileDescriptor).ext} 可用 Office 或 WPS 编辑；侧栏支持 .docx、.xlsx 和 .pptx。点击上方“用本机应用编辑”。</p></div>;
    case 'html': case 'pdf': case 'browser': return tab.status === 'loading' ? <div className="preview-spinner" role="status" aria-label="加载小窗…">加载中…</div> : null;
    default: return <div className="preview-empty">不支持预览此类型文件</div>;
  }
}
