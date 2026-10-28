/*
 * help-overlay-preview.tsx — fixture for scripts/help-overlay-probe.cjs.
 *
 * Mounts the REAL HelpOverlay with a trigger button and a "behind" button, plus
 * a ConfirmDialog that can be stacked on top of it. Everything is driven
 * through window.helpPreview so the probe only has to press real keys.
 *
 * The `menu-*` half mirrors the shipping composition: App.tsx keeps
 * `helpOverlay` state, Rail.tsx keeps `helpOpen` state, and picking an item
 * calls `setHelpOpen(false)` + `setHelpOverlay(action)` from the same click —
 * one React commit that unmounts HelpMenu and mounts HelpOverlay. The fixture
 * uses the real Rail trigger + HelpMenu markup so the probe can measure that
 * path instead of only the synthetic "a button that stays mounted" one.
 *
 * The overlay lives inside `.preview-host`, a plain block container: that is
 * the shape it has in App.tsx (inline in the app tree, no portal), so anything
 * the probe measures about stacking is measured where it ships.
 */

import React, { useCallback, useEffect, useState } from 'react';
import { createRoot } from 'react-dom/client';

import '../src/styles.css';
import '../src/conversation-shell.css';
import '../src/settings-shell.css';
import '../src/workspace-shell.css';
import '../src/background-browser.css';
import '../src/gui-control.css';

(window as unknown as { zcodeDesktop: unknown }).zcodeDesktop = {
  app: { getVersion: async () => ({ version: '0.1.0' }) },
};

const [{ HelpOverlay }, { ConfirmDialog }, { HelpMenu }] = await Promise.all([
  import('../src/components/HelpOverlay'),
  import('../src/components/ConfirmDialog'),
  import('../src/components/HelpMenu'),
]);

function Preview() {
  const [help, setHelp] = useState(false);
  const [menuOpen, setMenuOpen] = useState(false);
  const [helpRenders, setHelpRenders] = useState(0);
  const [confirmOpen, setConfirmOpen] = useState(false);
  const [log, setLog] = useState<string[]>([]);

  const openHelp = useCallback(() => {
    setHelp(true);
    setHelpRenders((count) => count + 1);
  }, []);
  const closeHelp = useCallback(() => { setLog((lines) => [...lines, 'onClose']); setHelp(false); }, []);

  useEffect(() => {
    (window as unknown as { helpPreview: unknown }).helpPreview = {
      openHelp,
      closeHelp,
      openConfirm: () => setConfirmOpen(true),
      closeConfirm: () => setConfirmOpen(false),
      openMenu: () => setMenuOpen(true),
      closeMenu: () => setMenuOpen(false),
      isOpen: () => help,
      renders: () => helpRenders,
      log: () => log,
      /* Real click on the trigger, so focus starts where a user's focus starts
         (a click moves focus to the button in Chromium). */
      clickTrigger: () => {
        const button = document.getElementById('help-opener');
        button?.focus();
        button?.click();
      },
      /* Same state changes Rail + App make when a HelpMenu row is picked:
         menu closes and the overlay opens in one batched commit. */
      pickMenuHelp: () => {
        const row = [...document.querySelectorAll<HTMLButtonElement>('.help-menu .help-row')]
          .find((element) => element.textContent?.includes('帮助'));
        if (!row) return false;
        row.focus();
        row.click();
        return true;
      },
    };
  }, [openHelp, closeHelp, helpRenders, log]);

  return (
    <div className="preview-host">
      <button type="button" id="help-opener" className="icon-button" aria-label="帮助" onClick={openHelp}>?</button>
      <button type="button" id="behind-1" className="icon-button" aria-label="背后按钮">一</button>
      <button type="button" id="behind-2" className="icon-button" aria-label="背后按钮二">二</button>
      <a href="#behind" id="behind-link">背后链接</a>

      {/* Rail foot: same two-state nesting as Rail.tsx. */}
      <div className="rail-foot-anchor" style={{ position: 'relative' }}>
        {menuOpen && (
          <HelpMenu
            onClose={() => setMenuOpen(false)}
            onPick={(action) => {
              setMenuOpen(false);
              if (action === 'whats-new' || action === 'help') openHelp();
            }}
          />
        )}
        <button type="button" id="rail-help" className="rail-item" onClick={() => setMenuOpen((open) => !open)}>
          帮助
        </button>
      </div>

      <div className="preview-filler" style={{ height: 600 }} />

      {help && <HelpOverlay initialTab="help" onClose={closeHelp} />}

      <ConfirmDialog
        open={confirmOpen}
        title="叠在帮助之上的确认框"
        message="用于验证 Esc 只关最上层。"
        onConfirm={() => setConfirmOpen(false)}
        onCancel={() => setConfirmOpen(false)}
      />
    </div>
  );
}

createRoot(document.getElementById('root')!).render(<Preview />);

requestAnimationFrame(() => requestAnimationFrame(() => {
  document.documentElement.dataset.helpPreviewReady = 'true';
}));
