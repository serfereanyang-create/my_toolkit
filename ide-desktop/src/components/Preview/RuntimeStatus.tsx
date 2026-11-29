import React, { useEffect, useState } from 'react';
import { PlayCircle, AlertCircle, Loader, PackagePlus, RefreshCw } from 'lucide-react';
import type { PreviewTab, ProjectDescriptor } from '../../types';
import type { AppAction } from '../../lib/state';
import { desktop } from '../../lib/ipc';
import { runtimeFailureMessage, runtimeRetryMode } from '../../lib/runtimePreview';

type Props = { tab: PreviewTab; dispatch: React.Dispatch<AppAction>; workspaceRoot: string };

export function RuntimeStatus({ tab, dispatch, workspaceRoot }: Props) {
  const desc = tab.descriptor as ProjectDescriptor;
  const retryMode = tab.runtimeAction ?? runtimeRetryMode(desc);
  const [logs, setLogs] = useState<string[]>([]);
  const logsEndRef = React.useRef<HTMLDivElement>(null);
  const logsContainerRef = React.useRef<HTMLDivElement>(null);
  const pendingLogs = React.useRef<string[]>([]);
  const flushFrame = React.useRef<number | null>(null);
  const nearBottom = React.useRef(true);
  const inFlight = React.useRef(false);

  useEffect(() => {
    return desktop.preview.onLog(({ token, line }) => {
      if (token === desc.token || token === 'install') {
        pendingLogs.current.push(line);
        if (flushFrame.current !== null) return;
        flushFrame.current = window.requestAnimationFrame(() => {
          flushFrame.current = null;
          const next = pendingLogs.current.splice(0);
          if (next.length) setLogs((prev) => [...prev, ...next].slice(-200));
        });
      }
    });
  }, [desc.token]);

  useEffect(() => () => {
    if (flushFrame.current !== null) window.cancelAnimationFrame(flushFrame.current);
    flushFrame.current = null;
    pendingLogs.current = [];
  }, []);

  useEffect(() => {
    if (!nearBottom.current) return;
    const frame = window.requestAnimationFrame(() => logsEndRef.current?.scrollIntoView({ behavior: 'auto', block: 'nearest' }));
    return () => window.cancelAnimationFrame(frame);
  }, [logs]);

  // Auto-start static sites that already have a built index.html
  useEffect(() => {
    if (tab.status === 'loading' && !tab.webUrl && desc.staticEntry && !desc.recommendedScript) {
      void run('static');
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  async function run(action: 'static' | 'dev' | 'install') {
    if (inFlight.current) return;
    inFlight.current = true;
    pendingLogs.current = [];
    setLogs([]);
    const update = (patch: Partial<PreviewTab>) => dispatch({ type: 'preview/update', id: tab.id, patch });
    let mode = action;
    update({ status: action === 'install' ? 'installing' : 'starting', runtimeAction: action, error: undefined, webUrl: undefined, allowedPort: undefined });
    try {
      if (action === 'install') {
        const result = await desktop.preview.installDeps(desc.relativePath || '.', desc.pkgManager);
        if (result.canceled) {
          update({ status: 'ready' });
          return;
        }
        if (!result.ok) throw new Error(`依赖安装失败${result.exitCode == null ? '' : `（退出码 ${result.exitCode}）`}`);
        mode = runtimeRetryMode(desc);
        update({ status: 'starting', runtimeAction: mode, descriptor: { ...desc, needsInstall: false, hasNodeModules: true } });
      }
      const result = mode === 'static'
        ? await desktop.preview.startStatic(desc.relativePath || '.', desc.token)
        : await desktop.preview.startDevServer(desc.relativePath || '.', desc.recommendedScript ?? 'dev', desc.pkgManager, desc.token);
      if (!result.ok || !Number.isInteger(result.port) || !result.port || result.port < 1 || result.port > 65535) {
        throw new Error(result.error || (mode === 'static' ? '静态预览启动失败' : '开发服务器启动失败'));
      }
      update({ status: 'loading', webUrl: `http://127.0.0.1:${result.port}/`, allowedPort: result.port, revision: (tab.revision ?? 0) + 1 });
    } catch (cause) {
      update({ status: 'error', error: runtimeFailureMessage(cause) });
    } finally {
      inFlight.current = false;
    }
  }

  // If already serving (webUrl is set), the native view is shown — render transparent overlay
  if (tab.webUrl && (tab.status === 'loading' || tab.status === 'ready')) {
    return <div className="preview-web-active" aria-label="Web 预览加载中" />;
  }

  return (
    <div className="runtime-status" aria-busy={tab.status === 'starting' || tab.status === 'installing'}>
      <div className="runtime-status-header">
        <span className="runtime-name">{desc.name}</span>
        <span className="runtime-framework">{desc.framework}</span>
      </div>

      {(tab.status === 'starting' || tab.status === 'installing') && (
        <div className="runtime-status-body">
          <Loader size={20} className="spin" />
          <span>{tab.status === 'installing' ? '安装依赖…' : retryMode === 'static' ? '启动静态预览…' : '启动开发服务器…'}</span>
          {logs.length > 0 && (
            <div className="runtime-logs" ref={logsContainerRef} onScroll={(event) => {
              const node = event.currentTarget;
              nearBottom.current = node.scrollHeight - node.scrollTop - node.clientHeight < 48;
            }}>
              {logs.map((line, i) => <div key={i} className="runtime-log-line">{line}</div>)}
              <div ref={logsEndRef} />
            </div>
          )}
        </div>
      )}

      {tab.status === 'error' && (
        <div className="runtime-status-body" role="alert">
          <AlertCircle size={20} className="text-error" />
          <span className="text-error">{tab.error || '启动失败'}</span>
          <button type="button" className="btn-primary" onClick={() => void run(retryMode)}>
            <RefreshCw size={14} /> {retryMode === 'install' ? '重试安装依赖' : retryMode === 'static' ? '重试静态预览' : '重试开发服务器'}
          </button>
        </div>
      )}

      {tab.status === 'ready' && (
        <div className="runtime-status-body">
          {desc.needsInstall ? (
            <>
              <PackagePlus size={22} opacity={0.6} />
              <p>项目缺少 node_modules</p>
              <p className="runtime-detail">包管理器：{desc.pkgManager}</p>
              <button type="button" className="btn-primary" onClick={() => void run('install')}>
                <PackagePlus size={14} /> 安装依赖并运行
              </button>
              {desc.staticEntry && (
                <button type="button" className="btn-secondary" onClick={() => void run('static')}>
                  <PlayCircle size={14} /> 仅预览构建产物
                </button>
              )}
            </>
          ) : (
            <>
              <PlayCircle size={22} opacity={0.6} />
              <p>Web 应用：{desc.recommendedScript ? `npm run ${desc.recommendedScript}` : '静态站点'}</p>
              <button type="button" className="btn-primary" onClick={() => void run(runtimeRetryMode(desc))}>
                <PlayCircle size={14} /> 运行
              </button>
            </>
          )}
        </div>
      )}
    </div>
  );
}
