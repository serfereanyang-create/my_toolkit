import { useCallback, useEffect, useState } from 'react';
import { Box, FolderOpen, Package, RefreshCw, Trash2 } from 'lucide-react';
import { EmptyState, SectionHeader } from './controls';
import { desktop, type EnvironmentEntry } from '../../lib/ipc';
import { ConfirmDialog } from '../ConfirmDialog';

type EnvironmentState = { currentPath: string; entries: EnvironmentEntry[] };

export function EnvironmentSettings({ onOpenWorkspace }: { onOpenWorkspace?: (path: string) => Promise<void> }) {
  const [state, setState] = useState<EnvironmentState | null>(null);
  const [loading, setLoading] = useState(true);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [error, setError] = useState('');
  const [removeTarget, setRemoveTarget] = useState<EnvironmentEntry | null>(null);

  const refresh = useCallback(() => {
    setLoading(true);
    setError('');
    const request = desktop.settingsIntegrations?.environments?.list?.();
    if (!request) {
      setState({ currentPath: '', entries: [] });
      setError('当前版本没有环境服务，请重新启动应用后重试。');
      setLoading(false);
      return;
    }
    request.then(setState).catch((failure: unknown) => {
      setState(null);
      setError(messageOf(failure));
    }).finally(() => setLoading(false));
  }, []);

  useEffect(() => { refresh(); }, [refresh]);

  async function addProject() {
    setError('');
    try {
      const picked = await desktop.settingsIntegrations.environments.pick();
      if (picked.canceled || !picked.path) return;
      await desktop.settingsIntegrations.environments.add(picked.path);
      refresh();
    } catch (failure) {
      setError(messageOf(failure));
    }
  }

  async function openProject(entry: EnvironmentEntry) {
    if (!entry.exists || busyId) return;
    setBusyId(entry.id);
    setError('');
    try {
      const result = await desktop.settingsIntegrations.environments.open(entry.id);
      if (onOpenWorkspace) await onOpenWorkspace(result.root);
      refresh();
    } catch (failure) {
      setError(messageOf(failure));
    } finally {
      setBusyId(null);
    }
  }

  async function refreshProject(entry: EnvironmentEntry) {
    setBusyId(entry.id);
    setError('');
    try {
      await desktop.settingsIntegrations.environments.refresh(entry.id);
      refresh();
    } catch (failure) {
      setError(messageOf(failure));
      refresh();
    } finally {
      setBusyId(null);
    }
  }

  async function removeProject(entry: EnvironmentEntry) {
    setBusyId(entry.id);
    setError('');
    try {
      await desktop.settingsIntegrations.environments.remove(entry.id);
      refresh();
    } catch (failure) {
      setError(messageOf(failure));
    } finally {
      setBusyId(null);
    }
  }

  async function confirmRemoveProject() {
    const target = removeTarget;
    if (!target) return;
    try {
      await removeProject(target);
    } finally {
      setRemoveTarget(null);
    }
  }

  return (
    <div className="settings-page">
      <h1 className="settings-page-title">环境</h1>
      <p className="settings-page-lead">本地环境会读取项目目录中的真实配置，帮助 YOYcode 选择工作区、包管理器和可用脚本。</p>

      <section className="settings-group">
        <SectionHeader
          title="项目环境"
          description={state?.currentPath ? <>当前工作区：<code>{state.currentPath}</code></> : '添加项目目录后，环境信息会保存在本机。'}
          action={<span className="settings-section-action"><button type="button" className="settings-icon-btn" aria-label="刷新环境" title="刷新环境" onClick={refresh} disabled={loading}><RefreshCw size={16} /></button><button type="button" className="settings-action-btn primary" onClick={() => void addProject()}><FolderOpen size={14} />添加项目</button></span>}
        />
        {loading && state === null && <EmptyState title="正在读取项目环境…" loading />}
        {!loading && state?.entries.length === 0 && <EmptyState icon={<Box size={18} />} title="尚无项目" description="添加项目后会自动读取 package.json、pyproject.toml、go.mod 或 Cargo.toml。" />}
        {state && state.entries.length > 0 && (
          <div className="settings-card settings-list-card">
            {state.entries.map((entry) => {
              const current = state.currentPath.toLowerCase() === entry.path.toLowerCase();
              return (
                <div key={entry.id} className={`app-row${entry.exists ? '' : ' app-row-disabled'}`}>
                  <span className="app-row-icon"><span className="settings-environment-icon"><Package size={18} /></span></span>
                  <div className="app-row-text">
                    <span className="app-row-title">{entry.name}{current && <span className="settings-status-badge">当前</span>}</span>
                    <span className="app-row-desc" title={entry.path}>{entry.path}</span>
                    <span className="app-row-desc">{entry.exists ? `${kindLabel(entry.kind)}${entry.packageManager ? ` · ${entry.packageManager}` : ''}${entry.scripts.length ? ` · ${entry.scripts.slice(0, 4).join('、')}` : ''}` : `目录不可用：${entry.error || '请刷新或移除'}`}</span>
                  </div>
                  <div className="app-row-control settings-row-actions">
                    <button type="button" className="settings-action-btn" disabled={!entry.exists || !!busyId || !onOpenWorkspace} onClick={() => void openProject(entry)}>{current ? '已打开' : '打开'}</button>
                    <button type="button" className="settings-icon-btn" aria-label={`刷新 ${entry.name}`} title="重新读取项目配置" disabled={busyId === entry.id} onClick={() => void refreshProject(entry)}><RefreshCw size={15} /></button>
                    <button type="button" className="settings-icon-btn" aria-label={`移除 ${entry.name}`} title="从环境列表移除" disabled={busyId === entry.id} onClick={() => setRemoveTarget(entry)}><Trash2 size={15} /></button>
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </section>
      {error && <div className="settings-error-row" role="alert"><span>{error}</span><button type="button" onClick={refresh}>重试</button></div>}
      <ConfirmDialog
        open={removeTarget !== null}
        title={`移除项目环境“${removeTarget?.name ?? ''}”？`}
        message={removeTarget ? `只会从 YOYcode 的环境列表中移除 ${removeTarget.path}，不会删除磁盘上的项目文件。` : ''}
        confirmLabel="移除环境"
        danger
        busy={removeTarget !== null && busyId === removeTarget.id}
        onCancel={() => { if (!busyId) setRemoveTarget(null); }}
        onConfirm={() => void confirmRemoveProject()}
      />
    </div>
  );
}

function kindLabel(kind: string): string {
  return ({ node: 'Node.js 项目', python: 'Python 项目', go: 'Go 项目', rust: 'Rust 项目', folder: '普通目录' } as Record<string, string>)[kind] || kind;
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error ?? '未知错误');
}
