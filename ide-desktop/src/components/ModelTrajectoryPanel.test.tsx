import { describe, expect, it, vi } from 'vitest';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

vi.stubGlobal('window', {
  setInterval: () => 1,
  clearInterval: () => undefined,
  zcodeDesktop: { sessions: { trajectory: async () => ({ ok: true, records: [] }) } },
});

const { ModelTrajectoryPanel, formatDuration } = await import('./ModelTrajectoryPanel');

describe('model trajectory panel', () => {
  it('exposes a manual refresh control for live trajectory data', () => {
    const markup = renderToStaticMarkup(createElement(ModelTrajectoryPanel, { sessionId: 'session-1' }));
    expect(markup).toContain('aria-label="刷新模型轨迹"');
  });

  it('formats elapsed model time consistently', () => {
    expect(formatDuration(850)).toBe('850ms');
    expect(formatDuration(1250)).toBe('1s');
    expect(formatDuration(61_000)).toBe('1m 01s');
  });

  it('disables refresh until a session is selected', () => {
    const markup = renderToStaticMarkup(createElement(ModelTrajectoryPanel));
    expect(markup).toMatch(/aria-label="刷新模型轨迹"[^>]*disabled=""/);
  });
});
