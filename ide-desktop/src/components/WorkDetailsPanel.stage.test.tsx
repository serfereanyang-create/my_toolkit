import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { WorkDetailsPanel } from './WorkDetailsPanel';
import { initialState } from '../lib/state';

describe('WorkDetailsPanel active workflow stage', () => {
  it('shows the current stage in the panel header while a turn is running', () => {
    const markup = renderToStaticMarkup(createElement(WorkDetailsPanel, {
      state: {
        ...initialState,
        workPhase: 'executing',
        activeWorkStage: 'research',
      },
      onClose: () => undefined,
    }));

    expect(markup).toContain('当前：调研');
  });

  it('shows the terminal outcome after the stage is cleared', () => {
    const markup = renderToStaticMarkup(createElement(WorkDetailsPanel, {
      state: {
        ...initialState,
        workPhase: 'failed',
        activeWorkStage: null,
      },
      onClose: () => undefined,
    }));

    expect(markup).toContain('执行失败');
    expect(markup).not.toContain('当前：');
  });
});
