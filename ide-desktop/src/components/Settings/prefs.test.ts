import { describe, expect, it } from 'vitest';
import { normalizeInterfaceLanguage } from './prefs';

describe('normalizeInterfaceLanguage', () => {
  it('accepts legacy and locale-specific Chinese values', () => {
    expect(normalizeInterfaceLanguage('zh')).toBe('zh');
    expect(normalizeInterfaceLanguage('zh-CN')).toBe('zh');
    expect(normalizeInterfaceLanguage('ZH-hans')).toBe('zh');
  });

  it('accepts locale-specific English values and system aliases', () => {
    expect(normalizeInterfaceLanguage('en-US')).toBe('en');
    expect(normalizeInterfaceLanguage('system')).toBe('auto');
    expect(normalizeInterfaceLanguage('AUTO')).toBe('auto');
  });

  it('falls back safely for invalid values', () => {
    expect(normalizeInterfaceLanguage('fr-FR')).toBe('auto');
    expect(normalizeInterfaceLanguage(null)).toBe('auto');
  });
});
