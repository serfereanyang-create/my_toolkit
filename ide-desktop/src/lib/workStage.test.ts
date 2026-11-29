import { describe, expect, it } from 'vitest';
import { inferWorkStage, normalizeWorkStage, WORK_STAGE_ORDER } from './workStage';

describe('work stage classification', () => {
  it('keeps the workflow order stable', () => {
    expect(WORK_STAGE_ORDER).toEqual(['discover', 'research', 'route', 'execute', 'verify']);
  });

  it('classifies discovery, research, control and verification tools', () => {
    expect(inferWorkStage('discover_application')).toBe('discover');
    expect(inferWorkStage('web_search')).toBe('research');
    expect(inferWorkStage('application_route')).toBe('route');
    expect(inferWorkStage('background_app_click')).toBe('execute');
    expect(inferWorkStage('run_command', { command: 'npm test' })).toBe('verify');
  });

  it('accepts explicit stages from newer event producers', () => {
    expect(normalizeWorkStage('research')).toBe('research');
    expect(normalizeWorkStage('unknown')).toBeUndefined();
    expect(inferWorkStage('run_command', undefined, 'route')).toBe('route');
  });
});
