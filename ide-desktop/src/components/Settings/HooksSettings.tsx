import { AlertCircle, CheckCircle2, RefreshCw, Save, ShieldCheck } from 'lucide-react';
import { useEffect, useMemo, useState } from 'react';
import { desktop } from '../../lib/ipc';
import {
  DEFAULT_HOOK_TIMEOUT_MS,
  HOOK_PHASES,
  defaultHookConfig,
  normalizeHookConfig,
  type HookConfig,
  type HookPhase,
} from '../../lib/hooks';
import { EmptyState, NumberField, SectionHeader, SettingRow, SettingsCard, TextField, Toggle } from './controls';
import { ConfirmDialog } from '../ConfirmDialog';

const PHASE_INFO: Record<HookPhase, { title: string; description: string; effect: string }> = {
  beforeTool: { title: '执行工具前', description: '在工具获得批准后执行；命令返回非零状态会阻止这次工具调用。', effect: '可用于检查参数、项目状态或执行团队策略。' },
  afterTool: { title: '工具完成后', description: '在工具返回结果后执行；命令失败只记录诊断，不会覆盖工具结果。', effect: '可用于格式化、记录审计或刷新外部索引。' },
  onError: { title: '工具出错时', description: '工具执行失败或被前置钩子阻止时执行；命令失败不会掩盖原始错误。', effect: '可用于发送告警或保存失败上下文。' },
};

const emptyPhase = () => ({ enabled: true, command: '', timeoutMs: DEFAULT_HOOK_TIMEOUT_MS });

export function HooksSettings({ workspaceRoot }: { workspaceRoot?: string }) {
  const [config, setConfig] = useState<HookConfig>(() => defaultHookConfig());
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [dirty, setDirty] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [reloadConfirmOpen, setReloadConfirmOpen] = useState(false);
  const configuredCount = useMemo(() => HOOK_PHASES.filter((phase) => Boolean(config[phase]?.command.trim())).length, [config]);

  useEffect(() => {
    let cancelled = false;
    setLoading(true); setError(''); setNotice(''); setDirty(false);
    if (!workspaceRoot) { setLoading(false); setConfig(defaultHookConfig()); setError('请先打开工作区，再配置生命周期钩子。'); return () => { cancelled = true; }; }
    void desktop.hooks.get().then((next) => { if (!cancelled) setConfig(normalizeHookConfig(next)); })
      .catch((cause) => { if (!cancelled) setError(cause instanceof Error ? cause.message : String(cause)); })
      .finally(() => { if (!cancelled) setLoading(false); });
    return () => { cancelled = true; };
  }, [workspaceRoot]);

  const updatePhase = (phase: HookPhase, patch: Partial<NonNullable<HookConfig[HookPhase]>>) => {
    setConfig((current) => normalizeHookConfig({ ...current, [phase]: { ...emptyPhase(), ...current[phase], ...patch } }));
    setDirty(true); setNotice(''); setError('');
  };

  const readConfig = () => {
    setLoading(true); setError(''); setNotice('');
    void desktop.hooks.get().then((next) => { setConfig(normalizeHookConfig(next)); setDirty(false); })
      .catch((cause) => setError(cause instanceof Error ? cause.message : String(cause)))
      .finally(() => setLoading(false));
  };

  const reload = () => {
    if (dirty) { setReloadConfirmOpen(true); return; }
    readConfig();
  };

  const validate = async () => {
    setBusy(true); setError(''); setNotice('');
    try { const result = await desktop.hooks.validate(config); if (!result.ok) throw new Error(result.errors.join('；')); setNotice('配置检查通过，保存后会在下一次工具执行进程中生效。'); }
    catch (cause) { setError(cause instanceof Error ? cause.message : String(cause)); }
    finally { setBusy(false); }
  };

  const save = async () => {
    setBusy(true); setError(''); setNotice('');
    try {
      const result = await desktop.hooks.validate(config);
      if (!result.ok) throw new Error(result.errors.join('；'));
      const saved = await desktop.hooks.set(result.config);
      setConfig(normalizeHookConfig(saved)); setDirty(false); setNotice('已保存并应用；下一次工具执行会使用新的钩子配置。');
    } catch (cause) { setError(cause instanceof Error ? cause.message : String(cause)); }
    finally { setBusy(false); }
  };

  return (
    <div className="settings-page hooks-settings">
      <h1 className="settings-page-title">钩子</h1>
      <SectionHeader title="生命周期钩子" description="把工作区命令接入工具执行前、完成后和出错时的真实生命周期。" action={(
        <div className="settings-row-actions">
          <button type="button" className="settings-icon-btn" aria-label="刷新钩子配置" title="重新读取工作区配置" onClick={reload} disabled={loading || busy}><RefreshCw size={16} /></button>
          <button type="button" className="settings-action-btn" onClick={() => void validate()} disabled={loading || busy || !workspaceRoot}><ShieldCheck size={14} />检查</button>
          <button type="button" className="settings-action-btn primary" onClick={() => void save()} disabled={loading || busy || !dirty || !workspaceRoot}><Save size={14} />保存并应用</button>
        </div>
      )} />
      {error && <div className="settings-error-row" role="alert"><AlertCircle size={15} /><span>{error}</span></div>}
      {notice && <div className="settings-notice-row" role="status"><CheckCircle2 size={15} /><span>{notice}</span></div>}
      {loading ? <EmptyState title="正在读取钩子配置" description="从当前工作区加载 .aicode/hooks.json" loading /> : !workspaceRoot ? <EmptyState title="尚未打开工作区" description="打开工作区后才能保存和执行钩子。" /> : (
        <>
          <SettingsCard heading="运行开关">
            <SettingRow title="启用工具生命周期钩子" description={configuredCount ? `已配置 ${configuredCount} 个生命周期阶段，命令在工作区根目录执行。` : '启用后，下面配置的命令会进入真实工具执行链。'} control={<Toggle checked={config.enabled} onChange={(enabled) => { setConfig((current) => ({ ...current, enabled })); setDirty(true); setNotice(''); }} label="启用工具生命周期钩子" />} />
          </SettingsCard>
          <SettingsCard heading="生命周期阶段">
            {HOOK_PHASES.map((phase) => {
              const info = PHASE_INFO[phase]; const entry = config[phase] ?? emptyPhase();
              return <div className="hooks-phase-card" key={phase}>
                <div className="hooks-phase-head"><div><h3>{info.title}</h3><p>{info.description}</p></div><Toggle checked={Boolean(entry.enabled)} onChange={(enabled) => updatePhase(phase, { enabled })} label={`启用${info.title}钩子`} /></div>
                <SettingRow title="执行命令" description={info.effect} control={<TextField value={entry.command} onChange={(command) => updatePhase(phase, { command })} placeholder="例如：node .aicode/hooks/check.mjs" label={`${info.title}执行命令`} />} />
                <div className="hooks-phase-meta">
                  <NumberField
                    label={`${info.title}超时`}
                    value={entry.timeoutMs}
                    min={100}
                    max={120000}
                    suffix="ms"
                    onChange={() => undefined}
                    onCommit={(timeoutMs) => updatePhase(phase, { timeoutMs })}
                  />
                  <span>100–120000 ms，默认 5000 ms</span>
                  <code>AICODE_HOOK_PHASE · AICODE_HOOK_TOOL · AICODE_HOOK_EVENT</code>
                </div>
              </div>;
            })}
          </SettingsCard>
          <div className="settings-cta-panel hooks-help-panel"><strong>配置文件</strong><span>保存到当前工作区的 <code>.aicode/hooks.json</code>。命令可从环境变量读取结构化事件 JSON；密钥不会传给钩子进程。</span></div>
        </>
      )}
      <ConfirmDialog
        open={reloadConfirmOpen}
        title="放弃未保存的钩子修改？"
        message="重新读取会用工作区里的配置覆盖当前编辑内容。"
        confirmLabel="放弃修改并重新读取"
        onConfirm={() => { setReloadConfirmOpen(false); readConfig(); }}
        onCancel={() => setReloadConfirmOpen(false)}
      />
    </div>
  );
}
