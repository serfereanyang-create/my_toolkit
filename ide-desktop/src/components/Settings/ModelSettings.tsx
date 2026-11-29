import { useEffect, useMemo, useState } from 'react';
import { Boxes, Eye, EyeOff, Pencil, Plus, Trash2, Check, X, Plug, Loader2, ChevronDown, ChevronRight } from 'lucide-react';
import type { ApiFormat, CustomModel, CustomModelCapability, CustomModelInputType, DesktopSettings, ProviderConfig, ProviderVendor, ReasoningEffort } from '../../types';
import { desktop } from '../../lib/ipc';
import type { ConnectivityResult } from '../../lib/ipc';
import { ConfirmDialog } from '../ConfirmDialog';
import { SelectPill, TextField, EmptyState } from './controls';

/*
 * 模型设置 — manage custom model providers. Each custom provider has a base URL,
 * a wire format (OpenAI /chat/completions or Anthropic /messages), an encrypted
 * API key, and a catalog of selectable models. Everything persists through the
 * normal settings store (providers array) + secret store (per-provider key).
 */

const API_FORMAT_OPTIONS: { value: ApiFormat; label: string }[] = [
  { value: 'openai-chat', label: 'OpenAI Chat (/chat/completions)' },
  { value: 'openai-responses', label: 'OpenAI Responses (/responses)' },
  { value: 'anthropic-messages', label: 'Anthropic Messages (/messages)' },
  { value: 'gemini-generative', label: 'Gemini Generative (/generateContent)' },
];

const VENDOR_OPTIONS: { value: ProviderVendor; label: string }[] = [
  { value: 'custom', label: '自定义' },
  { value: 'openai', label: 'OpenAI' },
  { value: 'anthropic', label: 'Anthropic' },
  { value: 'google', label: 'Gemini / Google' },
  { value: 'xai', label: 'Grok / xAI' },
  { value: 'zhipu', label: 'GLM / 智谱' },
  { value: 'moonshot', label: 'Kimi / Moonshot' },
  { value: 'deepseek', label: 'DeepSeek' },
];

/**
 * 厂商预设：选择厂商一键填充官方端点、协议格式和常用模型目录。
 * CLI 侧会按端点/模型自动识别厂商并应用推理参数适配。
 */
const VENDOR_PRESETS: Record<string, { baseUrl: string; apiFormat: ApiFormat; models: string[] }> = {
  openai: { baseUrl: 'https://api.openai.com/v1', apiFormat: 'openai-chat', models: ['gpt-5.6-sol', 'gpt-5.5', 'gpt-5-mini', 'o4-mini'] },
  anthropic: { baseUrl: 'https://api.anthropic.com/v1', apiFormat: 'anthropic-messages', models: ['claude-sonnet-4-5', 'claude-opus-4-1', 'claude-haiku-4-5'] },
  google: { baseUrl: 'https://generativelanguage.googleapis.com/v1beta', apiFormat: 'gemini-generative', models: ['gemini-2.5-pro', 'gemini-2.5-flash'] },
  xai: { baseUrl: 'https://api.x.ai/v1', apiFormat: 'openai-chat', models: ['grok-4-fast', 'grok-4', 'grok-3-mini'] },
  zhipu: { baseUrl: 'https://open.bigmodel.cn/api/paas/v4', apiFormat: 'openai-chat', models: ['glm-5.3', 'glm-4.6', 'glm-4.5-air'] },
  moonshot: { baseUrl: 'https://api.moonshot.cn/v1', apiFormat: 'openai-chat', models: ['kimi-k2-thinking', 'kimi-k2-turbo-preview', 'kimi-k2-0905-preview'] },
  deepseek: { baseUrl: 'https://api.deepseek.com/v1', apiFormat: 'openai-chat', models: ['deepseek-chat', 'deepseek-reasoner'] },
};

function applyVendorPreset(vendor: ProviderVendor): Partial<ProviderConfig> {
  const preset = VENDOR_PRESETS[vendor];
  if (!preset) return { vendor };
  return {
    vendor,
    baseUrl: preset.baseUrl,
    apiFormat: preset.apiFormat,
    models: preset.models.map((id) => ({ id })),
  };
}

function newProviderId() {
  return `custom_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
}

function isCustom(p: ProviderConfig) {
  return p.type === 'custom';
}

/**
 * One-line identity for the provider rail. Providers frequently share the
 * default "新供应商" label, so the endpoint host (or the model when no URL is
 * configured yet) is the only reliable way to tell two entries apart.
 */
function providerSubtitle(provider: ProviderConfig): string {
  const model = provider.model?.trim();
  const host = (() => {
    const raw = provider.baseUrl?.trim();
    if (!raw) return '';
    try {
      return new URL(raw).host;
    } catch {
      return raw.replace(/^https?:\/\//, '').replace(/\/.*$/, '');
    }
  })();
  if (host && model) return `${host} · ${model}`;
  return host || model || '未配置端点';
}

export function ModelSettings({ settings, onSave, onSaveKey }: {
  settings: DesktopSettings;
  onSave: (settings: DesktopSettings) => void;
  onSaveKey: (providerId: string, apiKey: string) => Promise<void>;
}) {
  const customProviders = useMemo(() => settings.providers.filter(isCustom), [settings.providers]);
  const [activeId, setActiveId] = useState<string>(customProviders[0]?.id ?? '');

  // Keep a valid selection as the provider list changes.
  useEffect(() => {
    if (!customProviders.some((p) => p.id === activeId)) {
      setActiveId(customProviders[0]?.id ?? '');
    }
  }, [customProviders, activeId]);

  const active = customProviders.find((p) => p.id === activeId) ?? null;

  function updateProvider(id: string, patch: Partial<ProviderConfig>) {
    onSave({
      ...settings,
      providers: settings.providers.map((p) => (p.id === id ? { ...p, ...patch } : p)),
    });
  }

  function addProvider() {
    const id = newProviderId();
    const provider: ProviderConfig = {
      id,
      type: 'custom',
      label: '新供应商',
      model: '',
      baseUrl: '',
      apiFormat: 'openai-chat',
      models: [],
    };
    onSave({ ...settings, providers: [...settings.providers, provider] });
    setActiveId(id);
  }

  function removeProvider(id: string) {
    const remaining = settings.providers.filter((p) => p.id !== id);
    // If the removed provider was active for chat, fall back to the first one.
    const activeProviderId = settings.activeProviderId === id
      ? (remaining[0]?.id ?? '')
      : settings.activeProviderId;
    onSave({ ...settings, providers: remaining, activeProviderId });
  }

  return (
    <div className="settings-page model-settings">
      <h1 className="settings-page-title">模型设置</h1>
      <p className="settings-page-subtitle">管理自定义模型供应商，配置后可在聊天时选择使用。</p>

      <div className="model-settings-body">
        <aside className="model-provider-rail">
          <div className="model-provider-rail-head">自定义供应商</div>
          <div className="model-provider-list">
            {customProviders.map((provider) => (
              <button
                key={provider.id}
                className={`model-provider-item ${provider.id === activeId ? 'active' : ''}`}
                onClick={() => setActiveId(provider.id)}
                title={provider.baseUrl ? `${provider.label || '未命名'} — ${provider.model || '未指定模型'} @ ${provider.baseUrl}` : provider.label}
              >
                <Boxes size={16} className="model-provider-icon" />
                <span className="model-provider-text">
                  <span className="model-provider-name">{provider.label || '未命名'}</span>
                  {/* Several providers may share the default "新供应商" name; the
                      endpoint host + model is what actually tells them apart. */}
                  <span className="model-provider-meta">{providerSubtitle(provider)}</span>
                </span>
                <span className={`model-provider-dot ${provider.baseUrl ? 'on' : 'off'}`} />
              </button>
            ))}
          </div>
          <button className="model-provider-add" onClick={addProvider}>
            <Plus size={15} /><span>添加供应商</span>
          </button>
        </aside>

        <section className="model-provider-detail">
          {!active ? (
            <EmptyState
              title="尚无自定义供应商"
              description="点击左下角“添加供应商”开始配置。"
            />
          ) : (
            <ProviderDetail
              key={active.id}
              provider={active}
              isActiveForChat={settings.activeProviderId === active.id}
              onChange={(patch) => updateProvider(active.id, patch)}
              onSaveKey={onSaveKey}
              onRemove={() => removeProvider(active.id)}
              onUseForChat={() => onSave({ ...settings, activeProviderId: active.id })}
            />
          )}
        </section>
      </div>
    </div>
  );
}

function ProviderDetail({ provider, isActiveForChat, onChange, onSaveKey, onRemove, onUseForChat }: {
  provider: ProviderConfig;
  isActiveForChat: boolean;
  onChange: (patch: Partial<ProviderConfig>) => void;
  onSaveKey: (providerId: string, apiKey: string) => Promise<void>;
  onRemove: () => void;
  onUseForChat: () => void;
}) {
  const [keyInput, setKeyInput] = useState('');
  const [showKey, setShowKey] = useState(false);
  const [keySaved, setKeySaved] = useState(false);
  const [keySaving, setKeySaving] = useState(false);
  const [keyError, setKeyError] = useState('');
  const [testing, setTesting] = useState(false);
  const [testResult, setTestResult] = useState<ConnectivityResult | null>(null);
  const [removeConfirmOpen, setRemoveConfirmOpen] = useState(false);
  const models = provider.models ?? [];

  async function saveKey() {
    if (!keyInput.trim() || keySaving) return;
    // The write goes through the secret store, which can fail (keyring locked,
    // IPC refused). Without the try/catch the promise rejected with nothing on
    // screen: the field kept the typed key, the button looked unpressed and the
    // only trace was an unhandled rejection in the console.
    setKeySaving(true);
    setKeyError('');
    try {
      await onSaveKey(provider.id, keyInput.trim());
      setKeyInput('');
      setKeySaved(true);
      setTimeout(() => setKeySaved(false), 2000);
    } catch (error) {
      setKeyError(error instanceof Error ? error.message : String(error ?? '未知错误'));
    } finally {
      setKeySaving(false);
    }
  }

  async function testConnection() {
    setTesting(true);
    setTestResult(null);
    try {
      // The main process resolves this provider's saved key and sends one real
      // request, so the result reflects the exact config chat will use.
      const result = await desktop.connectivity.test(provider.id);
      setTestResult(result);
    } catch (error) {
      setTestResult({ ok: false, message: error instanceof Error ? error.message : String(error) });
    } finally {
      setTesting(false);
    }
  }

  function setModels(next: CustomModel[]) {
    // Keep provider.model (the chat default) pointing at a model that exists.
    const stillThere = next.some((m) => m.id === provider.model);
    onChange({ models: next, model: stillThere ? provider.model : (next[0]?.id ?? '') });
  }

  /** True when the catalog accepted the entry. False keeps the form open: the
   *  old version closed it and dropped the typed values, so a duplicate id
   *  looked exactly like a successful add that silently vanished. */
  function addModel(model: CustomModel): boolean {
    const id = model.id.trim();
    if (!id) return false;
    if (models.some((m) => m.id === id)) return false;
    setModels([...models, model]);
    return true;
  }

  return (
    <div className="provider-detail">
      <div className="provider-detail-head">
        <TextField
          label="供应商名称"
          value={provider.label}
          onChange={(label) => onChange({ label })}
          placeholder="供应商名称"
        />
        <div className="provider-detail-head-actions">
          {isActiveForChat
            ? <span className="provider-active-badge"><Check size={13} /> 当前使用</span>
            : <button className="settings-action-btn" onClick={onUseForChat}>用于聊天</button>}
          <button className="settings-icon-btn" aria-label="删除供应商" onClick={() => setRemoveConfirmOpen(true)}><Trash2 size={16} /></button>
        </div>
      </div>

      <label className="model-field">
        <span className="model-field-label">厂商预设</span>
        <SelectPill
          value={provider.vendor ?? 'custom'}
          onChange={(vendor) => onChange(applyVendorPreset(vendor as ProviderVendor))}
          options={VENDOR_OPTIONS}
        />
      </label>

      <label className="model-field">
        <span className="model-field-label">Base URL</span>
        <TextField
          value={provider.baseUrl}
          onChange={(baseUrl) => onChange({ baseUrl })}
          placeholder="https://api.example.com/v1"
        />
      </label>

      <label className="model-field">
        <span className="model-field-label">API 格式</span>
        <SelectPill
          value={provider.apiFormat === 'openai' ? 'openai-chat' : provider.apiFormat === 'anthropic' ? 'anthropic-messages' : (provider.apiFormat ?? 'openai-chat')}
          onChange={(apiFormat) => onChange({ apiFormat: apiFormat as ApiFormat })}
          options={API_FORMAT_OPTIONS}
        />
      </label>

      <label className="model-field">
        <span className="model-field-label">API Key</span>
        <div className="model-key-row">
          <input
            className="settings-text-field"
            type={showKey ? 'text' : 'password'}
            value={keyInput}
            placeholder={provider.keyHint && provider.keyHint !== 'missing' ? `已保存 (${provider.keyHint})` : '输入 API Key'}
            onChange={(event) => setKeyInput(event.target.value)}
          />
          <button className="settings-icon-btn" aria-label="显示/隐藏" onClick={() => setShowKey((v) => !v)}>
            {showKey ? <EyeOff size={16} /> : <Eye size={16} />}
          </button>
          <button className="settings-action-btn" onClick={() => void saveKey()} disabled={!keyInput.trim() || keySaving}>
            {keySaving ? '保存中…' : keySaved ? '已保存' : '保存'}
          </button>
        </div>
        {keyError && (
          <p className="settings-error" role="alert">API Key 保存失败：{keyError}</p>
        )}
      </label>

      <div className="model-field">
        <div className="model-conn-row">
          <button className="settings-action-btn" onClick={() => void testConnection()} disabled={testing}>
            {testing ? <Loader2 size={14} className="spin" /> : <Plug size={14} />}
            <span>{testing ? '测试中…' : '测试连接'}</span>
          </button>
          {testResult && (
            <span className={`model-conn-result ${testResult.ok ? 'ok' : 'fail'}`}>
              {testResult.ok ? <Check size={14} /> : <X size={14} />}
              <span className="model-conn-msg">
                {testResult.message}
                {typeof testResult.latencyMs === 'number' && testResult.latencyMs > 0 ? ` (${testResult.latencyMs}ms)` : ''}
              </span>
            </span>
          )}
        </div>
        {testResult?.ok && testResult.sample && (
          <div className="model-conn-sample">模型回复：{testResult.sample}</div>
        )}
      </div>

      <div className="model-list-block">
        <div className="model-field-label">模型列表</div>
        {models.length === 0 ? (
          <EmptyState title="尚无模型" description="添加模型后即可在聊天中选择。" />
        ) : (
          <div className="model-list">
            {models.map((m) => (
              <ModelRow
                key={m.id}
                model={m}
                isDefault={provider.model === m.id}
                takenIds={models.map((x) => x.id)}
                onSetDefault={() => onChange({ model: m.id })}
                onEdit={(next) => setModels(models.map((x) => (x.id === m.id ? next : x)))}
                onDelete={() => setModels(models.filter((x) => x.id !== m.id))}
              />
            ))}
          </div>
        )}
        <AddModelButton onAdd={addModel} />
      </div>

      <ConfirmDialog
        open={removeConfirmOpen}
        title={`删除供应商“${provider.label || '未命名'}”？`}
        message={<>这会删除该供应商、模型目录和聊天配置引用。当前已保存的 API Key 不会通过此操作清理。</>}
        confirmLabel="删除供应商"
        danger
        onCancel={() => setRemoveConfirmOpen(false)}
        onConfirm={() => {
          setRemoveConfirmOpen(false);
          onRemove();
        }}
      />
    </div>
  );
}

const MODEL_INPUT_TYPES: Array<{ value: CustomModelInputType; label: string }> = [
  { value: 'text', label: '文本' },
  { value: 'image', label: '图片' },
  { value: 'video', label: '视频' },
  { value: 'pdf', label: 'PDF' },
];

const MODEL_CAPABILITIES: Array<{ value: CustomModelCapability; label: string }> = [
  { value: 'structuredOutput', label: '结构化输出' },
  { value: 'nativeWebSearch', label: '原生联网搜索' },
  { value: 'systemMessages', label: '对话中系统消息' },
];

const MODEL_REASONING_EFFORTS: Array<{ value: ReasoningEffort; label: string }> = [
  { value: 'off', label: 'disabled' },
  { value: 'low', label: 'low' },
  { value: 'medium', label: 'medium' },
  { value: 'high', label: 'high' },
  { value: 'max', label: 'max' },
];

function AdvancedModelFields({ value, onChange }: { value: CustomModel; onChange: (patch: Partial<CustomModel>) => void }) {
  const [open, setOpen] = useState(true);
  const defaultInputs = value.inputTypes ?? ['text'];
  const defaultEfforts = value.reasoningEfforts ?? ['off', 'low', 'high', 'max'];
  const [mappingText, setMappingText] = useState(() => JSON.stringify(value.reasoningParameterMapping ?? { thinking: { type: 'enabled' } }, null, 2));
  const [mappingError, setMappingError] = useState('');

  useEffect(() => {
    setMappingText(JSON.stringify(value.reasoningParameterMapping ?? { thinking: { type: 'enabled' } }, null, 2));
  }, [value.reasoningParameterMapping]);

  function toggleInput(input: CustomModelInputType) {
    const next = defaultInputs.includes(input) ? defaultInputs.filter((item) => item !== input) : [...defaultInputs, input];
    onChange({ inputTypes: next });
  }

  function toggleCapability(capability: CustomModelCapability) {
    onChange({ capabilities: { ...(value.capabilities ?? {}), [capability]: value.capabilities?.[capability] !== true } });
  }

  function toggleEffort(effort: ReasoningEffort) {
    const next = defaultEfforts.includes(effort) ? defaultEfforts.filter((item) => item !== effort) : [...defaultEfforts, effort];
    onChange({ reasoningEfforts: next });
  }

  function commitMapping() {
    try {
      const parsed = JSON.parse(mappingText);
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('必须是 JSON 对象');
      setMappingError('');
      onChange({ reasoningParameterMapping: parsed as Record<string, unknown> });
    } catch (error) {
      setMappingError(error instanceof Error ? error.message : 'JSON 格式无效');
    }
  }

  return (
    <div className="model-advanced-config">
      <button type="button" className="model-advanced-toggle" onClick={() => setOpen((current) => !current)}>
        {open ? <ChevronDown size={15} /> : <ChevronRight size={15} />}<span>高级配置</span>
      </button>
      {open && (
        <div className="model-advanced-body">
          <label className="model-field model-advanced-number">
            <span className="model-field-label">最大输出 Token</span>
            <input className="settings-text-field" type="number" min="1" value={value.maxOutputTokens ?? ''} placeholder="未限制" onChange={(event) => onChange({ maxOutputTokens: event.target.value ? Number(event.target.value) : undefined })} />
          </label>
          <div className="model-advanced-group">
            <span className="model-field-label">输入类型</span>
            <div className="model-option-row">
              {MODEL_INPUT_TYPES.map((option) => <button key={option.value} type="button" className={`model-option-chip ${defaultInputs.includes(option.value) ? 'active' : ''}`} onClick={() => toggleInput(option.value)}><span className="model-option-check">{defaultInputs.includes(option.value) ? '✓' : ''}</span>{option.label}</button>)}
            </div>
          </div>
          <div className="model-advanced-group">
            <span className="model-field-label">模型能力</span>
            <div className="model-option-row">
              {MODEL_CAPABILITIES.map((option) => { const active = value.capabilities?.[option.value] === true; return <button key={option.value} type="button" className={`model-option-chip ${active ? 'active' : ''}`} onClick={() => toggleCapability(option.value)}><span className="model-option-check">{active ? '✓' : ''}</span>{option.label}</button>; })}
            </div>
          </div>
          <div className="model-advanced-group">
            <span className="model-field-label">推理等级（从低到高）</span>
            <div className="model-option-row">
              {MODEL_REASONING_EFFORTS.map((option) => <button key={option.value} type="button" className={`model-option-chip ${defaultEfforts.includes(option.value) ? 'active' : ''}`} onClick={() => toggleEffort(option.value)}>{option.label}</button>)}
            </div>
          </div>
          <label className="model-field model-reasoning-map">
            <span className="model-field-label">推理参数映射</span>
            <textarea className="settings-textarea model-json-editor" value={mappingText} onChange={(event) => setMappingText(event.target.value)} onBlur={commitMapping} spellCheck={false} />
            {mappingError && <span className="settings-error">{mappingError}</span>}
          </label>
        </div>
      )}
    </div>
  );
}

function parseContextWindow(value: string): number | undefined {
  if (!value.trim()) return undefined;
  const tokens = Number(value);
  if (!Number.isSafeInteger(tokens) || tokens <= 0) {
    throw new Error('上下文长度必须为正整数（Token），留空使用默认值');
  }
  return tokens;
}

function ModelRow({ model, isDefault, takenIds, onSetDefault, onEdit, onDelete }: {
  model: CustomModel;
  isDefault: boolean;
  /** Ids already in use, so a rename cannot collide with a sibling row (two
   *  rows with the same id means a duplicate React key and one unreachable). */
  takenIds: string[];
  onSetDefault: () => void;
  onEdit: (next: CustomModel) => void;
  onDelete: () => void;
}) {
  const [editing, setEditing] = useState(false);
  const [id, setId] = useState(model.id);
  const [error, setError] = useState('');
  const [ctx, setCtx] = useState(model.contextWindow ? String(model.contextWindow) : '');
  const [advanced, setAdvanced] = useState<CustomModel>(() => ({ ...model }));

  function resetDraft() {
    setId(model.id);
    setCtx(model.contextWindow ? String(model.contextWindow) : '');
    setAdvanced({ ...model });
    setError('');
  }

  function commit() {
    const nextId = id.trim();
    if (!nextId) { setError('模型 ID 不能为空'); return; }
    if (nextId !== model.id && takenIds.includes(nextId)) { setError('该模型 ID 已存在'); return; }
    let contextWindow: number | undefined;
    try { contextWindow = parseContextWindow(ctx); }
    catch (error) { setError((error as Error).message); return; }
    onEdit({ ...advanced, id: nextId, contextWindow });
    setError('');
    setEditing(false);
  }

  if (editing) {
    return (
      <>
        <div className="model-row editing">
          <div className="model-edit-wrapper">
            <div className="model-edit-grid-simple">
              <label className="model-field"><span className="model-field-label">模型 ID</span><input className="settings-text-field" value={id} onChange={(e) => setId(e.target.value)} placeholder="模型 ID" /></label>
              <label className="model-field"><span className="model-field-label">上下文长度（Token）</span><input className="settings-text-field" value={ctx} onChange={(e) => setCtx(e.target.value)} placeholder="上下文 (如 128000)" type="number" min="1" step="1" /></label>
            </div>
            <AdvancedModelFields value={advanced} onChange={(patch) => setAdvanced((current) => ({ ...current, ...patch }))} />
            <div className="model-edit-actions">
              <button className="settings-icon-btn" aria-label="确认" onClick={commit} disabled={!id.trim()}><Check size={16} /></button>
              <button className="settings-icon-btn" aria-label="取消" onClick={() => { setEditing(false); resetDraft(); }}><X size={16} /></button>
            </div>
          </div>
        </div>
        {error && <p className="settings-error" role="alert">{error}</p>}
      </>
    );
  }

  return (
    <div className={`model-row ${isDefault ? 'is-default' : ''}`}>
      <code className="model-row-name">{model.id}</code>
      {model.contextWindow ? <span className="model-row-badge">{formatContext(model.contextWindow)}</span> : <span />}
      <button
        className={`settings-icon-btn ${isDefault ? 'active' : ''}`}
        aria-label="设为默认"
        title={isDefault ? '默认模型' : '设为默认'}
        onClick={onSetDefault}
      >
        <Check size={15} />
      </button>
      <button className="settings-icon-btn" aria-label="编辑" onClick={() => setEditing(true)}><Pencil size={15} /></button>
      <button className="settings-icon-btn" aria-label="删除" onClick={onDelete}><Trash2 size={15} /></button>
    </div>
  );
}

function AddModelButton({ onAdd }: { onAdd: (model: CustomModel) => boolean }) {
  const [adding, setAdding] = useState(false);
  const [id, setId] = useState('');
  const [error, setError] = useState('');
  const [ctx, setCtx] = useState('');
  const [advanced, setAdvanced] = useState<CustomModel>({ id: '' });

  function clear() {
    setId('');
    setCtx('');
    setAdvanced({ id: '' });
    setError('');
  }

  function commit() {
    // A rejected add keeps the form and its values: closing it on a duplicate
    // id made the entry disappear with no explanation at all.
    let contextWindow: number | undefined;
    try { contextWindow = parseContextWindow(ctx); }
    catch (error) { setError((error as Error).message); return; }
    const accepted = onAdd({ ...advanced, id: id.trim(), contextWindow });
    if (!accepted) {
      setError(id.trim() ? '该模型 ID 已存在' : '模型 ID 不能为空');
      return;
    }
    clear();
    setAdding(false);
  }

  if (!adding) {
    return (
      <button className="settings-action-btn model-add-btn" onClick={() => setAdding(true)}>
        <Plus size={14} /><span>添加模型</span>
      </button>
    );
  }

  return (
    <>
      <div className="model-row editing">
        <div className="model-edit-wrapper">
          <div className="model-edit-grid-simple">
            <label className="model-field"><span className="model-field-label">模型 ID</span><input className="settings-text-field" autoFocus value={id} onChange={(e) => setId(e.target.value)} placeholder="模型 ID (如 gpt-4o)" onKeyDown={(e) => { if (e.key === 'Enter') commit(); }} /></label>
            <label className="model-field"><span className="model-field-label">上下文长度（Token）</span><input className="settings-text-field" value={ctx} onChange={(e) => setCtx(e.target.value)} placeholder="上下文 (如 128000)" type="number" min="1" step="1" onKeyDown={(e) => { if (e.key === 'Enter') commit(); }} /></label>
          </div>
            <AdvancedModelFields value={advanced} onChange={(patch) => setAdvanced((current) => ({ ...current, ...patch }))} />
          <div className="model-edit-actions">
            <button className="settings-icon-btn" aria-label="确认" onClick={commit} disabled={!id.trim()}><Check size={16} /></button>
            <button className="settings-icon-btn" aria-label="取消" onClick={() => { setAdding(false); clear(); }}><X size={16} /></button>
          </div>
        </div>
      </div>
      {error && <p className="settings-error" role="alert">{error}</p>}
    </>
  );
}

function formatContext(n: number): string {
  if (n >= 1000000) return `${(n / 1000000).toFixed(n % 1000000 === 0 ? 0 : 1)}M`;
  if (n >= 1000) return `${Math.round(n / 1000)}K`;
  return String(n);
}
