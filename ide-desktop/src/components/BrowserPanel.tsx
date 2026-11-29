import { useState, useRef, useEffect, useCallback } from 'react';
import { X, Globe, RefreshCw, ChevronLeft, ChevronRight, Home, ExternalLink, MousePointer2 } from 'lucide-react';
import { desktop } from '../lib/ipc';
import type { BrowserAnnotation } from '../types';
import { cleanIpcError } from '../lib/actionFailure';

/*
 * BrowserPanel — 内置浏览器面板。
 *
 * 拖宽方案：用 setPointerCapture 在标题栏左边缘处理 resize，
 * 因为 WebContentsView 原生层覆盖了 React DOM，绝对定位的 resize handle
 * 会被原生视图遮挡。标题栏在原生视图上方，可以正常响应指针事件。
 */

export function BrowserPanel({
  open,
  width,
  onClose,
  onWidthChange,
  initialUrl,
  onAnnotation,
}: {
  open: boolean;
  width: number;
  onClose: () => void;
  onWidthChange: (width: number) => void;
  initialUrl?: string;
  onAnnotation?: (annotation: BrowserAnnotation) => void;
}) {
  const DEFAULT_URL = 'https://www.bing.com';
  const [currentUrl, setCurrentUrl] = useState(initialUrl || DEFAULT_URL);
  const [inputUrl, setInputUrl] = useState(initialUrl || DEFAULT_URL);
  const [canBack, setCanBack] = useState(false);
  const [canForward, setCanForward] = useState(false);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [annotationActive, setAnnotationActive] = useState(false);
  const annotationSeen = useRef(0);
  const desiredUrlRef = useRef('');
  const viewportRef = useRef<HTMLDivElement | null>(null);
  const observerRef = useRef<ResizeObserver | null>(null);
  const boundsFrame = useRef<number | null>(null);
  const lastBounds = useRef('');
  const widthFrame = useRef<number | null>(null);
  const pendingWidth = useRef(width);

  // Drag-resize state (using pointer capture — works above the native WebContentsView)
  const dragging = useRef(false);
  const startX = useRef(0);
  const startW = useRef(0);

  const onPointerDown = useCallback((e: React.PointerEvent) => {
    dragging.current = true;
    startX.current = e.clientX;
    startW.current = width;
    (e.target as HTMLElement).setPointerCapture(e.pointerId);
    e.preventDefault();
  }, [width]);

  const onPointerMove = useCallback((e: React.PointerEvent) => {
    if (!dragging.current) return;
    const delta = startX.current - e.clientX;
    const next = Math.max(320, Math.min(1200, startW.current + delta));
    pendingWidth.current = next;
    if (widthFrame.current === null) widthFrame.current = window.requestAnimationFrame(() => {
      widthFrame.current = null;
      onWidthChange(pendingWidth.current);
    });
  }, [onWidthChange]);

  const onPointerUp = useCallback(() => {
    if (widthFrame.current !== null) { window.cancelAnimationFrame(widthFrame.current); widthFrame.current = null; onWidthChange(pendingWidth.current); }
    dragging.current = false;
  }, [onWidthChange]);

  // Position the native WebContentsView over our transparent viewport div
  const syncBounds = useCallback(() => {
    if (boundsFrame.current !== null) return;
    boundsFrame.current = window.requestAnimationFrame(() => {
      boundsFrame.current = null;
      const el = viewportRef.current;
      if (!el) return;
      const rect = el.getBoundingClientRect();
      const bounds = { x: Math.max(0, Math.round(rect.left)), y: Math.max(0, Math.round(rect.top)), width: Math.max(0, Math.round(rect.width)), height: Math.max(0, Math.round(rect.height)) };
      const signature = JSON.stringify(bounds);
      if (signature === lastBounds.current) return;
      lastBounds.current = signature;
      void desktop.preview.setBounds(bounds).catch(cause => { lastBounds.current = ''; setError(cleanIpcError(cause)); });
    });
  }, []);

  // Show/hide the native view as panel opens/closes
  useEffect(() => {
    if (!open) {
      if (boundsFrame.current !== null) { window.cancelAnimationFrame(boundsFrame.current); boundsFrame.current = null; }
      lastBounds.current = '';
      void desktop.preview.hide().catch(() => {});
      return;
    }
    setError('');
    const t = setTimeout(() => {
      syncBounds();
      void (desktop.preview.show as (url: string, allowedPort?: number | string) => Promise<{ ok?: boolean; error?: string } | undefined>)(currentUrl, 'browser').then((result) => {
        if (result?.ok === false) {
          setLoading(false);
          setError(cleanIpcError(result.error || '网页加载失败'));
        }
      }).catch((cause) => { setLoading(false); setError(cleanIpcError(cause)); });
    }, 50);
    return () => clearTimeout(t);
  }, [open]); // eslint-disable-line react-hooks/exhaustive-deps

  // Re-sync bounds on resize/layout changes
  useEffect(() => {
    if (!open || !viewportRef.current) return;
    observerRef.current = new ResizeObserver(() => syncBounds());
    observerRef.current.observe(viewportRef.current);
    return () => observerRef.current?.disconnect();
  }, [open, syncBounds]);

  // Also sync bounds on width change
  useEffect(() => {
    if (open) syncBounds();
  }, [width, open, syncBounds]);

  // Listen for navigation state changes from the native view
  useEffect(() => {
    if (!open) return;
    const unsub = desktop.preview.onState((state) => {
      if (state.paneId) return;
      setCanBack(state.canGoBack ?? false);
      setCanForward(state.canGoForward ?? false);
      if (state.loading !== undefined) setLoading(state.loading);
      if (state.url) {
        const nextUrl = new URL(state.url).href;
        if (desiredUrlRef.current && nextUrl !== desiredUrlRef.current) return;
        setCurrentUrl(state.url);
        setInputUrl(state.url);
        if (desiredUrlRef.current === nextUrl) desiredUrlRef.current = '';
        setError('');
      }
      if (state.error) {
        setError(state.error);
        setLoading(false);
      }
    });
    return unsub;
  }, [open]);

  // Hide on unmount
  useEffect(() => {
    return () => {
      if (boundsFrame.current !== null) window.cancelAnimationFrame(boundsFrame.current);
      if (widthFrame.current !== null) window.cancelAnimationFrame(widthFrame.current);
      void desktop.preview.hide().catch(() => {});
    };
  }, []);

  useEffect(() => {
    if (!annotationActive) return;
    let disposed = false;
    const poll = async () => {
      try {
        const result = await desktop.preview.annotationState();
        if (disposed || result.ok === false) return;
        if (result.latest && (result.updatedAt ?? 0) > annotationSeen.current) {
          annotationSeen.current = result.updatedAt ?? Date.now();
          onAnnotation?.(result.latest);
        }
        if (result.active === false && !disposed) setAnnotationActive(false);
    } catch { /* navigation may recreate the page; the next poll retries */ }
    };
    void poll();
    const timer = window.setInterval(() => void poll(), 300);
    return () => { disposed = true; window.clearInterval(timer); };
  }, [annotationActive, onAnnotation]);

  async function toggleAnnotation() {
    const next = !annotationActive;
    try {
      const result = await desktop.preview.annotation(next ? 'start' : 'stop');
      if (result.ok === false) { setError('注释模式操作失败'); return; }
      annotationSeen.current = 0;
      setAnnotationActive(next);
    } catch (cause) { setError(cleanIpcError(cause)); }
  }

  async function navigateControl(action: 'back' | 'forward' | 'reload') {
    desiredUrlRef.current = action === 'reload' && currentUrl ? new URL(currentUrl).href : '';
    setError('');
    setLoading(true);
    try {
      const result = action === 'back' ? await desktop.preview.back() : action === 'forward' ? await desktop.preview.forward() : await desktop.preview.reload();
      if (result?.ok === false) throw new Error('网页操作失败');
    } catch (cause) {
      setLoading(false);
      setError(cleanIpcError(cause));
    }
  }

  async function navigate(url: string) {
    let target = url.trim();
    if (!target) return;
    if (!target.startsWith('http://') && !target.startsWith('https://')) {
      if (target.includes('.') && !target.includes(' ')) {
        target = 'https://' + target;
      } else {
        target = `https://www.bing.com/search?q=${encodeURIComponent(target)}`;
      }
    }
    setInputUrl(target);
    setCurrentUrl(target);
    desiredUrlRef.current = new URL(target).href;
    setLoading(true);
    setError('');
    try {
      const result = await (desktop.preview.show as (url: string, allowedPort?: number | string) => Promise<{ ok?: boolean; error?: string } | undefined>)(target, 'browser');
      if (result?.ok === false) throw new Error(result.error || '网页加载失败');
    } catch (cause) {
      setLoading(false);
      setError(cleanIpcError(cause));
    }
  }

  function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    const form = e.currentTarget as HTMLFormElement;
    const value = new FormData(form).get('url');
    void navigate(typeof value === 'string' ? value : inputUrl);
  }

  if (!open) return null;

  return (
    <aside className="browser-panel" style={{ width }}>
      {/* Resize handle embedded IN the header (above native WebContentsView layer) */}
      <div
        className="browser-resize-handle"
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={onPointerUp}
        onPointerCancel={onPointerUp}
      />

      <div className="browser-header">
        <div className="browser-nav-btns">
          <button className="icon-button" title="后退" disabled={!canBack}
          onClick={() => { void navigateControl('back'); }}>
            <ChevronLeft size={15} />
          </button>
          <button className="icon-button" title="前进" disabled={!canForward}
            onClick={() => { void navigateControl('forward'); }}>
            <ChevronRight size={15} />
          </button>
          <button className={`icon-button${loading ? ' spin-icon' : ''}`} title="刷新"
            onClick={() => { void navigateControl('reload'); }}>
            <RefreshCw size={14} />
          </button>
          <button className="icon-button" title="主页" onClick={() => void navigate(DEFAULT_URL)}>
            <Home size={14} />
          </button>
        </div>

        <form className="browser-urlbar" onSubmit={handleSubmit}>
          <Globe size={13} style={{ flexShrink: 0, opacity: 0.5 }} />
          <input
            type="text"
            name="url"
            value={inputUrl}
            onChange={(e) => setInputUrl(e.target.value)}
            onFocus={(e) => e.target.select()}
            placeholder="输入网址或搜索内容…"
            spellCheck={false}
          />
        </form>

        <div style={{ display: 'flex', gap: 2 }}>
          <button className={`icon-button${annotationActive ? ' active' : ''}`} title={annotationActive ? '关闭注释模式' : '开启注释模式'} aria-label={annotationActive ? '关闭注释模式' : '开启注释模式'} aria-pressed={annotationActive}
            onClick={() => void toggleAnnotation()}>
            <MousePointer2 size={14} />
          </button>
          <button className="icon-button" title="在系统浏览器中打开"
            onClick={() => { void desktop.preview.openExternal(currentUrl).catch((cause) => setError(cleanIpcError(cause))); }}>
            <ExternalLink size={14} />
          </button>
          <button className="icon-button" title="关闭"
            onClick={() => { void desktop.preview.hide().catch(() => {}); onClose(); }}>
            <X size={15} />
          </button>
        </div>
      </div>

      {error && (
        <div className="browser-error" role="alert">
          <span>网页加载失败：{error}</span>
          <button type="button" onClick={() => void navigate(currentUrl)}>重试</button>
        </div>
      )}

      {/* Transparent viewport — native WebContentsView positioned over this */}
      <div className="browser-viewport" ref={viewportRef} />
    </aside>
  );
}
