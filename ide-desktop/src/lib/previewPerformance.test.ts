import { describe, it, expect } from 'vitest';
import { appReducer, initialState } from './state';
import { browserPreviewTab } from './sidebarApps';

describe('preview state render boundaries', () => {
  const tab = { ...browserPreviewTab('https://example.com', 'browser'), status: 'ready' as const, pageColors: { top: '#fff', bottom: '#fff' } };
  const state = { ...initialState, preview: { ...initialState.preview, tabs: [tab] } };
  it('repeated metadata, empty patches and retired pane messages keep the application state', () => {
    for (const patch of [{ status: 'ready' as const }, { pageColors: { top: '#fff', bottom: '#fff' } }, {}, { error: undefined }]) {
      expect(appReducer(state, { type: 'preview/update', id: tab.id, patch })).toBe(state);
    }
    expect(appReducer(state, { type: 'preview/update', id: 'closed', patch: { status: 'ready' } })).toBe(state);
  });
  it('actual navigation, loading, errors, and cleared page colors still propagate', () => {
    for (const patch of [{ currentUrl: 'https://example.com/next' }, { status: 'loading' as const }, { error: 'failure' }, { pageColors: null }, { pageColors: { top: '#000', bottom: '#fff' } }]) {
      const next = appReducer(state, { type: 'preview/update', id: tab.id, patch });
      expect(next).not.toBe(state);
      expect(next.preview.tabs[0]).toMatchObject(patch);
      expect(next.chat).toBe(state.chat);
    }
  });
});
