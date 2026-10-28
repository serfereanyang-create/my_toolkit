/*
 * pet-clamp-preview.tsx — fixture for scripts/pet-clamp-probe.cjs.
 *
 * The REAL Rail, the REAL SettingsView and the REAL PetWidget mounted with the
 * REAL stylesheet cascade in the production order (same six files as main.tsx),
 * inside the real `.chat-shell` grid. Nothing here re-implements the widget or
 * its CSS: the question the probe asks is "what does elementFromPoint return
 * over the rail's 新对话 row while the pet sits on top of it", and that answer
 * only means something against the shipped rules.
 *
 * Each surface carries its own opener id so the probe can prove that a click
 * delivered to the rail / the settings back button really reached that control
 * (its click count goes up), not merely that the DOM node exists underneath.
 *
 * Settings is a toggle, not a separate route, because `.settings-view` and
 * `.chat-shell` are both fixed-size grid containers: mounting them side by side
 * would halve the viewport and change every coordinate the probe measures.
 * Switching between them keeps the real layout the user sees.
 */

import React, { useCallback, useState } from 'react';
import { createRoot } from 'react-dom/client';

import '../src/styles.css';
import '../src/conversation-shell.css';
import '../src/settings-shell.css';
import '../src/workspace-shell.css';
import '../src/background-browser.css';
import '../src/gui-control.css';

import { initialState } from '../src/lib/state';
import { DEFAULT_PET_SETTINGS, type PetSettings } from '../src/lib/pet';
import { PetWidget } from '../src/components/PetWidget';
import { Rail } from '../src/components/Rail';
import { SettingsView } from '../src/components/Settings/SettingsView';

/* The settings store this build would hand the renderer. Only the fields the
   mounted surfaces read are filled in; anything else is the real default. */
const settingsStub = {
  activeProviderId: 'p',
  approval: 'ask' as const,
  recentWorkspaces: [],
  providers: [{ id: 'p', type: 'custom' as const, label: '工作模型', baseUrl: 'https://preview.invalid', model: 'gpt-5.4', models: [{ id: 'gpt-5.4', contextWindow: 128000 }] }],
  preferences: { theme: 'light' },
};

function Preview() {
  const [surface, setSurface] = useState<'chat' | 'settings'>('chat');
  const [pet, setPet] = useState<PetSettings>({ ...DEFAULT_PET_SETTINGS });
  const [newChats, setNewChats] = useState(0);

  const onChange = useCallback((patch: Partial<PetSettings>) => {
    setPet((current) => ({ ...current, ...patch }));
  }, []);

  const state = { ...initialState, workspaceRoot: 'C:/workspace/pet-clamp' };

  if (surface === 'settings') {
    return (
      <>
        <div className="settings-view" id="settings-surface">
          <SettingsView
            settings={settingsStub as never}
            onBack={() => setSurface('chat')}
            onSave={() => {}}
            onSaveKey={async () => {}}
          />
        </div>
        <PetWidget
          settings={pet}
          agentStatus={state.agentStatus}
          needsApproval={false}
          needsReview={false}
          signal={null}
          onChange={onChange}
          onFocusChat={() => {}}
        />
      </>
    );
  }

  return (
    <div className="chat-shell" id="chat-surface" data-newchat-clicks={newChats}>
      <Rail
        state={state as never}
        sessions={[]}
        sessionTags={{}}
        mainView="chat"
        shortcuts={{ newChat: 'Ctrl+N', search: 'Ctrl+K' }}
        runningIds={[]}
        approvals={{}}
        onNewChat={() => setNewChats((count) => count + 1)}
        onOpenWorkspace={() => {}}
        onSelectView={() => {}}
        onHelpAction={() => {}}
        onConvoAction={() => {}}
        onOpenSession={() => {}}
        onSetTags={() => {}}
      />
      <main className="main" />
      <PetWidget
        settings={pet}
        agentStatus={state.agentStatus}
        needsApproval={false}
        needsReview={false}
        signal={null}
        onChange={onChange}
        onFocusChat={() => {}}
      />
      <button
        type="button"
        id="go-settings"
        style={{ position: 'fixed', left: 8, top: 8, zIndex: 200 }}
        onClick={() => setSurface('settings')}
      >
        设置
      </button>
    </div>
  );
}

createRoot(document.getElementById('root')!).render(<Preview />);
document.documentElement.dataset.petClampPreviewReady = 'true';
