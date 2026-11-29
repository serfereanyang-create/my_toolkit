import React, { useEffect, useRef, useState } from 'react';
import type { PreviewFileDescriptor, PreviewTab } from '../../types';
import type { AppAction } from '../../lib/state';
import { desktop } from '../../lib/ipc';

type Props = { tab: PreviewTab; dispatch: React.Dispatch<AppAction> };
type Metadata = { duration: number; width: number; height: number };

export function MediaPreview({ tab, dispatch }: Props) {
  const file = tab.descriptor as PreviewFileDescriptor;
  const mediaRef = useRef<HTMLMediaElement | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [openError, setOpenError] = useState<string | null>(null);
  const [metadata, setMetadata] = useState<Metadata | null>(null);
  const [retry, setRetry] = useState(0);
  const encodedPath = file.relativePath.replace(/\\/g, '/').split('/').map(encodeURIComponent).join('/');
  const source = `yoycode-preview://${file.token}/${encodedPath}?revision=${tab.revision ?? 0}&retry=${retry}`;
  const Player = String(tab.kind) === 'video' ? 'video' : 'audio';

  useEffect(() => {
    const media = mediaRef.current;
    if (media) media.src = source;
    setLoading(true);
    setError(null);
    setMetadata(null);
    setOpenError(null);
    dispatch({ type: 'preview/update', id: tab.id, patch: { status: 'loading', error: undefined } });
    return () => {
      if (!media) return;
      media.pause();
      media.removeAttribute('src');
      media.load();
    };
  }, [source, Player, tab.id, dispatch]);

  function loaded(event: React.SyntheticEvent<HTMLMediaElement>) {
    const media = event.currentTarget;
    const video = media as HTMLVideoElement;
    setMetadata({ duration: media.duration, width: video.videoWidth || 0, height: video.videoHeight || 0 });
    setLoading(false);
    setError(null);
    dispatch({ type: 'preview/update', id: tab.id, patch: { status: 'ready', error: undefined } });
  }

  function failed(event: React.SyntheticEvent<HTMLMediaElement>) {
    const media = event.currentTarget;
    if (!media.getAttribute('src')) return;
    const message = media.error?.code === 4
      ? '浏览器不支持此媒体格式或编码，请使用系统应用打开。'
      : media.error?.code === 3
        ? '无法解码媒体文件，请使用系统应用打开。'
        : '无法加载媒体文件，请重试或使用系统应用打开。';
    setLoading(false);
    setError(message);
    dispatch({ type: 'preview/update', id: tab.id, patch: { status: 'error', error: message } });
  }

  async function openInSystem() {
    setOpenError(null);
    try {
      const result = await desktop.preview.openExternal(file.absolutePath);
      if (!result.ok) throw new Error('无法使用系统应用打开此文件');
    } catch (cause) {
      setOpenError(cause instanceof Error ? cause.message : '无法使用系统应用打开此文件');
    }
  }

  return (
    <div className="media-preview" aria-busy={loading}>
      <Player
        key={source}
        ref={(media) => { mediaRef.current = media; }}
        className="media-preview-player"
        src={source}
        controls
        autoPlay={false}
        preload="metadata"
        playsInline
        aria-label={file.name}
        onLoadedMetadata={loaded}
        onError={failed}
      />
      {loading && <div className="preview-spinner" role="status" aria-label="加载媒体…" />}
      {error && (
        <div className="preview-error" role="alert">
          <p>{error}</p>
          <button type="button" className="btn-secondary preview-retry" onClick={() => setRetry((current) => current + 1)}>重试预览</button>
        </div>
      )}
      <div className="media-preview-info" aria-live="polite">
        <span>{file.name} · {formatSize(file.size)} · {file.ext.replace(/^\./, '').toUpperCase()}</span>
        {metadata && <span> · {formatDuration(metadata.duration)}{metadata.width > 0 && metadata.height > 0 ? ` · ${metadata.width} × ${metadata.height}` : ''}</span>}
      </div>
      <button type="button" className="btn-secondary" onClick={() => void openInSystem()}>用系统应用打开</button>
      {openError && <p className="preview-error-detail" role="alert">{openError}</p>}
    </div>
  );
}

function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function formatDuration(duration: number): string {
  if (!Number.isFinite(duration) || duration < 0) return '时长未知';
  const seconds = Math.floor(duration);
  const hours = Math.floor(seconds / 3600);
  const minutes = Math.floor((seconds % 3600) / 60);
  const remainder = String(seconds % 60).padStart(2, '0');
  return hours > 0 ? `${hours}:${String(minutes).padStart(2, '0')}:${remainder}` : `${minutes}:${remainder}`;
}
