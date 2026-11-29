import { useCallback, useEffect, useState } from 'react';
import { Laptop, Plus, RefreshCw, Server, Trash2, Wifi } from 'lucide-react';
import { EmptyState, SectionHeader } from './controls';
import { desktop, type SshConnection } from '../../lib/ipc';
import { ConfirmDialog } from '../ConfirmDialog';

type Draft = { label: string; host: string; user: string; port: string; identityFile: string };
type TestState = { busy: boolean; ok?: boolean; message?: string };

const EMPTY_DRAFT: Draft = { label: '', host: '', user: '', port: '22', identityFile: '' };

export function ConnectionsSettings({ onOpenConnection }: { onOpenConnection?: (id: string) => void }) {
  const [items, setItems] = useState<SshConnection[] | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [draft, setDraft] = useState<Draft>(EMPTY_DRAFT);
  const [saving, setSaving] = useState(false);
  const [testStates, setTestStates] = useState<Record<string, TestState>>({});
  const [removing, setRemoving] = useState<string | null>(null);
  const [removeTarget, setRemoveTarget] = useState<SshConnection | null>(null);

  const refresh = useCallback(() => {
    setLoading(true);
    setError('');
    const request = desktop.settingsIntegrations?.connections?.list?.();
    if (!request) {
      setItems([]);
      setError('当前版本没有连接服务，请重新启动应用后重试。');
      setLoading(false);
      return;
    }
    request.then(setItems).catch((failure: unknown) => {
      setItems(null);
      setError(messageOf(failure));
    }).finally(() => setLoading(false));
  }, []);

  useEffect(() => { refresh(); }, [refresh]);

  async function add(event: React.FormEvent) {
    event.preventDefault();
    if (!draft.host.trim() || saving) return;
    setSaving(true);
    setError('');
    try {
      await desktop.settingsIntegrations.connections.add({
        label: draft.label.trim() || draft.host.trim(),
        host: draft.host.trim(),
        user: draft.user.trim(),
        port: Number(draft.port) || 22,
        identityFile: draft.identityFile.trim(),
      });
      setDraft(EMPTY_DRAFT);
      refresh();
    } catch (failure) {
      setError(messageOf(failure));
    } finally {
      setSaving(false);
    }
  }

  async function test(item: SshConnection) {
    setTestStates((state) => ({ ...state, [item.id]: { busy: true } }));
    try {
      const result = await desktop.settingsIntegrations.connections.test(item.id);
      setTestStates((state) => ({ ...state, [item.id]: { busy: false, ok: result.ok, message: result.message } }));
    } catch (failure) {
      setTestStates((state) => ({ ...state, [item.id]: { busy: false, ok: false, message: messageOf(failure) } }));
    }
  }

  async function remove(item: SshConnection) {
    if (!item.editable || removing) return;
    setRemoving(item.id);
    try {
      await desktop.settingsIntegrations.connections.remove(item.id);
      refresh();
    } catch (failure) {
      setError(messageOf(failure));
    } finally {
      setRemoving(null);
    }
  }

  async function confirmRemove() {
    const target = removeTarget;
    if (!target) return;
    try {
      await remove(target);
    } finally {
      setRemoveTarget(null);
    }
  }

  return (
    <div className="settings-page">
      <h1 className="settings-page-title">连接</h1>
      <p className="settings-page-subtitle">管理 SSH 主机。已保存的主机会跨会话保留，用户目录中的 SSH 配置也会自动读取。</p>

      <SectionHeader
        title="SSH 连接"
        description="连接测试使用 BatchMode，不会弹出密码提示或阻塞应用。"
        action={<button type="button" className="settings-icon-btn" aria-label="刷新连接" title="刷新连接" onClick={refresh} disabled={loading}><RefreshCw size={16} /></button>}
      />

      <form className="settings-card settings-form-card" onSubmit={add}>
        <div className="settings-form-heading"><Plus size={16} />添加 SSH 主机</div>
        <div className="settings-form-grid">
          <label><span>名称</span><input className="settings-text-field" value={draft.label} onChange={(event) => setDraft({ ...draft, label: event.target.value })} placeholder="例如：家里服务器" /></label>
          <label><span>主机</span><input className="settings-text-field" value={draft.host} onChange={(event) => setDraft({ ...draft, host: event.target.value })} placeholder="example.com 或 192.168.1.10" required /></label>
          <label><span>用户</span><input className="settings-text-field" value={draft.user} onChange={(event) => setDraft({ ...draft, user: event.target.value })} placeholder="可选" /></label>
          <label><span>端口</span><input className="settings-text-field" type="number" min="1" max="65535" value={draft.port} onChange={(event) => setDraft({ ...draft, port: event.target.value })} /></label>
          <label className="settings-form-wide"><span>私钥路径</span><input className="settings-text-field" value={draft.identityFile} onChange={(event) => setDraft({ ...draft, identityFile: event.target.value })} placeholder="可选，例如 ~/.ssh/id_ed25519" /></label>
        </div>
        <div className="settings-form-actions"><button type="submit" className="settings-action-btn primary" disabled={saving || !draft.host.trim()}>{saving ? '保存中…' : '保存连接'}</button></div>
      </form>

      {error && <div className="settings-error-row" role="alert"><span>{error}</span><button type="button" onClick={refresh}>重试</button></div>}
      {loading && items === null && <EmptyState title="正在读取 SSH 连接…" loading />}
      {!loading && items?.length === 0 && <EmptyState icon={<Wifi size={18} />} title="还没有 SSH 连接" description="添加主机或在 ~/.ssh/config 中配置 Host 后会显示在这里。" />}
      {items && items.length > 0 && (
        <div className="settings-card settings-list-card">
          {items.map((item) => {
            const state = testStates[item.id];
            return (
              <div key={item.id} className="app-row">
                <span className="app-row-icon"><span className="settings-connection-icon"><Laptop size={18} /><span className="settings-connection-dot" /></span></span>
                <div className="app-row-text">
                  <span className="app-row-title">{item.label}{item.source === 'ssh-config' && <span className="settings-status-badge">SSH 配置</span>}</span>
                  <span className="app-row-desc"><Server size={12} />{item.user ? `${item.user}@` : ''}{item.host}:{item.port}{item.identityFile ? ` · ${item.identityFile}` : ''}</span>
                  {state?.message && <span className={`settings-test-result ${state.ok ? 'ok' : 'fail'}`} role={state.ok ? 'status' : 'alert'}>{state.message}</span>}
                </div>
                <div className="app-row-control settings-row-actions">
                  {onOpenConnection && <button type="button" className="settings-action-btn" onClick={() => onOpenConnection(item.id)}>打开终端</button>}
                  <button type="button" className="settings-action-btn" disabled={state?.busy} onClick={() => void test(item)}>{state?.busy ? '测试中…' : '测试连接'}</button>
                  {item.editable && <button type="button" className="settings-icon-btn" aria-label={`删除 ${item.label}`} title="删除连接" disabled={removing === item.id} onClick={() => setRemoveTarget(item)}><Trash2 size={15} /></button>}
                </div>
              </div>
            );
          })}
        </div>
      )}
      <ConfirmDialog
        open={removeTarget !== null}
        title={`删除 SSH 连接“${removeTarget?.label ?? ''}”？`}
        message={removeTarget ? `将从 YOYcode 的已保存连接中移除 ${removeTarget.user ? `${removeTarget.user}@` : ''}${removeTarget.host}:${removeTarget.port}。SSH 配置文件中的 Host 不会被修改。` : ''}
        confirmLabel="删除连接"
        danger
        busy={removeTarget !== null && removing === removeTarget.id}
        onCancel={() => { if (!removing) setRemoveTarget(null); }}
        onConfirm={() => void confirmRemove()}
      />
    </div>
  );
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error ?? '未知错误');
}
