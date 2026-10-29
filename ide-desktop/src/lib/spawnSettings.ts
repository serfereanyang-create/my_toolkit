/*
 * What to do after a spawn-time setting (model, approval, plugin scope, …) was
 * saved while a conversation bridge may already be running.
 *
 * These settings are argv on the CLI child, so the child on screen keeps
 * running with the old values until it is replaced. Main tears every child down
 * on such a write (`settingsNeedAgentRestart` → `agentManager.invalidate`), but
 * the conversation that is open now needs its own answer:
 *
 *   - no conversation bound yet → nothing to replace;
 *   - the bridge is mid-turn   → defer the respawn to `turn_done` (killing a
 *                                turn can leave a half-written file), unless
 *                                the caller chose not to;
 *   - the bridge is offline    → the next prompt starts a child that reads the
 *                                new settings already;
 *   - otherwise (ready/starting) → respawn now so the header, composer badge
 *                                and the child agree.
 *
 * Pure and exported so each of those branches is a test rather than a comment.
 */
export type SpawnSettingsDecision = 'persist-only' | 'defer' | 'restart';

export function decideSpawnSettingsApply(input: {
  agentStatus: string;
  hasSession: boolean;
  /** Caller may explicitly opt out of deferring (it keeps the turn alive). */
  deferWhileRunning?: boolean;
}): SpawnSettingsDecision {
  if (!input.hasSession) return 'persist-only';
  if (input.agentStatus === 'running') {
    return input.deferWhileRunning === false ? 'persist-only' : 'defer';
  }
  if (input.agentStatus === 'offline') return 'persist-only';
  return 'restart';
}
