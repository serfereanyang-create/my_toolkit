import { useEffect, useRef, useState } from 'react';
import {
  ArrowLeft, Search, Settings as SettingsIcon, Sun,
  Sparkles, Keyboard, Puzzle, Globe, MousePointer2,
  Anchor, Network, GitBranch, TerminalSquare, GitFork, Archive, Boxes, BarChart3,
} from 'lucide-react';
import type { ReactNode } from 'react';
import type { DesktopSettings, DesktopPreferences } from '../../types';
import { GeneralSettings } from './GeneralSettings';
import { AppearanceSettings } from './AppearanceSettings';
import { PersonalizeSettings } from './PersonalizeSettings';
import { ShortcutsSettings } from './ShortcutsSettings';
import { PluginsSettings } from './PluginsSettings';
import { BrowserSettings } from './BrowserSettings';
import { ComputerSettings } from './ComputerSettings';
import { HooksSettings } from './HooksSettings';
import { ConnectionsSettings } from './ConnectionsSettings';
import { GitSettings } from './GitSettings';
import { EnvironmentSettings } from './EnvironmentSettings';
import { WorktreesSettings } from './WorktreesSettings';
import { ArchivedSettings } from './ArchivedSettings';
import { ModelSettings } from './ModelSettings';
import { UsageSettings } from './UsageSettings';
import { searchNavIds } from '../../lib/settingsSearch';
import { UI_FONT_SIZE_DEFAULT, clampCodeFontSize, clampUiFontSize } from '../../lib/uiFontSize';
import { cleanIpcError } from '../../lib/actionFailure';

const CHINESE_FONT_DEFAULT = 'Microsoft YaHei UI, Microsoft YaHei, PingFang SC, Noto Sans CJK SC, sans-serif';
const ENGLISH_FONT_DEFAULT = 'Inter, Segoe UI, system-ui, -apple-system, BlinkMacSystemFont, sans-serif';

export type SettingsNavId =
  | 'general' | 'appearance' | 'model' | 'usage' | 'personalize' | 'shortcuts'
  | 'plugins' | 'browser' | 'computer'
  | 'hooks' | 'connections' | 'git' | 'environment' | 'worktrees'
  | 'archived';

type NavId = SettingsNavId;

type NavItem = { id: NavId; label: string; icon: ReactNode };
type NavGroup = { heading: string; items: NavItem[] };

const NAV_GROUPS: NavGroup[] = [
  {
    heading: '个人',
    items: [
      { id: 'general', label: '常规', icon: <SettingsIcon size={17} /> },
      { id: 'appearance', label: '外观', icon: <Sun size={17} /> },
      { id: 'model', label: '模型', icon: <Boxes size={17} /> },
      { id: 'usage', label: '用量统计', icon: <BarChart3 size={17} /> },
      { id: 'personalize', label: '个性化', icon: <Sparkles size={17} /> },
      { id: 'shortcuts', label: '键盘快捷键', icon: <Keyboard size={17} /> },
    ],
  },
  {
    heading: '集成',
    items: [
      { id: 'plugins', label: '插件', icon: <Puzzle size={17} /> },
      { id: 'browser', label: '浏览器', icon: <Globe size={17} /> },
      { id: 'computer', label: '电脑操控', icon: <MousePointer2 size={17} /> },
    ],
  },
  {
    heading: '编码',
    items: [
      { id: 'hooks', label: '钩子', icon: <Anchor size={17} /> },
      { id: 'connections', label: '连接', icon: <Network size={17} /> },
      { id: 'git', label: 'Git', icon: <GitBranch size={17} /> },
      { id: 'environment', label: '环境', icon: <TerminalSquare size={17} /> },
      { id: 'worktrees', label: '工作树', icon: <GitFork size={17} /> },
    ],
  },
  {
    heading: '已归档',
    items: [
      { id: 'archived', label: '已归档的聊天', icon: <Archive size={17} /> },
    ],
  },
];

export function SettingsView({ settings, onBack, onSave, onSaveKey, initialPage, sessionId, workspaceRoot, onOpenWorktree, onOpenWorkspace, onOpenConnection }: {
  settings: DesktopSettings;
  onBack: () => void;
  onSave: (settings: DesktopSettings) => Promise<unknown> | void;
  onSaveKey: (providerId: string, apiKey: string) => Promise<void>;
  initialPage?: SettingsNavId;
  /** Active session, so session-scoped panels read the right one. */
  sessionId?: string;
  workspaceRoot?: string;
  onOpenWorktree?: (path: string) => Promise<void>;
  onOpenWorkspace?: (path: string) => Promise<void>;
  onOpenConnection?: (id: string) => void;
}) {
  const [active, setActive] = useState<NavId>(initialPage ?? 'general');
  const [query, setQuery] = useState('');
  const [saveError, setSaveError] = useState<string | null>(null);
  const [failedSave, setFailedSave] = useState<DesktopSettings | null>(null);
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState(false);
  const saveRevision = useRef(0);
  const pendingWrites = useRef(0);
  const savedNoticeTimer = useRef<number | null>(null);
  const lastPropSettings = useRef(settings);
  const latestSettings = useRef(settings);
  const [draftSettings, setDraftSettings] = useState(settings);

  useEffect(() => () => {
    if (savedNoticeTimer.current !== null) window.clearTimeout(savedNoticeTimer.current);
  }, []);

  // Keep the settings form responsive while IPC writes are in flight. The
  // parent receives each successful write asynchronously, so using only the
  // prop here let a fast second change rebuild its payload from the previous
  // snapshot and silently erase the first change.
  useEffect(() => {
    if (lastPropSettings.current === settings) return;
    lastPropSettings.current = settings;
    if (pendingWrites.current === 0) {
      latestSettings.current = settings;
      setDraftSettings(settings);
    }
  }, [settings]);

  // Every page persists through the open `preferences` record. savePref merges
  // a partial patch so pages only pass the keys they own. All settings pages
  // use this wrapper so a rejected settings.set cannot become a silent click.
  const prefs = draftSettings.preferences ?? {};
  const persistSettings = async (next: DesktopSettings) => {
    const revision = ++saveRevision.current;
    latestSettings.current = next;
    setDraftSettings(next);
    pendingWrites.current += 1;
    setSaving(true);
    setSaved(false);
    if (savedNoticeTimer.current !== null) {
      window.clearTimeout(savedNoticeTimer.current);
      savedNoticeTimer.current = null;
    }
    setSaveError(null);
    try {
      await onSave(next);
      if (revision === saveRevision.current) {
        setFailedSave(null);
        setSaved(true);
        savedNoticeTimer.current = window.setTimeout(() => {
          if (revision === saveRevision.current) setSaved(false);
          savedNoticeTimer.current = null;
        }, 1800);
      }
    } catch (error) {
      if (revision === saveRevision.current) {
        setFailedSave(next);
        setSaveError(cleanIpcError(error));
      }
    } finally {
      pendingWrites.current = Math.max(0, pendingWrites.current - 1);
      if (revision === saveRevision.current) setSaving(false);
    }
  };
  const savePref = (patch: DesktopPreferences) => {
    const base = latestSettings.current;
    void persistSettings({ ...base, preferences: { ...base.preferences, ...patch } });
  };

  // Iteration 15: fuzzy + bilingual keyword nav search (lib/settingsSearch)
  // instead of the old label-substring-only filter. Matched ids keep the
  // group order; ranking determines membership only.
  const matchedIds = searchNavIds(query, NAV_GROUPS.flatMap((group) => group.items.map((item) => ({ id: item.id, label: item.label, keywords: '' }))));
  const filteredGroups = query.trim()
    ? NAV_GROUPS.map((group) => ({
        ...group,
        items: group.items.filter((item) => matchedIds.includes(item.id)),
      })).filter((group) => group.items.length > 0)
    : NAV_GROUPS;

  useEffect(() => {
    if (!query.trim() || matchedIds.includes(active)) return;
    const next = matchedIds[0] as NavId | undefined;
    if (next) setActive(next);
  }, [active, matchedIds, query]);

  return (
    <div className="settings-view">
      <nav className="settings-nav">
        <button className="back-button" onClick={onBack}>
          <ArrowLeft size={16} />
          <span>返回应用</span>
        </button>

        <div className="settings-search">
          <Search size={15} />
          <input
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            placeholder="搜索设置..."
            aria-label="搜索设置项"
          />
        </div>

        <div className="settings-nav-scroll">
          {filteredGroups.map((group) => (
            <div key={group.heading} className="settings-nav-group">
              <div className="settings-nav-heading">{group.heading}</div>
              {group.items.map((item) => (
                <button
                  key={item.id}
                  className={`settings-nav-item ${active === item.id ? 'active' : ''}`}
                  onClick={() => setActive(item.id)}
                >
                  <span className="settings-nav-icon">{item.icon}</span>
                  <span className="settings-nav-label">{item.label}</span>
                </button>
              ))}
            </div>
          ))}
        </div>
      </nav>

      <div className="settings-content">
        {(saving || saveError || saved) && (
          <div className={saveError ? 'settings-error-row' : 'settings-notice-row'} role={saveError ? 'alert' : 'status'} aria-live="polite">
            <span>{saveError ? `设置保存失败：${saveError}` : saving ? '正在保存设置…' : '设置已保存'}</span>
            {saveError && failedSave && <button type="button" onClick={() => void persistSettings(failedSave)}>重试</button>}
            {saveError && <button type="button" onClick={() => { setSaveError(null); setFailedSave(null); }}>关闭</button>}
          </div>
        )}
        {active === 'general' && (
          <GeneralSettings
            prefs={prefs}
            savePref={savePref}
            approval={draftSettings.approval}
            onApprovalChange={(approval) => void persistSettings({ ...latestSettings.current, approval })}
          />
        )}
        {active === 'appearance' && (
          <AppearanceSettings
            theme={draftSettings.preferences?.theme ?? 'dark'}
            onThemeChange={(theme) => savePref({ theme })}
            uiFontSize={clampUiFontSize(draftSettings.preferences?.uiFontSize) ?? UI_FONT_SIZE_DEFAULT}
            codeFontSize={clampCodeFontSize(draftSettings.preferences?.codeFontSize) ?? 12}
            chineseFont={String(draftSettings.preferences?.uiChineseFont || CHINESE_FONT_DEFAULT)}
            englishFont={String(draftSettings.preferences?.uiEnglishFont || ENGLISH_FONT_DEFAULT)}
            onFontSizeChange={(next) => savePref(next)}
            onFontChange={(next) => savePref(next)}
            editorTabSize={Number(draftSettings.preferences?.editorTabSize) || 2}
            editorMinimap={draftSettings.preferences?.editorMinimap === true}
            editorWordWrap={draftSettings.preferences?.editorWordWrap === true}
            onEditorPrefChange={(next) => savePref(next)}
            prefs={prefs}
            savePref={savePref}
          />
        )}
        {active === 'model' && <ModelSettings settings={draftSettings} onSave={(next) => void persistSettings(next)} onSaveKey={onSaveKey} />}
        {active === 'usage' && <UsageSettings activeProviderId={draftSettings.activeProviderId} />}
        {active === 'personalize' && <PersonalizeSettings prefs={prefs} savePref={savePref} />}
        {active === 'shortcuts' && <ShortcutsSettings />}
        {active === 'plugins' && <PluginsSettings prefs={prefs} savePref={savePref} />}
        {active === 'browser' && <BrowserSettings />}
        {active === 'computer' && <ComputerSettings prefs={prefs} savePref={savePref} />}
        {active === 'hooks' && <HooksSettings workspaceRoot={workspaceRoot} />}
        {active === 'connections' && <ConnectionsSettings onOpenConnection={onOpenConnection} />}
        {active === 'git' && <GitSettings prefs={prefs} savePref={savePref} />}
        {active === 'environment' && <EnvironmentSettings onOpenWorkspace={onOpenWorkspace} />}
        {active === 'worktrees' && <WorktreesSettings prefs={prefs} savePref={savePref} workspaceRoot={workspaceRoot} onOpenWorktree={onOpenWorktree} />}
        {active === 'archived' && <ArchivedSettings />}
      </div>
    </div>
  );
}
