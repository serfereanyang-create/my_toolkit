import { Plus, ShieldCheck, ArrowUp, Square, Gauge, Terminal, AtSign, FileEdit, ChevronDown, Paperclip, LoaderCircle } from 'lucide-react';
import { useEffect, useLayoutEffect, useReducer, useRef, useState } from 'react';
import type { CSSProperties } from 'react';
import type { AppState, QueuedMessage, ReasoningEffort, ToolScope } from '../types';
import { PluginMenu, type PluginItem } from './PluginMenu';
import { ModelMenu } from './ModelMenu';
import { ThinkingMenu, effortLabel } from './ThinkingMenu';
import { ToolScopeMenu } from './ToolScopeMenu';
import { ApprovalMenu, approvalMenuLabel } from './ApprovalMenu';
import { ContextStatsMenu } from './ContextStatsMenu';
import { FileAttachmentList } from './FileAttachmentCard';
import { SlashCommandMenu } from './SlashCommandMenu';
import { MessageQueue } from './MessageQueue';
import { MentionPicker, type MentionItem } from './MentionPicker';
import { categorizeFile, detectedFileFromPath, getMediaType, getCategoryIcon, generateSmartPrompt, validateFile, MAX_FILE_COUNT, type DetectedFile } from '../lib/fileDetection';
import { withThumbnails } from '../lib/attachmentPreview';
import { sessionChangeTotals } from '../lib/state';
import { loadInputHistory, pushInputHistory } from '../lib/inputHistory';
import { modelReasoningCapability } from '../lib/modelCapabilities';
import { contextBudget, estimateTokens, tokenBreakdown } from '../lib/tokenEstimate';
import { appNotice } from './ToastLayer';
import { composerDraftScope, type ComposerDraftStore, type ComposerSubmission } from '../lib/composerDraft';
import { useComposerDraft } from '../lib/useComposerDraft';
import { composerPaneReducer, type ComposerPane } from '../lib/composerPane';
import './composer-workbench.css';

/**
 * 原生能力按需取，不在模块顶层读 window：node 环境下的组件测试没有
 * `window.zcodeDesktop`，顶层访问会让整个组件连 import 都过不去。
 */
type NativeAttachmentApi = {
  files?: {
    pick?: (options: { title?: string; filters?: Array<{ name: string; extensions: string[] }> })
      => Promise<{ ok: boolean; path?: string; size?: number; canceled?: boolean; error?: string }>;
  };
};

const nativeAttachmentApi = () => (globalThis as unknown as { zcodeDesktop?: NativeAttachmentApi }).zcodeDesktop;

/** 选择器里能挑的东西：和拖拽/粘贴允许的类型保持一致。 */
const ATTACHMENT_FILTERS = [{
  name: '图片与文档',
  extensions: ['png', 'jpg', 'jpeg', 'gif', 'webp', 'bmp', 'pdf', 'txt', 'md', 'json', 'csv', 'docx', 'xlsx', 'html', 'htm', 'ts', 'tsx', 'js', 'py'],
}];

// approvalLabel is imported from ApprovalMenu and used via approvalMenuLabel below.
// No local duplicate needed.

export function Composer({ state, sessionSwitching = false, prefill, draftStore, onPrefillConsumed, onSubmit, onCancel, onPickApproval, onPickPlugin, onPickModel, onPickEffort, onPickToolScope, onManageModels, terminalOutput, queue, queuePaused, onQueueResume, onQueueSendNow, onQueueEdit, onQueueRemove }: {
  state: AppState;
  sessionSwitching?: boolean;
  prefill?: { text: string; nonce: number } | null;
  draftStore?: ComposerDraftStore;
  onPrefillConsumed?: (nonce: number) => void;
  onSubmit: (text: string, files?: DetectedFile[], mentions?: MentionItem[], submission?: ComposerSubmission) => void | boolean | Promise<void | boolean>;
  onCancel: () => void;
  onPickApproval: (mode: import('../types').ApprovalMode) => void;
  onPickPlugin: (plugin: PluginItem) => void;
  onPickModel: (providerId: string, model: string) => void;
  onPickEffort: (effort: ReasoningEffort) => void;
  onPickToolScope: (toolScope: ToolScope) => void;
  onManageModels: () => void;
  terminalOutput?: string;
  /** Messages submitted while the agent was busy, oldest first. */
  queue?: QueuedMessage[];
  queuePaused?: boolean;
  onQueueResume?: () => void;
  onQueueSendNow?: (id: string) => void;
  onQueueEdit?: (id: string, text: string) => void;
  onQueueRemove?: (id: string) => void;
}) {
  const draftScope = composerDraftScope(state.workspaceRoot, state.activeSessionId);
  const { text, files: attachedFiles, mentions, setText, setFiles: setAttachedFiles, setMentions, acknowledge, read: readDraft, recheckFiles } = useComposerDraft(draftScope, draftStore);
  const [pendingScopes, setPendingScopes] = useState<string[]>([]);
  const submissionInFlight = useRef(new Set<string>());
  const sending = pendingScopes.includes(draftScope);
  const activeDraftScope = useRef(draftScope);
  activeDraftScope.current = draftScope;
  const textRef = useRef(text);
  const previousFilesRef = useRef<DetectedFile[]>(attachedFiles);
  const autoPromptRef = useRef<string | null>(null);
  textRef.current = text;
  const [isDragging, setIsDragging] = useState(false);
  const [pane, dispatchPane] = useReducer(composerPaneReducer, null);
  const menuOpen = pane === 'plugins', modelMenuOpen = pane === 'model';
  const thinkingMenuOpen = pane === 'thinking', toolScopeMenuOpen = pane === 'scope';
  const approvalMenuOpen = pane === 'approval', contextMenuOpen = pane === 'context';
  const slashMenuOpen = pane === 'slash', mentionOpen = pane === 'mention';
  const openPane = (next: ComposerPane) => dispatchPane({ type: 'open', pane: next });
  const closePane = (closing: ComposerPane) => dispatchPane({ type: 'close', pane: closing });
  const togglePane = (next: ComposerPane) => dispatchPane({ type: 'toggle', pane: next });
  const [slashQuery, setSlashQuery] = useState('');
  const [mentionQuery, setMentionQuery] = useState('');
  const [mentionAtIndex, setMentionAtIndex] = useState(-1);
  const textareaRef = useRef<HTMLTextAreaElement>(null);

  useLayoutEffect(() => {
    const textarea = textareaRef.current;
    if (!textarea) return;
    const resize = () => {
      textarea.style.height = '0px';
      textarea.style.height = `${Math.min(180, Math.max(56, textarea.scrollHeight))}px`;
    };
    resize();
    let width = textarea.getBoundingClientRect().width;
    let resizeFrame: number | null = null;
    const observer = new ResizeObserver((entries) => {
      const nextWidth = entries[0]?.borderBoxSize?.[0]?.inlineSize ?? entries[0]?.contentRect.width;
      if (nextWidth !== undefined && nextWidth !== width) {
        width = nextWidth;
        if (resizeFrame === null) resizeFrame = requestAnimationFrame(() => { resizeFrame = null; resize(); });
      }
    });
    observer.observe(textarea);
    return () => { observer.disconnect(); if (resizeFrame !== null) cancelAnimationFrame(resizeFrame); };
  }, [text]);

  // Codex-style input history: persisted via localStorage, recalled with ↑/↓.
  const historyRef = useRef<string[]>([]);
  const [historyIndex, setHistoryIndex] = useState(-1);
  useEffect(() => { historyRef.current = loadInputHistory(); }, []);

  useEffect(() => {
    setHistoryIndex(-1);
    dispatchPane({ type: 'reset' });
    setMentionQuery('');
  }, [draftScope]);

  // 常规页开关的真实消费点：发送快捷键、上下文用量入口、插件入口。
  const prefs = state.settings?.preferences ?? {};
  const sendShortcut = typeof prefs['gen.sendShortcut'] === 'string' ? (prefs['gen.sendShortcut'] as string) : 'enter';
  const showContextUsage = prefs['gen.showContextUsage'] !== false;
  const pluginsEnabled = prefs['gen.plugins'] !== false;

  useEffect(() => {
    if (prefill) {
      setText(prefill.text);
      autoPromptRef.current = null;
      onPrefillConsumed?.(prefill.nonce);
      textareaRef.current?.focus();
    }
  }, [prefill?.nonce]);

  // Bug-9 fix: depend on the full attachedFiles array reference (not just length)
  // so the effect fires when files are replaced or removed, not just added.
  // Guard: only auto-fill when the textarea is still empty, never overwrite user text.
  useEffect(() => {
    const generated = generateSmartPrompt(attachedFiles);
    const previousGenerated = generateSmartPrompt(previousFilesRef.current);
    const current = textRef.current;
    const isAutomatic = !current.trim() || current === autoPromptRef.current || current === previousGenerated;
    if (isAutomatic) {
      if (current !== generated) setText(generated);
      autoPromptRef.current = generated || null;
    } else {
      autoPromptRef.current = null;
    }
    previousFilesRef.current = attachedFiles;
  }, [attachedFiles]);

  // `agentStatus` can briefly lag a lost/late lifecycle event. The stop button
  // must reflect actual work, otherwise a completed pure-chat turn leaves a
  // black stop button visible and every new prompt is treated as queued.
  const hasOpenTurn = state.chat.some((item) => item.kind === 'turn' && item.endedAt === undefined);
  const running = hasOpenTurn || state.agentStatus === 'starting';

  // Live token output speed while the agent streams — Reasonix-style: count
  // EVERYTHING the model streams this turn, not just the final answer. During
  // thinking the deltas land in the open turn's `think` step outputs; at answer
  // time the `assistant-live` bubble grows. Summing all of them keeps one
  // monotonic per-turn counter, so switching sources never resets the window.
  // Sampling the bubble alone read 0 tok/s for most of a turn. Tokens come
  // from the shared CJK-aware estimator (the API only reports real counts at
  // turn end). A window with zero growth renders '…' (idle between tool
  // calls), never a misleading 0.
  const liveStreamText = (() => {
    let text = '';
    for (const item of state.chat) {
      if (item.kind === 'turn') {
        for (const step of item.steps) {
          if (step.kind === 'tool' && step.tool === 'think') text += step.output ?? '';
        }
      }
      if (item.kind === 'assistant' && item.id === 'assistant-live') text += item.text;
    }
    return text;
  })();
  const liveTextRef = useRef(liveStreamText);
  liveTextRef.current = liveStreamText;
  const [tokenRate, setTokenRate] = useState<number | null>(null);
  useEffect(() => {
    if (!running) { setTokenRate(null); return; }
    let samples: Array<{ t: number; tokens: number }> = [];
    const timer = window.setInterval(() => {
      const now = Date.now();
      samples = samples.filter((s) => now - s.t <= 5000);
      samples.push({ t: now, tokens: estimateTokens(liveTextRef.current) });
      const first = samples[0];
      const latest = samples[samples.length - 1];
      const dt = (latest.t - first.t) / 1000;
      const growth = latest.tokens - first.tokens;
      if (dt >= 1) setTokenRate(growth > 0 ? Math.max(1, Math.round(growth / dt)) : null);
    }, 500);
    return () => window.clearInterval(timer);
  }, [running]);
  const provider = state.settings?.providers.find((item) => item.id === state.settings?.activeProviderId);
  const model = provider?.model ?? '';
  const modelLabel = model || '选择模型';
  const effortKey = `${state.settings?.activeProviderId ?? ''}/${model}`;
  const reasoningCapability = modelReasoningCapability(provider);
  const effort = state.settings?.preferences?.reasoningEffortByModel?.[effortKey]
    ?? state.settings?.preferences?.reasoningEffort
    ?? reasoningCapability.options[0]
    ?? 'auto';
  const toolScope = (state.settings?.preferences?.toolScope as ToolScope | undefined) ?? 'auto';
  const reportedContext = state.contextStats?.model === model ? state.contextStats.contextWindow : undefined;
  const configuredContext = provider?.models?.find((entry) => entry.id === model)?.contextWindow;
  const contextWindow = typeof reportedContext === 'number' && Number.isFinite(reportedContext) && reportedContext > 0
    ? reportedContext : typeof configuredContext === 'number' && Number.isFinite(configuredContext) && configuredContext > 0 ? configuredContext : undefined;
  const contextRate = state.contextStats && Number.isFinite(state.contextStats.inputTokens) && contextWindow
    ? Math.max(0, Math.min(100, ((state.contextStats.inputTokens + state.contextStats.cacheReadTokens) / contextWindow) * 100)) : null;
  const contextTitle = state.contextStats
    ? `上下文与缓存：输入 ${state.contextStats.inputTokens.toLocaleString()} 词元${contextRate !== null ? ` / ${contextRate.toFixed(1)}%` : ''}`
    : '上下文与缓存（完成一次真实请求后显示）';
  const approval = state.settings?.approval ?? 'ask';
  const changeTotals = sessionChangeTotals(state.chat);
  // Iteration 1: draft-token budget chip. Computed once per render; the
  // estimator is cheap enough (linear scan) for keystroke-rate updates.
  const draftTokens = estimateTokens(text);
  const draftBudget = contextBudget(draftTokens, contextWindow);
  const draftBreakdown = text.trim() ? tokenBreakdown(text) : null;

  // Esc = stop the running turn (the shortcut page already advertises it).
  // When any menu/picker is open, its own handler closes it — skip cancel so
  // one keypress never both closes a menu and kills a turn. A pending approval
  // card also wins: upstream approval_overlay consumes Esc as "deny".
  useEffect(() => {
    function onKey(event: KeyboardEvent) {
      if (event.defaultPrevented || event.key !== 'Escape' || event.isComposing) return;
      if (menuOpen || modelMenuOpen || thinkingMenuOpen || toolScopeMenuOpen
        || approvalMenuOpen || contextMenuOpen || slashMenuOpen || mentionOpen) return;
      const hasPendingApproval = state.chat.some((item) => item.kind === 'approval' && !item.decided);
      if (hasPendingApproval) return;
      if (running) { event.preventDefault(); onCancel(); }
    }
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [menuOpen, modelMenuOpen, thinkingMenuOpen, toolScopeMenuOpen, approvalMenuOpen, contextMenuOpen, slashMenuOpen, mentionOpen, running, onCancel, state.chat]);

  async function submit() {
    const value = text.trim();
    if (!value || sessionSwitching || submissionInFlight.current.has(draftScope)) return;
    submissionInFlight.current.add(draftScope);
    setPendingScopes(previous => [...previous, draftScope]);
    try {
      let files = attachedFiles.length > 0 ? attachedFiles : undefined;
      if (files) {
        const checked = await recheckFiles();
        if (activeDraftScope.current !== draftScope) return;
        const current = readDraft();
        if (current.text !== text || current.mentions !== mentions || JSON.stringify(current.files.map(file => file.path)) !== JSON.stringify(files.map(file => file.path))) {
          appNotice('草稿已变更', '已保留最新内容，请再次发送。', 'info');
          return;
        }
        if (checked.some(file => file.attachmentError)) {
          appNotice('附件无法发送', '请恢复文件后重新检查，或移除失效附件。草稿已保留。', 'error');
          return;
        }
        files = checked;
      }
      const submitted = readDraft();
      const accepted = await onSubmit(value, files, mentions.length > 0 ? mentions : undefined, { scope: draftScope, draft: submitted });
      if (accepted === false) return;
      acknowledge(submitted);
      if (activeDraftScope.current === draftScope) dispatchPane({ type: 'reset' });
      setHistoryIndex(-1);
      historyRef.current = pushInputHistory(value);
    } catch (error) {
      appNotice('消息未发送，草稿已保留', error instanceof Error ? error.message : String(error), 'error');
    } finally {
      submissionInFlight.current.delete(draftScope);
      setPendingScopes(previous => previous.filter(scope => scope !== draftScope));
    }
  }

  function handleTextChange(event: React.ChangeEvent<HTMLTextAreaElement>) {
    const newText = event.target.value;
    setText(newText);
    autoPromptRef.current = null;
    setHistoryIndex(-1);

    // Slash command: open menu when input starts with '/' and has no space yet.
    // Bug-6 fix: the second branch `newText === '/'` was unreachable because the
    // first condition already matched it. Merged into a single branch.
    if (newText.startsWith('/') && !newText.includes(' ')) {
      setSlashQuery(newText.slice(1));
      openPane('slash');
    } else {
      closePane('slash');
    }
    const cursorPos = event.target.selectionStart ?? newText.length;
    const textBeforeCursor = newText.slice(0, cursorPos);
    const atMatch = textBeforeCursor.match(/@([\w./\\-]*)$/);
    if (atMatch) {
      setMentionQuery(atMatch[1] ?? '');
      setMentionAtIndex(cursorPos - atMatch[0].length);
      openPane('mention');
    } else {
      closePane('mention');
    }
  }

  function handleMentionPick(item: MentionItem) {
    const atEnd = textareaRef.current?.selectionStart ?? text.length;
    const before = text.slice(0, mentionAtIndex);
    const after  = text.slice(atEnd);
    setText(`${before}@${item.label}${after}`);
    autoPromptRef.current = null;
    setMentions((prev) => [...prev.filter((m) => m.id !== item.id), item]);
    closePane('mention');
    setMentionQuery('');
    setTimeout(() => textareaRef.current?.focus(), 0);
  }

  async function handleDrop(event: React.DragEvent) {
    event.preventDefault();
    setIsDragging(false);
    const droppedFiles = Array.from(event.dataTransfer.files);
    const remaining = MAX_FILE_COUNT - attachedFiles.length;
    if (droppedFiles.length > remaining) {
      appNotice('附件数量已达上限', `最多只能选择 ${MAX_FILE_COUNT} 个文件，当前已有 ${attachedFiles.length} 个。`, 'info');
      return;
    }
    const newFiles: DetectedFile[] = [];
    for (const file of droppedFiles) {
      const validation = validateFile(file);
      if (!validation.valid) { appNotice('文件无法添加', validation.error, 'error'); continue; }
      const category = categorizeFile(file.name);
      newFiles.push({ path: file.path || '', name: file.name, size: file.size, category,
        mediaType: getMediaType(file.name), icon: getCategoryIcon(category) });
    }
    // 缩略图是异步读的：先等它，卡片一出现就是「对的那张图」，不会先闪一个图标再换。
    const withPreview = await withThumbnails(newFiles);
    setAttachedFiles(files => [...files, ...withPreview].slice(0, MAX_FILE_COUNT));
  }

  function handleDragOver(event: React.DragEvent) { event.preventDefault(); setIsDragging(true); }
  function handleDragLeave() { setIsDragging(false); }
  function removeFile(index: number) { setAttachedFiles(files => files.filter((_, i) => i !== index)); }

  /**
   * 回形针：走系统选择器挑一个文件当附件。
   *
   * 和拖拽、粘贴落到同一种记录上（DetectedFile + 缩略图），区别只在来源。
   * 取消不算错误——用户按了取消就是想反悔，弹提示反而是噪音。
   */
  async function attachFile() {
    if (attachedFiles.length >= MAX_FILE_COUNT) {
      appNotice('附件数量已达上限', `最多只能选择 ${MAX_FILE_COUNT} 个文件，当前已有 ${attachedFiles.length} 个。`, 'info');
      return;
    }
    const api = nativeAttachmentApi();
    if (!api?.files?.pick) {
      appNotice('这里没有文件选择器', '可以把文件拖进输入框，或者直接粘贴图片。', 'info');
      return;
    }
    try {
      const picked = await api.files.pick({ title: '添加附件', filters: ATTACHMENT_FILTERS });
      if (!picked.ok || !picked.path) {
        if (!picked.canceled && picked.error) appNotice('添加附件失败', picked.error, 'error');
        return;
      }
      if (typeof picked.size !== 'number') throw new Error('无法读取所选文件大小，请重新选择文件。');
      const file = detectedFileFromPath(picked.path, picked.size);
      const validation = validateFile(file);
      if (!validation.valid) {
        appNotice('文件无法添加', validation.error, 'error');
        return;
      }
      const [withPreview] = await withThumbnails([file]);
      setAttachedFiles((files) => [...files, withPreview ?? file]);
    } catch (error) {
      appNotice('添加附件失败', error instanceof Error ? error.message : String(error), 'error');
    }
  }
  function removeMention(id: string) {
    const item = mentions.find((m) => m.id === id);
    setMentions((prev) => prev.filter((m) => m.id !== id));
    if (item) setText((t) => t.replace(`@${item.label}`, ''));
  }

  async function handlePaste(event: React.ClipboardEvent) {
    const items = event.clipboardData?.items;
    if (!items) return;

    const imageItems = Array.from(items).filter((item) => item.type.startsWith('image/'));
    if (imageItems.length === 0) return;

    event.preventDefault();

    const remaining = MAX_FILE_COUNT - attachedFiles.length;
    if (imageItems.length > remaining) {
      appNotice('附件数量已达上限', `最多只能选择 ${MAX_FILE_COUNT} 个文件，当前已有 ${attachedFiles.length} 个。`, 'info');
      return;
    }

    const newFiles: DetectedFile[] = [];
    for (const item of imageItems) {
      const blob = item.getAsFile();
      if (!blob) continue;

      // Generate unique filename with timestamp
      const ext = blob.type.split('/')[1] || 'png';
      const filename = `pasted-image-${Date.now()}.${ext}`;

      // Save to temporary directory via IPC
      try {
        // Use FileReader to convert to base64 safely (avoids stack overflow on large images)
        const dataUrl = await new Promise<string>((resolve, reject) => {
          const reader = new FileReader();
          reader.onload = () => resolve(reader.result as string);
          reader.onerror = () => reject(reader.error);
          reader.readAsDataURL(blob);
        });
        // "data:image/png;base64,XXXX..." — 前缀给主进程存盘，整串留给缩略图。
        const base64 = dataUrl.split(',')[1] ?? '';

        // Use desktop API to save to temp
        const tempPath = await (window as any).zcodeDesktop.fs.saveTempImage(filename, base64);
        
        const category = categorizeFile(filename);
        newFiles.push({
          path: tempPath,
          name: filename,
          size: blob.size,
          category,
          mediaType: getMediaType(filename),
          icon: getCategoryIcon(category),
          preview: dataUrl,
        });
      } catch (error) {
        console.error('Failed to save pasted image:', error);
        appNotice('粘贴图片失败', error instanceof Error ? error.message : String(error), 'error');
      }
    }

    if (newFiles.length > 0) {
      setAttachedFiles(files => [...files, ...newFiles].slice(0, MAX_FILE_COUNT));
    }
  }

  return (
    <div className="composer-wrap composer-workbench">
      <div className="composer-stack" data-active-pane={pane ?? undefined}>
        <MessageQueue
          items={queue ?? []}
          paused={queuePaused}
          onResume={onQueueResume}
          onSendNow={onQueueSendNow ?? (() => {})}
          onEdit={onQueueEdit ?? (() => {})}
          onRemove={onQueueRemove ?? (() => {})}
        />
        {menuOpen && (
          <PluginMenu prefs={prefs} onClose={() => closePane('plugins')}
            onPick={(plugin) => { closePane('plugins'); onPickPlugin(plugin); }} />
        )}
        {modelMenuOpen && state.settings && (
          <ModelMenu providers={state.settings.providers} activeProviderId={state.settings.activeProviderId}
            activeModel={model} onPick={onPickModel} onManage={onManageModels}
            onClose={() => closePane('model')} />
        )}
        {thinkingMenuOpen && (
          <ThinkingMenu value={effort} capability={reasoningCapability} onPick={onPickEffort} onClose={() => closePane('thinking')} />
        )}
        {toolScopeMenuOpen && (
          <ToolScopeMenu value={toolScope} sessionId={state.activeSessionId} onPick={onPickToolScope} onClose={() => closePane('scope')} />
        )}
        {approvalMenuOpen && (
          <ApprovalMenu value={approval} onPick={(v) => { onPickApproval(v); closePane('approval'); }} onClose={() => closePane('approval')} />
        )}
        {contextMenuOpen && (
          <ContextStatsMenu stats={state.contextStats} provider={provider} compaction={state.contextCompaction} onClose={() => closePane('context')} />
        )}
        {slashMenuOpen && (
          <SlashCommandMenu
            inline anchorRef={textareaRef}
            initialQuery={slashQuery}
            onPick={(command) => { setText(command + ' '); closePane('slash'); setSlashQuery(''); window.requestAnimationFrame(() => textareaRef.current?.focus()); }}
            onClose={() => { closePane('slash'); setSlashQuery(''); }} />
        )}
        {mentionOpen && (
          <MentionPicker query={mentionQuery} tree={state.tree} terminalOutput={terminalOutput}
            onPick={handleMentionPick} onClose={() => closePane('mention')} />
        )}
        <div className={`composer ${isDragging ? 'dragging' : ''}`}
          onDrop={handleDrop} onDragOver={handleDragOver} onDragLeave={handleDragLeave}>
          <div className="composer-editor">
          {mentions.length > 0 && (
            <div className="composer-mentions">
              {mentions.map((m) => (
                <span key={m.id} className="mention-chip" title={m.path ?? ''}>
                  @{m.label}
                  <button type="button" className="mention-chip-remove" aria-label={`移除引用 ${m.label}`} onClick={() => removeMention(m.id)}>×</button>
                </span>
              ))}
            </div>
          )}
          {attachedFiles.length > 0 && <FileAttachmentList files={attachedFiles} onRemove={removeFile} onRetry={() => { void recheckFiles(); }} />}
          <div className="composer-input-row">
            <textarea ref={textareaRef} value={text} onChange={handleTextChange}
              onPaste={handlePaste}
              aria-label="输入任务或问题"
              aria-controls={slashMenuOpen ? 'composer-command-pane' : undefined}
              aria-expanded={slashMenuOpen || undefined}
              placeholder="输入 / 查看命令" rows={1}
            onKeyDown={(event) => {
              if (event.defaultPrevented || event.nativeEvent.isComposing || event.keyCode === 229) return;
              if (mentionOpen) return;
              // ↑/↓ history recall (Codex CLI behavior): ↑ from an empty box or
              // caret-at-start walks back; ↓ walks forward; manual edit resets.
              if ((event.key === 'ArrowUp' || event.key === 'ArrowDown') && !event.ctrlKey && !event.metaKey) {
                const h = historyRef.current;
                if (h.length > 0) {
                  const el = event.currentTarget;
                  const caretAtEdge = el.selectionStart === 0 && el.selectionEnd === 0;
                  if (event.key === 'ArrowUp') {
                    const target = historyIndex === -1
                      ? (caretAtEdge || !text.trim() ? h.length - 1 : -1)
                      : Math.max(0, historyIndex - 1);
                    if (target >= 0) {
                      event.preventDefault();
                      setHistoryIndex(target);
                      setText(h[target]!);
                      return;
                    }
                  } else if (historyIndex !== -1) {
                    event.preventDefault();
                    const next = historyIndex + 1;
                    if (next >= h.length) { setHistoryIndex(-1); setText(''); }
                    else { setHistoryIndex(next); setText(h[next]!); }
                    return;
                  }
                }
              }
              // gen.sendShortcut: 'enter' = Enter 发送 / Shift+Enter 换行；
              // 'mod-enter' = Ctrl/Cmd+Enter 发送，Enter 换行。
              if (sendShortcut === 'mod-enter') {
                if (event.key === 'Enter' && (event.ctrlKey || event.metaKey)) { event.preventDefault(); submit(); }
                return;
              }
              if (event.key === 'Enter' && !event.shiftKey) { event.preventDefault(); submit(); }
            }} />
          </div>
          </div>
          <div className="composer-bar" onMouseDown={(event) => {
            // Menu triggers own this gesture; document outside-click handlers
            // must not close the current pane before its toggle click runs.
            if ((event.target as Element).closest('button')) event.stopPropagation();
          }}>
            <div className="composer-tools">
            <button type="button" className="icon-button composer-attach" title="添加附件" aria-label="添加附件"
              onClick={() => { dispatchPane({ type: 'reset' }); void attachFile(); }}><Paperclip size={15} /><span className="composer-tool-label">附件</span></button>
            {pluginsEnabled && (
              <button type="button" className={`icon-button ${menuOpen ? 'active' : ''}`} title="插件与文件" aria-label="插件与文件" aria-expanded={menuOpen}
                onClick={() => togglePane('plugins')}><Plus size={18} /></button>
            )}
            <button type="button" className={`icon-button composer-mention ${mentionOpen ? 'active' : ''}`} title="引用文件/符号 (@)" aria-label="引用文件或符号" aria-expanded={mentionOpen}
              onClick={() => {
                const start = textareaRef.current?.selectionStart ?? text.length;
                const end = textareaRef.current?.selectionEnd ?? start;
                setText(`${text.slice(0, start)}@${text.slice(end)}`);
                setMentionAtIndex(start);
                openPane('mention');
                setMentionQuery('');
                window.requestAnimationFrame(() => {
                  textareaRef.current?.focus();
                  textareaRef.current?.setSelectionRange(start + 1, start + 1);
                });
              }}>
              <AtSign size={15} /><span className="composer-tool-label">引用</span></button>
            <button
              type="button"
              className={`composer-access ${approvalMenuOpen ? 'active' : ''}`}
              title="审批模式" aria-label={`审批模式：${approvalMenuLabel[approval] ?? approval}`} aria-expanded={approvalMenuOpen}
              onClick={() => togglePane('approval')}>
              <ShieldCheck size={15} />{approvalMenuLabel[approval] ?? approval}</button>
            <button type="button" className={`icon-button ${slashMenuOpen ? 'active' : ''}`} title="斜杠命令" aria-label="斜杠命令" aria-expanded={slashMenuOpen}
              onClick={() => togglePane('slash')}><Terminal size={15} /></button>
            </div>
            <div className="composer-controls">
            <div className="composer-settings">
            <span
              className={`composer-rate composer-rate-inline${running && tokenRate !== null ? ' is-visible' : ''}`}
              title={running && tokenRate !== null ? '按当前流式输出估算' : undefined}
              role={running && tokenRate !== null ? 'status' : undefined}
              aria-hidden={running && tokenRate !== null ? undefined : true}
            >
              <span className="composer-rate-value">约 {running && tokenRate !== null ? tokenRate : '—'}</span>
              <span> 词元/秒</span>
            </span>
            <button type="button" className={`composer-model ${modelMenuOpen ? 'active' : ''}`} title={`选择模型：${provider?.label ?? ''} ${model}`} aria-label="选择模型" aria-expanded={modelMenuOpen}
              onClick={() => togglePane('model')}>
              <span className="composer-model-label">{modelLabel}</span><ChevronDown size={12} /></button>
            <button type="button" className={`composer-effort ${thinkingMenuOpen ? 'active' : ''}`} title="思考强度" aria-label={`思考强度：${effortLabel[effort]}`} aria-expanded={thinkingMenuOpen}
              onClick={() => togglePane('thinking')}>
              <Gauge size={15} /><span>{effortLabel[effort]}</span></button>
            {showContextUsage && (
              <button type="button"
                className={`composer-context ${contextMenuOpen ? 'active' : ''} ${state.contextStats ? 'has-data' : ''}`}
                title={contextTitle} aria-label={contextTitle} aria-expanded={contextMenuOpen}
                onClick={() => togglePane('context')}>
                <span className="composer-context-ring" style={{ '--context-pct': `${contextRate ?? 0}%` } as CSSProperties} />
              </button>
            )}
            </div>
            <div className="composer-submit-actions">
              {running && !sessionSwitching && <button type="button" className="composer-send composer-stop" title="停止" aria-label="停止当前任务" onClick={onCancel}><Square size={15} /></button>}
              <button type="button" className="composer-send" title={sessionSwitching ? '正在恢复会话' : sending ? '正在发送' : running ? '排队发送' : '发送'} aria-label="发送消息" aria-busy={sessionSwitching || sending || undefined} onClick={() => { void submit(); }} disabled={!text.trim() || sessionSwitching || sending}>{sessionSwitching || sending ? <LoaderCircle size={17} /> : <ArrowUp size={17} />}</button>
            </div>
            </div>
          </div>
        </div>
        {(Boolean(changeTotals) || Boolean(text.trim())) && (
          <div className="composer-footer">
            <div className="composer-metrics">
              {changeTotals && (
                <span className="composer-changes" title={`本次会话累计变更：+${changeTotals.added} -${changeTotals.removed}`}>
                  <FileEdit size={13} />
                  <span className="composer-changes-add">+{changeTotals.added}</span>
                  <span className="composer-changes-del">-{changeTotals.removed}</span>
                </span>
              )}
              {text.trim() ? (
                <span
                  className={`composer-budget composer-budget-${contextWindow ? draftBudget.level : 'ok'}`}
                  title={draftBreakdown
                    ? `草稿估算 ${draftTokens} 词元${contextWindow ? ` / 模型窗口 ${contextWindow.toLocaleString()}（草稿占预留回复后容量的 ${(draftBudget.ratio * 100).toFixed(1)}%）` : ''}\n`
                      + `中文 ${draftBreakdown.cjk} · 拉丁 ${draftBreakdown.latin} · 数字 ${draftBreakdown.digit} · 路径 ${draftBreakdown.dense} · 符号 ${draftBreakdown.symbol}`
                    : undefined}
                >
                  约 {draftTokens.toLocaleString()} 词元
                </span>
              ) : null}
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
