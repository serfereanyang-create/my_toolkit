import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { TurnSummary } from './TurnSummary';

describe('TurnSummary workflow stages', () => {
  it('renders the ordered workflow strip from tool stages', () => {
    const markup = renderToStaticMarkup(createElement(TurnSummary, {
      item: {
        id: 'turn-1',
        kind: 'turn',
        startedAt: 1,
        endedAt: 2,
        steps: [
          { id: 'verify', kind: 'tool', tool: 'run_command', stage: 'verify', status: 'done', input: { command: 'npm test' } },
          { id: 'discover', kind: 'tool', tool: 'discover_application', stage: 'discover', status: 'done', input: { target: 'word' } },
        ],
        files: [],
        added: 0,
        removed: 0,
      },
      onApprove: () => undefined,
      onUndo: () => undefined,
      now: 2,
    }));

    expect(markup).toContain('turn-stage-strip');
    expect(markup.indexOf('>发现<')).toBeLessThan(markup.indexOf('>验证<'));
  });
});
