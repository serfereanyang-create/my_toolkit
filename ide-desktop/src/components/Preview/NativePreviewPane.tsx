import { useEffect, useRef, useState, type ReactNode } from 'react';
import { desktop } from '../../lib/ipc';
import { nativePaneBridge, nativePaneId } from '../../lib/nativePaneBridge';
import { runtimeFailureMessage } from '../../lib/runtimePreview';
import type { AppAction } from '../../lib/state';
import type { PreviewFileDescriptor, PreviewTab } from '../../types';
import { ConfirmDialog } from '../ConfirmDialog';

export function NativePreviewPane({ tab, dispatch, children }: { tab: PreviewTab; dispatch: React.Dispatch<AppAction>; children: ReactNode }) {
  const host = useRef<HTMLDivElement>(null);
  const latest = useRef(tab);
  latest.current = tab;
  const failed = useRef(tab.status === 'error');
  const [externalLink, setExternalLink] = useState<string | null>(null);
  const paneId = nativePaneId(tab);
  const descriptor = tab.descriptor as PreviewFileDescriptor;
  const url = tab.kind === 'html' || tab.kind === 'pdf' ? `yoycode-preview://${descriptor.token}/${descriptor.relativePath.replace(/\\/g, '/').split('/').map(encodeURIComponent).join('/')}` : tab.webUrl;
  const enabled = !!url && !externalLink && (['ready', 'loading'].includes(tab.status) || (tab.kind !== 'web' && tab.status === 'error' && !!tab.nativePage));

  useEffect(() => desktop.preview.onState(state => {
    if (state.paneId ? state.paneId !== paneId : typeof desktop.preview.showPane === 'function') return;
    if (latest.current.status === 'starting' || latest.current.status === 'installing') return;
    if (state.externalLinkRequest) setExternalLink(state.externalLinkRequest);
    const patch: Partial<PreviewTab> = {};
    if (state.canGoBack !== undefined) patch.canGoBack = state.canGoBack;
    if (state.canGoForward !== undefined) patch.canGoForward = state.canGoForward;
    if (state.url) patch.currentUrl = state.url;
    if (state.nativePage !== undefined) patch.nativePage = state.nativePage;
    if (state.retryAttempt !== undefined) patch.retryAttempt = state.retryAttempt;
    if (state.retryDelay !== undefined) patch.retryDelay = state.retryDelay;
    if (state.pageColors !== undefined) patch.pageColors = state.pageColors;
    if (state.favicon !== undefined) patch.favicon = state.favicon;
    if (tab.kind === 'browser' && state.title) patch.title = state.title;
    if (state.error) { failed.current = true; patch.status = 'error'; patch.error = state.error; }
    else if (state.loading === true) { failed.current = false; patch.status = 'loading'; patch.error = undefined; }
    else if (state.loading === false) { failed.current = false; patch.status = 'ready'; patch.error = undefined; }
    if (Object.keys(patch).length) dispatch({ type: 'preview/update', id: tab.id, patch });
  }), [dispatch, paneId, tab.id, tab.kind]);

  useEffect(() => { failed.current = false; }, [url, tab.revision]);

  useEffect(() => {
    if (!enabled || !url) { void nativePaneBridge.hide(paneId); return; }
    let disposed = false;
    let shown = false;
    let frame: number | null = null;
    let lastBounds = '';
    let reporting = false;
    let pending = false;
    const fail = (cause: unknown) => {
      if (!disposed) { failed.current = true; dispatch({ type: 'preview/update', id: tab.id, patch: { status: 'error', error: runtimeFailureMessage(cause) } }); }
    };
    const report = async () => {
      if (disposed || !host.current) return;
      const rect = host.current.getBoundingClientRect();
      const sidebar = host.current.closest('aside')?.getBoundingClientRect();
      const grid = host.current.closest('.preview-grid')?.getBoundingClientRect();
      const left = Math.max(0, rect.left, sidebar?.left ?? 0);
      const top = Math.max(0, rect.top, grid?.top ?? 0);
      const right = Math.min(window.innerWidth, rect.right, sidebar?.right ?? window.innerWidth);
      const bottom = Math.min(window.innerHeight, rect.bottom, grid?.bottom ?? window.innerHeight);
      if (right - left < 1 || bottom - top < 1) {
        lastBounds = '';
        if (shown) { shown = false; await nativePaneBridge.hide(paneId); }
        return;
      }
      const bounds = { x: Math.round(left), y: Math.round(top), width: Math.round(right - left), height: Math.round(bottom - top) };
      const signature = JSON.stringify(bounds);
      if (signature !== lastBounds) {
        const result = await nativePaneBridge.bounds(paneId, bounds);
        if (!result.ok) throw new Error('error' in result && result.error ? String(result.error) : '无法更新小窗位置');
        lastBounds = signature;
      }
      if (disposed || shown) return;
      shown = true;
      // Loading can wait on the network; layout must keep following resize.
      void nativePaneBridge.show(paneId, url, tab.kind === 'browser' ? 'browser' : (tab.allowedPort ?? null), tab.revision ?? 0).then(result => {
        if (!result.ok) throw new Error('error' in result && result.error ? String(result.error) : '无法显示小窗');
      }).catch(fail);
    };
    const sync = () => {
      if (frame !== null) return;
      frame = window.requestAnimationFrame(() => {
        frame = null;
        if (reporting) { pending = true; return; }
        reporting = true;
        void report().catch(fail).finally(() => {
          reporting = false;
          if (!disposed && pending) { pending = false; sync(); }
        });
      });
    };
    const observer = new ResizeObserver(sync);
    if (host.current) observer.observe(host.current);
    const initialFrame = window.requestAnimationFrame(sync);
    window.addEventListener('resize', sync);
    window.addEventListener('scroll', sync, true);
    sync();
    return () => {
      disposed = true;
      observer.disconnect();
      if (frame !== null) window.cancelAnimationFrame(frame);
      window.cancelAnimationFrame(initialFrame);
      window.removeEventListener('resize', sync);
      window.removeEventListener('scroll', sync, true);
      void nativePaneBridge.hide(paneId);
    };
  }, [dispatch, enabled, paneId, url, tab.allowedPort, tab.id, tab.kind, tab.revision]);
  return <><div className="preview-grid-native sidebar-native-host" ref={host} aria-label={`${tab.title} 小窗内容`}>{children}</div><ConfirmDialog open={externalLink !== null} title="打开外部链接？" message={`在系统浏览器中打开：\n${externalLink ?? ''}`} confirmLabel="打开链接" onCancel={() => setExternalLink(null)} onConfirm={() => { const target = externalLink; setExternalLink(null); if (target) void desktop.preview.openExternal(target); }} /></>;
}
