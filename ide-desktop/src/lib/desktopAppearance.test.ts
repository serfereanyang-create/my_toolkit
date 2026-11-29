import { describe, expect, it } from 'vitest';
import { normalizeDesktopAppearance } from './desktopAppearance';

describe('desktop appearance bounds and storage whitelist', () => {
  it('defaults to the existing dark theme and comfortable density', () => {
    expect(normalizeDesktopAppearance()).toEqual({ theme: 'dark', uiDensity: 'comfortable', sidebarWidth: 232, uiFontSize: 14 });
  });
  it('bounds imported widths and font sizes without changing the font for density', () => {
    expect(normalizeDesktopAppearance({ theme: 'system', uiDensity: 'compact', sidebarWidth: 5000, uiFontSize: 20 }))
      .toEqual({ theme: 'system', uiDensity: 'compact', sidebarWidth: 480, uiFontSize: 20 });
    expect(normalizeDesktopAppearance({ sidebarWidth: -1, uiFontSize: 0 }).sidebarWidth).toBe(200);
    expect(normalizeDesktopAppearance({ uiFontSize: 0 }).uiFontSize).toBe(12);
  });
  it('recovers invalid numeric values and caches only appearance fields', () => {
    const prefs = { sidebarWidth: NaN, uiFontSize: Infinity, apiKey: 'private', computerAllowedApps: ['local'] };
    expect(normalizeDesktopAppearance(prefs)).toEqual({ theme: 'dark', uiDensity: 'comfortable', sidebarWidth: 232, uiFontSize: 14 });
  });
});
