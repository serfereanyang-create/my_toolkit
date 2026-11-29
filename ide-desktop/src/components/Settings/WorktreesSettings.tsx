import { useEffect, useId, useRef, useState } from 'react';
import { Archive, FolderOpen, FolderSearch, GitBranch, Plus, RefreshCw, RotateCcw } from 'lucide-react';
import { SettingsCard, SettingRow, Toggle, TextField, NumberField, SectionHeader, EmptyState } from './controls';
import { prefStr, prefBool, prefNum, type Prefs, type SavePref } from './prefs';
import { desktop } from '../../lib/ipc';
import './worktrees-settings.css';

type WorktreeList = Awaited<ReturnType<typeof desktop.worktrees.list>>;
type WorktreeEntry = WorktreeList['worktrees'][number];
type Action = 'refresh' | 'create' | 'open' | 'reveal' | 'archive' | 'restore';
type Busy = { kind: Action; id?: string };
type Props = {
  prefs: Prefs;
  savePref: SavePref;
  workspaceRoot?: string;
  onOpenWorktree?: (path: string) => Promise<void>;
};

const ACTION_LABELS: Record<Action, string> = {
  refresh: '读取工作树', create: '创建工作树', open: '打开工作树',
  reveal: '定位工作树', archive: '归档工作树', restore: '恢复工作树',
};

function errorMessage(reason: unknown): string {
  return reason instanceof Error ? reason.message : String(reason || '未知错误');
}

export function WorktreesSettings(props: Props) {
  return <WorktreesPage key={props.workspaceRoot ?? ''} {...props} />;
}

function WorktreesPage({ prefs, savePref, workspaceRoot, onOpenWorktree }: Props) {
  const root = prefStr(prefs, 'worktreeRoot', '');
  const autoDelete = prefBool(prefs, 'worktreeAutoDelete', true);
  const keepLimit = Math.max(1, Math.min(100, Math.trunc(prefNum(prefs, 'worktreeKeepLimit', 15))));
  const [data, setData] = useState<WorktreeList | null>(null);
  const [reading, setReading] = useState(true);
  const [listError, setListError] = useState('');
  const [stale, setStale] = useState(false);
  const [actionError, setActionError] = useState('');
  const [notice, setNotice] = useState('');
  const [name, setName] = useState('');
  const [busy, setBusy] = useState<Busy | null>(null);
  const mounted = useRef(false);
  const flight = useRef<object | null>(null);
  const refreshButton = useRef<HTMLButtonElement>(null);
  const returnFocus = useRef<Element | null>(null);
  const nameId = useId();
  const helpId = useId();
  const active = data?.worktrees.filter((entry) => entry.status === 'active') ?? [];
  const archived = data?.worktrees.filter((entry) => entry.status === 'archived') ?? [];
  const canMutate = !!data && !data.notRepo && !stale && !reading && !busy;

  async function readList(isCurrent: () => boolean) {
    setReading(true);
    try {
      const result = await desktop.worktrees.list();
      if (!isCurrent()) return;
      if (!result.ok && !result.notRepo) throw new Error(result.error || '读取工作树失败');
      setData(result);
      setListError('');
      setStale(false);
    } catch (reason) {
      if (!isCurrent()) return;
      setListError(errorMessage(reason));
      setStale(true);
    } finally {
      if (isCurrent()) setReading(false);
    }
  }

  async function run(kind: Action, entry?: WorktreeEntry) {
    if (!mounted.current || flight.current) return;
    if (kind !== 'refresh' && (!data || data.notRepo)) return;
    if (kind === 'create' && (!canMutate || !name.trim())) return;
    if (kind !== 'refresh' && kind !== 'create' && !entry) return;
    if (kind === 'open' && (!onOpenWorktree || entry?.status !== 'active')) return;
    if (kind === 'reveal' && entry?.status !== 'active') return;
    if (kind === 'archive' && (!canMutate || !entry?.managed || entry.current || entry.locked || entry.prunable || entry.status !== 'active')) return;
    if (kind === 'restore' && (!canMutate || !entry?.managed || entry.status !== 'archived')) return;

    const token = {};
    flight.current = token;
    const isCurrent = () => mounted.current && flight.current === token;
    const focused = document.activeElement;
    setBusy({ kind, id: entry?.id });
    if (kind !== 'refresh') {
      setActionError('');
      setNotice('');
    }
    try {
      if (kind === 'refresh') {
        await readList(isCurrent);
        return;
      }
      if (kind === 'open') {
        await onOpenWorktree!(entry!.path);
        return;
      }
      if (kind === 'reveal') {
        const result = await desktop.worktrees.reveal(entry!.id);
        if (isCurrent() && !result.ok) throw new Error(result.error || '无法在文件管理器中定位');
        return;
      }

      const result = kind === 'create'
        ? await desktop.worktrees.create({ name: name.trim() })
        : kind === 'archive'
          ? await desktop.worktrees.archive(entry!.id)
          : await desktop.worktrees.restore(entry!.id);
      if (!isCurrent()) return;
      if (!result.ok) throw new Error(result.error || `${ACTION_LABELS[kind]}失败`);
      if (result.entry) {
        const changed = result.entry;
        setData((previous) => previous && ({
          ...previous,
          worktrees: [...previous.worktrees.filter((item) => item.id !== changed.id), changed],
        }));
      }
      if (kind === 'create') setName('');
      setStale(true);
      const cleanup = result.cleanup;
      setNotice(`${kind === 'create' ? '已创建工作树' : kind === 'archive' ? '已归档，可从快照恢复' : '已恢复至原路径'}${
        cleanup && (cleanup.archived.length || cleanup.skipped.length)
          ? `；自动归档 ${cleanup.archived.length} 个，跳过 ${cleanup.skipped.length} 个不满足条件的工作树。`
          : '。'
      }`);
      await readList(isCurrent);
    } catch (reason) {
      if (isCurrent()) setActionError(`${ACTION_LABELS[kind]}失败：${errorMessage(reason)}`);
    } finally {
      if (isCurrent()) {
        returnFocus.current = focused;
        flight.current = null;
        setBusy(null);
      }
    }
  }

  useEffect(() => {
    mounted.current = true;
    void run('refresh');
    return () => {
      mounted.current = false;
      flight.current = null;
    };
  }, []);

  useEffect(() => {
    if (!busy && returnFocus.current) {
      const focused = returnFocus.current;
      returnFocus.current = null;
      if (!focused.isConnected && document.activeElement === document.body) refreshButton.current?.focus();
    }
  }, [busy]);

  function renderEntry(entry: WorktreeEntry) {
    const isArchived = entry.status === 'archived';
    const running = busy?.id === entry.id ? busy.kind : undefined;
    const archiveReason = entry.current ? '当前工作树不可归档' : entry.locked ? '已锁定的工作树不可归档' : entry.prunable ? '不可用的工作树不可归档' : '';
    return (
      <li key={entry.id} className="worktrees-entry">
        <div className="worktrees-entry-details">
          <div className="worktrees-entry-heading">
            <GitBranch size={16} aria-hidden="true" />
            <span className="worktrees-entry-name">{entry.name || '未命名工作树'}</span>
            <span className="worktrees-badge">{entry.managed ? '托管' : '外部'}</span>
            {entry.current && <span className="worktrees-badge">当前工作区</span>}
            {entry.locked && <span className="worktrees-badge">已锁定</span>}
            {entry.prunable && !isArchived && <span className="worktrees-badge">可清理</span>}
          </div>
          <p className="worktrees-path" title={entry.path}>{entry.path}</p>
          <p className="worktrees-entry-meta">
            <span>{entry.detached ? '分离 HEAD' : entry.branch || '未命名分支'}</span>
            {entry.head && <code title={entry.head}>{entry.head.slice(0, 7)}</code>}
            {isArchived && <span>已归档 · HEAD 快照</span>}
          </p>
        </div>
        <div className="worktrees-entry-actions">
          {!isArchived && <>
            <button type="button" className="worktrees-button" aria-label={`打开 ${entry.name}`} title={!onOpenWorktree ? '此窗口未提供打开工作树功能' : entry.path} disabled={!!busy || !onOpenWorktree} onClick={() => void run('open', entry)}>
              <FolderOpen size={14} aria-hidden="true" />{running === 'open' ? '打开中…' : '打开'}
            </button>
            <button type="button" className="worktrees-button" aria-label={`定位 ${entry.name}`} title="在文件管理器中显示" disabled={!!busy} onClick={() => void run('reveal', entry)}>
              <FolderSearch size={14} aria-hidden="true" />{running === 'reveal' ? '定位中…' : '定位'}
            </button>
          </>}
          {entry.managed && (isArchived
            ? <button type="button" className="worktrees-button" aria-label={`恢复 ${entry.name}`} title="从 HEAD 快照恢复到原路径" disabled={!canMutate} onClick={() => void run('restore', entry)}>
                <RotateCcw size={14} aria-hidden="true" />{running === 'restore' ? '恢复中…' : '恢复'}
              </button>
            : <button type="button" className="worktrees-button" aria-label={`归档 ${entry.name}`} title={archiveReason || '保存 HEAD 快照并归档干净的工作树'} disabled={!canMutate || !!archiveReason} onClick={() => void run('archive', entry)}>
                <Archive size={14} aria-hidden="true" />{running === 'archive' ? '归档中…' : '归档'}
              </button>)}
        </div>
      </li>
    );
  }

  return (
    <div className="settings-page worktrees-settings">
      <h1 className="settings-page-title">工作树</h1>
      <p className="worktrees-intro">在独立目录并行工作；托管工作树可归档，并从 HEAD 快照恢复。</p>
      <SettingsCard>
        <SettingRow title="工作树根目录" description="新工作树的存放目录。留空使用应用数据目录下的 worktrees。" control={<TextField label="工作树根目录" value={root} onChange={(value) => savePref({ worktreeRoot: value })} placeholder="默认位置" />} />
        <SettingRow title="自动归档旧工作树" description="每次创建后，按保留数量归档较旧、干净、非当前且未锁定的托管工作树。有修改、未跟踪或被忽略文件的目录会跳过；外部工作树不会自动处理。" control={<Toggle checked={autoDelete} onChange={(value) => savePref({ worktreeAutoDelete: value })} label="自动归档旧工作树" />} />
        <SettingRow title="保留的托管工作树数量" description="超限时先保存 HEAD 快照，再归档符合条件的工作树；可从下方恢复到原路径。跳过的工作树可能使数量暂时超限。" control={<NumberField label="保留的工作树数量" value={keepLimit} onChange={(value) => { if (Number.isInteger(value) && value >= 1 && value <= 100) savePref({ worktreeKeepLimit: value }); }} min={1} max={100} />} />
      </SettingsCard>

      <section className="settings-group" aria-label="创建工作树">
        <SectionHeader title="创建工作树" description="从当前 HEAD 创建分离工作树，不新建分支。" />
        <form className="worktrees-create" onSubmit={(event) => { event.preventDefault(); void run('create'); }}>
          <div className="worktrees-name-field">
            <label htmlFor={nameId}>名称</label>
            <input id={nameId} className="settings-text-field" aria-label="工作树名称" value={name} onChange={(event) => setName(event.target.value)} placeholder="例如：修复登录" aria-describedby={helpId} disabled={!!busy} autoComplete="off" />
          </div>
          <button type="submit" className="worktrees-button worktrees-create-button" disabled={!canMutate || !name.trim()}>
            <Plus size={15} aria-hidden="true" />{busy?.kind === 'create' ? '创建中…' : '创建工作树'}
          </button>
        </form>
        <p id={helpId} className="worktrees-help">{data?.rootDirectory ? <>存放位置：<span className="worktrees-path">{data.rootDirectory}</span></> : '名称用于识别工作树，实际目录由应用创建。'}</p>
      </section>

      {actionError && <div className="worktrees-message worktrees-error" role="alert">{actionError}</div>}
      {notice && <p className="worktrees-message" role="status">{notice}</p>}

      <section className="settings-group" aria-label="活动工作树" aria-busy={reading}>
        <SectionHeader title={`活动工作树${data && !data.notRepo ? `（${active.length}）` : ''}`} description={data?.repositoryRoot ? <span className="worktrees-path" title={data.repositoryRoot}>仓库：{data.repositoryRoot}</span> : workspaceRoot ? <span className="worktrees-path">工作区：{workspaceRoot}</span> : undefined} action={
          <button ref={refreshButton} type="button" className="worktrees-button" aria-label="刷新工作树" disabled={!!busy} onClick={() => void run('refresh')}>
            <RefreshCw size={15} aria-hidden="true" className={reading ? 'worktrees-spin' : undefined} />刷新
          </button>
        } />
        {listError && <div className="worktrees-message worktrees-error" role="alert">
          <span>读取工作树失败：{listError}</span>
          <button type="button" className="worktrees-button" disabled={!!busy} onClick={() => void run('refresh')}>重试</button>
        </div>}
        {data && (stale || reading) && <p className="worktrees-message" role="status">
          {reading ? '正在刷新，暂时显示上次读取的数据。' : '列表可能已过期，保留上次读取的数据；请重试刷新后再创建、归档或恢复。'}
        </p>}
        {!data && reading && <EmptyState title="正在读取当前仓库的工作树…" loading />}
        {data?.notRepo && <EmptyState title="当前工作区不是 Git 仓库" description="打开 Git 仓库后，可在这里创建和管理工作树。" />}
        {data && !data.notRepo && (active.length
          ? <ul className="worktrees-list">{active.map(renderEntry)}</ul>
          : <EmptyState title="暂无活动工作树" description="创建工作树后会显示在这里。" />)}
      </section>

      {data && !data.notRepo && <section className="settings-group" aria-label="已归档工作树">
        <SectionHeader title={`已归档（${archived.length}）`} description="恢复会从归档时的 HEAD 快照重建原目录。外部工作树仅支持打开和定位。" />
        {archived.length
          ? <ul className="worktrees-list">{archived.map(renderEntry)}</ul>
          : <EmptyState title="暂无已归档工作树" />}
      </section>}
    </div>
  );
}
