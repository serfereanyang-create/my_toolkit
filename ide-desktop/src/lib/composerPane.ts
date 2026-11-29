export type ComposerPane = 'plugins' | 'model' | 'thinking' | 'scope' | 'approval' | 'context' | 'slash' | 'mention';
export type ComposerPaneAction = { type: 'open' | 'toggle' | 'close'; pane: ComposerPane } | { type: 'reset' };

// A late outside-click callback from a replaced menu cannot dismiss its successor.
export function composerPaneReducer(current: ComposerPane | null, action: ComposerPaneAction): ComposerPane | null {
  if (action.type === 'reset') return null;
  if (action.type === 'open') return action.pane;
  if (action.type === 'toggle') return current === action.pane ? null : action.pane;
  return current === action.pane ? null : current;
}
