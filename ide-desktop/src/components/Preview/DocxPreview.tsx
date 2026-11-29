import React, { useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { PreviewTab } from '../../types';
import type { AppAction } from '../../lib/state';
import { desktop } from '../../lib/ipc';
import { FileText, RefreshCw } from 'lucide-react';

type Props = { tab: PreviewTab; dispatch: React.Dispatch<AppAction>; workspaceRoot: string };

export function DocxPreview({ tab, dispatch, workspaceRoot }: Props) {
  const containerRef = useRef<HTMLDivElement>(null);
  const wrapperRef = useRef<HTMLDivElement>(null);
  const [pageWidth, setPageWidth] = useState(0);
  const [fitScale, setFitScale] = useState(1);
  const [loaded, setLoaded] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useLayoutEffect(() => {
    if (!loaded || !wrapperRef.current || !containerRef.current) return;
    const measure = () => {
      const pages = [...containerRef.current!.querySelectorAll<HTMLElement>('section.docx-preview-doc')];
      if (!pages.length) return;
      const pageStyle = getComputedStyle(pages[0].parentElement!);
      const width = Math.max(...pages.map(page => page.offsetWidth)) + (parseFloat(pageStyle.paddingLeft) || 0) + (parseFloat(pageStyle.paddingRight) || 0);
      const wrapperStyle = getComputedStyle(wrapperRef.current!);
      const available = wrapperRef.current!.clientWidth - (parseFloat(wrapperStyle.paddingLeft) || 0) - (parseFloat(wrapperStyle.paddingRight) || 0);
      if (width > 0 && available > 0) { setPageWidth(width); setFitScale(Math.min(1, available / width)); }
    };
    const observer = new ResizeObserver(measure);
    observer.observe(wrapperRef.current);
    measure();
    return () => observer.disconnect();
  }, [loaded]);

  useEffect(() => {
    let cancelled = false;
    setLoaded(false);
    setError(null);

    async function render() {
      try {
        const result = await desktop.preview.readDocx(
          tab.descriptor.relativePath,
          (tab.descriptor as { token: string }).token,
        );
        if (cancelled) return;
        if (!result.ok || !result.buffer) {
          setError(result.error ?? '无法读取文件');
          return;
        }

        // docx-preview is a browser library loaded via dynamic import
        const { renderAsync } = await import('docx-preview');
        if (!containerRef.current || cancelled) return;
        containerRef.current.innerHTML = '';

        const arrayBuf = result.buffer instanceof ArrayBuffer
          ? result.buffer
          : new Uint8Array(result.buffer as unknown as ArrayBufferLike).buffer;

        await renderAsync(arrayBuf, containerRef.current, undefined, {
          className:        'docx-preview-doc',
          inWrapper:        true,
          ignoreWidth:      false,
          ignoreHeight:     false,
          ignoreFonts:      false,
          breakPages:       true,
          useBase64URL:     false,
          renderChanges:    false,
          renderHeaders:    true,
          renderFooters:    true,
          renderFootnotes:  true,
          renderEndnotes:   true,
          experimental:     false,
        });
        if (!cancelled) {
          setLoaded(true);
          dispatch({ type: 'preview/update', id: tab.id, patch: { status: 'ready' } });
        }
      } catch (err) {
        if (!cancelled) {
          const msg = err instanceof Error ? err.message : String(err);
          setError(msg);
          dispatch({ type: 'preview/update', id: tab.id, patch: { status: 'error', error: msg } });
        }
      }
    }

    void render();
    return () => { cancelled = true; };
    // `revision` is what makes an agent's edit to this .docx actually re-render.
    // The deps used to be [relativePath, relativePath] — the same value twice,
    // which also meant React saw a 1-element dep list and the effect could never
    // re-run for any other reason. `token` is a fresh token per describe, but
    // the pane keeps its original one, so it is stable here.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tab.descriptor.relativePath, (tab.descriptor as { token?: string }).token, tab.revision]);

  if (error) {
    return (
      <div className="preview-error" role="alert">
        <FileText size={36} opacity={0.3} />
        <p>无法渲染文档</p>
        <p className="preview-error-detail">{error}</p>
        <button type="button" className="btn-secondary preview-retry" onClick={() => {
          setError(null);
          setLoaded(false);
          dispatch({ type: 'preview/update', id: tab.id, patch: { status: 'loading', error: undefined, revision: (tab.revision ?? 0) + 1 } });
        }}><RefreshCw size={13} />重试预览</button>
      </div>
    );
  }

  return (
    <div
      ref={wrapperRef}
      className={`docx-preview-wrapper ${tab.fitWidth ? 'fit-width' : ''}`}
    >
      {!loaded && <div className="preview-spinner" aria-label="渲染文档…" />}
      <div ref={containerRef} className="docx-preview-container" style={{ width: pageWidth || undefined, maxWidth: 'none', zoom: tab.fitWidth ? fitScale : tab.zoom }} />
    </div>
  );
}
