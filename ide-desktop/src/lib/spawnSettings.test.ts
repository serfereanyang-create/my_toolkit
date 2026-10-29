import { describe, expect, it } from 'vitest';
import { decideSpawnSettingsApply } from './spawnSettings';

/*
 * Model / approval / plugin-scope changes are argv on the CLI child. The
 * composer badge shows the NEW value as soon as settings are saved, so the
 * child that keeps running must be replaced or the UI lies about what is
 * answering.
 */
describe('decideSpawnSettingsApply', () => {
  it('persists without touching a child when no conversation is bound yet', () => {
    expect(decideSpawnSettingsApply({ agentStatus: 'ready', hasSession: false })).toBe('persist-only');
  });

  it('defers the respawn while a turn is in flight', () => {
    // Killing a turn mid-tool-call can leave a half-written file.
    expect(decideSpawnSettingsApply({ agentStatus: 'running', hasSession: true })).toBe('defer');
  });

  it('honours an explicit opt-out of deferring', () => {
    expect(decideSpawnSettingsApply({ agentStatus: 'running', hasSession: true, deferWhileRunning: false })).toBe('persist-only');
  });

  it('does not respawn a bridge that is already gone', () => {
    // The next prompt lazily starts a child that reads the saved settings.
    expect(decideSpawnSettingsApply({ agentStatus: 'offline', hasSession: true })).toBe('persist-only');
  });

  it('respawns a ready bridge so the new value is actually in force', () => {
    expect(decideSpawnSettingsApply({ agentStatus: 'ready', hasSession: true })).toBe('restart');
  });

  it('respawns a still-starting bridge', () => {
    expect(decideSpawnSettingsApply({ agentStatus: 'starting', hasSession: true })).toBe('restart');
  });
});
