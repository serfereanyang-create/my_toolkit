import { describe, expect, it } from 'vitest';
import { composerPaneReducer } from './composerPane';

describe('composer menu transition races', () => {
  it('replaces approval with model without leaving an approval layer mounted', () => {
    const approval = composerPaneReducer(null, { type: 'open', pane: 'approval' });
    const model = composerPaneReducer(approval, { type: 'toggle', pane: 'model' });
    expect(model).toBe('model');
    expect(composerPaneReducer(model, { type: 'close', pane: 'approval' })).toBe('model');
  });
  it('preserves a slash picker when unrelated mention detection closes, then resets on session change', () => {
    const slash = composerPaneReducer('mention', { type: 'open', pane: 'slash' });
    expect(composerPaneReducer(slash, { type: 'close', pane: 'mention' })).toBe('slash');
    expect(composerPaneReducer(slash, { type: 'reset' })).toBeNull();
  });
});
