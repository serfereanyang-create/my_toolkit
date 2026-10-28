import { describe, expect, it } from 'vitest';
import { chooseNativePreviewTabId, nextPreviewTabId } from '../../lib/previewNavigation';

describe('preview tab keyboard navigation', () => {
  const ids = ['one', 'two', 'three'];

  it('wraps left and right around the tab list', () => {
    expect(nextPreviewTabId(ids, 'one', 'ArrowLeft')).toBe('three');
    expect(nextPreviewTabId(ids, 'three', 'ArrowRight')).toBe('one');
    expect(nextPreviewTabId(ids, 'two', 'ArrowRight')).toBe('three');
  });

  it('supports Home and End and handles an empty list', () => {
    expect(nextPreviewTabId(ids, 'two', 'Home')).toBe('one');
    expect(nextPreviewTabId(ids, 'two', 'End')).toBe('three');
    expect(nextPreviewTabId([], null, 'Home')).toBeNull();
  });

  it('assigns the active native pane when entering grid and preserves a valid owner', () => {
    const tabs = [
      { id: 'pdf', kind: 'pdf' as const },
      { id: 'image', kind: 'image' as const },
    ];
    expect(chooseNativePreviewTabId(tabs, null, 'pdf')).toBe('pdf');
    expect(chooseNativePreviewTabId(tabs, 'pdf', 'image')).toBe('pdf');
    expect(chooseNativePreviewTabId(tabs, 'missing', 'image')).toBeNull();
  });
});
