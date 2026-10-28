/**
 * HelpOverlay.tsx — 新功能 / 帮助内容悬浮层
 *
 * 渲染 helpContent.ts 的版本化内容；"新功能"页高亮与当前 app 版本一致的
 * 条目，"帮助"页列出真实可用的功能说明。Esc / 点击遮罩关闭。
 */
import { useEffect, useId, useMemo, useRef, useState } from 'react';
import { X } from 'lucide-react';
import { desktop } from '../lib/ipc';
import { HELP_TOPICS, WHATS_NEW } from '../lib/helpContent';
import { useModalFocus } from '../lib/useModalFocus';

export type HelpOverlayTab = 'whats-new' | 'help';

/* Visually hidden, still in the accessibility tree: the dialog's accessible
   name comes from this heading (aria-labelledby), which is the pattern the
   other dialogs use. Inline because the overlay owns its markup; adding a
   .sr-only class would mean editing the shared stylesheet. */
const VISUALLY_HIDDEN: React.CSSProperties = {
  position: 'absolute',
  width: 1,
  height: 1,
  margin: -1,
  padding: 0,
  border: 0,
  overflow: 'hidden',
  clip: 'rect(0 0 0 0)',
  whiteSpace: 'nowrap',
};

/** Focusable descendants of `root`, in tab order — same selector the modal
 *  trap uses, so the fallback lands on a control Tab can reach again. */
function firstControl(root: HTMLElement): HTMLElement | null {
  return root.querySelector<HTMLElement>(
    'button:not([disabled]), a[href], input:not([disabled]), textarea:not([disabled]), select:not([disabled]), [tabindex]',
  );
}

function normalizeVersion(raw: string): string {
  const match = raw.match(/\d+(?:\.\d+){0,3}/);
  return match ? match[0] : raw.trim();
}

/**
 * Focus: aria-modal overlay, so it goes through the shared useModalFocus trap
 * like every other dialog. Before that it had only a bare document Escape
 * listener — focus stayed on the button that opened help (i.e. behind the
 * overlay), Tab walked the rail and composer underneath it, and closing left
 * focus on <body>. Escape still closes; it just comes from the trap now, which
 * also means it is released when a nested dialog is on top.
 *
 * Focus return: in the app, help is opened from a HelpMenu row, and the menu
 * (Rail's `helpOpen={false}`) unmounts in the same commit that mounts this
 * overlay. The trap therefore captures the row as its restore target, and by
 * the time it closes the row is gone — measured before this fix: the rail
 * button that opened the menu did not get focus back, it landed on <body>.
 * This component captures the opener itself (see `captureOpener`), and on
 * close hands focus back to it; when it has been unmounted along with its
 * menu, it falls back to the surviving trigger in the menu's
 * `.rail-foot-anchor` instead of leaving focus on <body>.
 *
 * The restore is a rAF scheduled from an effect cleanup (not a layout-effect
 * cleanup): the trap's own restore is a rAF scheduled from its layout-effect
 * cleanup, so a rAF registered from an effect cleanup is created after it and
 * runs after it, which is what lets this one have the last word.
 */
export function HelpOverlay({ initialTab, onClose }: { initialTab: HelpOverlayTab; onClose: () => void }) {
  const [tab, setTab] = useState<HelpOverlayTab>(initialTab);
  const [appVersion, setAppVersion] = useState<string>('');
  const closeRef = useRef<HTMLButtonElement | null>(null);
  const headingId = useId();
  const openerRef = useRef<HTMLElement | null>(null);
  const restoredRef = useRef(false);
  // useModalFocus types its ref as HTMLElement (its other consumers are
  // <section> dialogs); this overlay is a <div>, so narrow it here.
  const dialogRef = useModalFocus(true, closeRef, { onEscape: onClose }) as React.RefObject<HTMLDivElement>;

  /* Ref callbacks run during the commit, i.e. BEFORE every layout effect in
     the same render — including the trap's, which moves focus to the close
     button. Reading document.activeElement there is the only way to see the
     real opener; a layout effect would already be looking at our own close
     button (measured: it was).

     Capture once only: this component re-renders when the version resolves,
     which calls the ref again with a fresh function (and null on the old
     one), and by then focus is inside the overlay. */
  const captureOpener = (node: HTMLDivElement | null) => {
    if (node && !openerRef.current) {
      const active = document.activeElement;
      if (active instanceof HTMLElement && active !== document.body && !node.contains(active)) {
        openerRef.current = active;
      }
    }
    (dialogRef as React.MutableRefObject<HTMLDivElement | null>).current = node;
  };

  useEffect(() => () => {
    // A dialog opened above us may still own focus; do not pull it out from
    // under that dialog when the overlay underneath goes away.
    const activeNow = document.activeElement;
    const above = activeNow instanceof HTMLElement ? activeNow.closest<HTMLElement>('[aria-modal="true"]') : null;
    if (above && above.isConnected) return;
    const restore = () => {
      if (restoredRef.current) return;
      restoredRef.current = true;
      const opener = openerRef.current;
      const target = opener?.isConnected
        ? opener
        // The HelpMenu row unmounted with its menu, so its ancestor chain was
        // cut on removal; resolve through the menu's anchor to the rail button.
        : document.querySelector<HTMLElement>('.rail-foot-anchor button');
      if (target) { target.focus(); return; }
      // Last resort: do not leave the next Tab starting over at <body>.
      if (document.activeElement === document.body || document.activeElement === null) {
        firstControl(document.body)?.focus();
      }
    };
    requestAnimationFrame(restore);
  }, []);

  useEffect(() => setTab(initialTab), [initialTab]);

  useEffect(() => {
    let cancelled = false;
    desktop.app.getVersion()
      .then((result) => { if (!cancelled) setAppVersion(normalizeVersion(result.version)); })
      .catch(() => { /* version stays empty; nothing is highlighted */ });
    return () => { cancelled = true; };
  }, []);

  const currentEntry = useMemo(
    () => WHATS_NEW.find((entry) => entry.version === appVersion) ?? WHATS_NEW[0],
    [appVersion],
  );

  return (
    <div
      className="help-overlay"
      role="dialog"
      aria-modal="true"
      aria-labelledby={headingId}
      ref={captureOpener}
      tabIndex={-1}
      onClick={onClose}
    >
      <div className="help-overlay-card" onClick={(event) => event.stopPropagation()}>
        <div className="help-overlay-head">
          <h2 id={headingId} style={VISUALLY_HIDDEN}>帮助与新功能</h2>
          <div className="help-overlay-tabs" role="tablist" aria-label="新功能与帮助">
            <button role="tab" aria-selected={tab === 'whats-new'} className={tab === 'whats-new' ? 'active' : ''} onClick={() => setTab('whats-new')}>新功能</button>
            <button role="tab" aria-selected={tab === 'help'} className={tab === 'help' ? 'active' : ''} onClick={() => setTab('help')}>帮助</button>
          </div>
          <span className="help-overlay-version">{appVersion ? `v${appVersion}` : ''}</span>
          <button ref={closeRef} className="help-overlay-close" onClick={onClose} title="关闭" aria-label="关闭"><X size={16} /></button>
        </div>

        <div className="help-overlay-body">
          {tab === 'whats-new' && (
            <div className="help-whats-new">
              {WHATS_NEW.map((entry) => (
                <section key={entry.version} className={entry === currentEntry ? 'help-entry current' : 'help-entry'}>
                  <h3>
                    v{entry.version}
                    {entry === currentEntry && <span className="help-entry-badge">当前版本</span>}
                    <span className="help-entry-date">{entry.date}</span>
                  </h3>
                  <ul>
                    {entry.highlights.map((item, index) => <li key={index}>{item}</li>)}
                  </ul>
                </section>
              ))}
            </div>
          )}

          {tab === 'help' && (
            <div className="help-topics">
              {HELP_TOPICS.map((topic) => (
                <section key={topic.id} className="help-topic">
                  <h3>{topic.title}</h3>
                  {topic.body.map((line, index) => <p key={index}>{line}</p>)}
                </section>
              ))}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
