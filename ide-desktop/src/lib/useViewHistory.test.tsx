// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { describe, expect, it } from 'vitest';
import { useViewHistory } from './useViewHistory';

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

describe('view history', () => {
  it('supports back, forward, functional updates and replacing the forward branch', async () => {
    const container = document.createElement('div');
    const root = createRoot(container);
    let history!: ReturnType<typeof useViewHistory<string>>;
    function Probe() { history = useViewHistory('chat'); return null; }
    try {
      await act(async () => root.render(<Probe />));
      expect(history.canGoBack).toBe(false);
      await act(async () => history.back());
      expect(history.view).toBe('chat');
      await act(async () => history.setView('settings'));
      await act(async () => history.setView(current => current === 'settings' ? 'files' : current));
      await act(async () => history.back());
      expect(history.view).toBe('settings');
      expect(history.canGoForward).toBe(true);
      await act(async () => history.setView('settings'));
      expect(history.canGoForward).toBe(true);
      await act(async () => history.forward());
      expect(history.view).toBe('files');
      expect(history.canGoForward).toBe(false);
      await act(async () => history.back());
      await act(async () => history.setView('search'));
      expect(history.canGoForward).toBe(false);
      await act(async () => history.back());
      expect(history.view).toBe('settings');
      await act(async () => history.back());
      expect(history.view).toBe('chat');
      expect(history.canGoBack).toBe(false);
    } finally { await act(async () => root.unmount()); }
  });
});
