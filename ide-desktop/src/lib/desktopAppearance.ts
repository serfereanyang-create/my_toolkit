import type { DesktopPreferences } from '../types';

export const APPEARANCE_CACHE_KEY = 'yoycode.appearance.v1';

export function normalizeDesktopAppearance(preferences: DesktopPreferences = {}) {
  return {
    theme: preferences.theme === 'light' || preferences.theme === 'system' ? preferences.theme : 'dark',
    uiDensity: preferences.uiDensity === 'compact' ? 'compact' : 'comfortable',
    sidebarWidth: typeof preferences.sidebarWidth === 'number' && Number.isFinite(preferences.sidebarWidth)
      ? Math.max(200, Math.min(480, preferences.sidebarWidth)) : 232,
    uiFontSize: typeof preferences.uiFontSize === 'number' && Number.isFinite(preferences.uiFontSize)
      ? Math.max(12, Math.min(20, preferences.uiFontSize)) : 14,
  } as const;
}

export function applyDesktopAppearance(preferences: DesktopPreferences) {
  const appearance = normalizeDesktopAppearance(preferences);
  const root = document.documentElement;
  root.dataset.theme = appearance.theme === 'system'
    ? (window.matchMedia?.('(prefers-color-scheme: dark)').matches ? 'dark' : 'light') : appearance.theme;
  root.dataset.density = appearance.uiDensity;
  root.style.setProperty('--boot-sidebar-width', `${appearance.sidebarWidth}px`);
  try { window.localStorage.setItem(APPEARANCE_CACHE_KEY, JSON.stringify(appearance)); }
  catch { /* The host settings remain authoritative when local storage is unavailable. */ }
}
