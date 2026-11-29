// Classic local script: apply persisted appearance before the first paint.
(() => {
  let cached = {};
  try { cached = JSON.parse(localStorage.getItem('yoycode.appearance.v1') || '{}') || {}; } catch {}
  const host = window.zcodeDesktop && window.zcodeDesktop.bootAppearance;
  const prefs = host && typeof host === 'object' ? host : cached;
  const mode = prefs.theme === 'light' || prefs.theme === 'system' ? prefs.theme : 'dark';
  const root = document.documentElement;
  root.dataset.theme = mode === 'system'
    ? (host && host.resolvedTheme || (matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light')) : mode;
  root.dataset.density = prefs.uiDensity === 'compact' ? 'compact' : 'comfortable';
  const width = Number.isFinite(prefs.sidebarWidth) ? Math.max(200, Math.min(480, prefs.sidebarWidth)) : 232;
  root.style.setProperty('--boot-sidebar-width', width + 'px');
  const font = Number.isFinite(prefs.uiFontSize) ? Math.max(12, Math.min(20, prefs.uiFontSize)) : 14;
  root.style.setProperty('--fs-base', font + 'px');
})();
