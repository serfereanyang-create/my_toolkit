import { useEffect, useRef, useState } from 'react';
import { AppWindow, Chrome, RefreshCw } from 'lucide-react';
import type { ReactNode } from 'react';
import { EmptyState, SectionHeader } from './controls';
import { desktop } from '../../lib/ipc';

type BrowserId = 'chrome' | 'edge';
type ExtensionState = Awaited<ReturnType<typeof desktop.computer.detectBrowserExtension>>;

const EXTENSION_URLS: Record<BrowserId, string> = {
  chrome: 'https://chromewebstore.google.com/search/yoycode',
  edge: 'https://microsoftedge.microsoft.com/addons/search/yoycode',
};

type BrowserRowProps = {
  icon: ReactNode;
  name: string;
  status: ReactNode;
  control: ReactNode;
};

function BrowserRow({ icon, name, status, control }: BrowserRowProps) {
  return (
    <div className="app-row">
      <span className="app-row-icon">{icon}</span>
      <div className="app-row-text">
        <span className="app-row-name">{name}</span>
        <span className="app-row-status">{status}</span>
      </div>
      <div className="app-row-control">{control}</div>
    </div>
  );
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error ?? '未知错误');
}

export function BrowserSettings() {
  const [extensionState, setExtensionState] = useState<ExtensionState | null>(null);
  const [probeError, setProbeError] = useState('');
  const [storeError, setStoreError] = useState('');
  const [probeTick, setProbeTick] = useState(0);
  const [opening, setOpening] = useState<BrowserId | null>(null);
  const mounted = useRef(false);
  const probeRef = useRef(0);

  useEffect(() => {
    const probeId = ++probeRef.current;
    mounted.current = true;
    setExtensionState(null);
    setProbeError('');
    setStoreError('');
    desktop.computer.detectBrowserExtension()
      .then((result) => {
        if (mounted.current && probeRef.current === probeId) setExtensionState(result);
      })
      .catch((error: unknown) => {
        if (!mounted.current || probeRef.current !== probeId) return;
        setExtensionState(null);
        setProbeError(messageOf(error));
      });
    return () => {
      if (probeRef.current === probeId) mounted.current = false;
    };
  }, [probeTick]);

  async function openExtensionStore(browser: BrowserId) {
    if (opening || extensionState === null) return;
    setOpening(browser);
    setStoreError('');
    try {
      const result = await desktop.preview.openExternal(EXTENSION_URLS[browser]);
      if (!result.ok) throw new Error(result.error || '无法打开扩展商店');
    } catch (error) {
      if (mounted.current) setStoreError(`打开扩展商店失败：${messageOf(error)}`);
    } finally {
      if (mounted.current) setOpening(null);
    }
  }

  function isInstalled(browser: BrowserId): boolean {
    return extensionState?.extensions.some((item) => item.browser === browser) === true;
  }

  function extensionStatus(browser: BrowserId): ReactNode {
    if (extensionState === null && !probeError) {
      return <span role="status" aria-live="polite"><span className="status-dot status-dot-off" />检测中…</span>;
    }
    if (probeError) return <><span className="status-dot status-dot-off" />检测失败</>;
    return isInstalled(browser)
      ? <><span className="status-dot status-dot-on" />扩展已安装</>
      : <><span className="status-dot status-dot-off" />未安装浏览器扩展程序</>;
  }

  function extensionControl(browser: BrowserId) {
    const installed = isInstalled(browser);
    const browserName = browser === 'chrome' ? 'Google Chrome' : 'Microsoft Edge';
    return (
      <button
        type="button"
        className="settings-action-btn"
        aria-label={installed ? `${browserName} 扩展已安装` : `安装 ${browserName} 扩展`}
        disabled={extensionState === null || !!probeError || installed || !!opening}
        onClick={() => void openExtensionStore(browser)}
      >
        {opening === browser ? '打开中…' : installed ? '已安装' : '安装'}
      </button>
    );
  }

  return (
    <div className="settings-page">
      <h1 className="settings-page-title">浏览器</h1>
      <p className="settings-page-subtitle">查看真实的浏览器扩展状态，并打开对应的扩展商店。</p>

      <section className="settings-group">
        <SectionHeader
          title="浏览器扩展"
          description="扩展检测读取本机 Chrome 和 Edge 配置目录；安装动作会交给系统浏览器打开商店。"
          action={<button type="button" className="settings-icon-btn" aria-label="刷新浏览器扩展状态" title="刷新浏览器扩展状态" onClick={() => setProbeTick((tick) => tick + 1)} disabled={extensionState === null}><RefreshCw size={16} /></button>}
        />
        {(probeError || storeError) && (
          <div className="settings-error-row" role="alert">
            <span>{probeError ? `无法读取浏览器扩展状态：${probeError}` : storeError}</span>
            {probeError
              ? <button type="button" onClick={() => setProbeTick((tick) => tick + 1)}>重试</button>
              : <button type="button" onClick={() => setStoreError('')}>关闭</button>}
          </div>
        )}
        {extensionState === null && !probeError && <EmptyState title="正在检测浏览器扩展…" loading />}
        {extensionState !== null && (
          <div className="settings-card">
            <BrowserRow
              icon={<span className="app-icon app-icon-chrome"><Chrome size={20} /></span>}
              name="Google Chrome"
              status={extensionStatus('chrome')}
              control={extensionControl('chrome')}
            />
            <BrowserRow
              icon={<span className="app-icon app-icon-edge"><AppWindow size={20} /></span>}
              name="Microsoft Edge"
              status={extensionStatus('edge')}
              control={extensionControl('edge')}
            />
          </div>
        )}
      </section>

    </div>
  );
}
