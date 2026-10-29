'use strict';
/**
 * How a settings write invalidates the live CLI children.
 *
 * Several settings are baked into the child's argv (provider, model, approval
 * mode, plugin scope, computer flags, …), so `settings.set` tears the children
 * down and the next prompt starts a fresh one (`settingsNeedAgentRestart`).
 *
 * It used to do that unconditionally. Picking a different model while a turn
 * was running therefore killed the turn in the middle of a tool call: the
 * transcript showed the turn closed, the bridge went offline with `expected`,
 * and nothing told the user why. The renderer's own deferral ("切换模型将在当前
 * 任务完成后生效") could not help — the persist call itself was what tore the
 * child down.
 *
 * This module is the decision table, kept pure so it can be tested without
 * Electron: a child with a turn in flight is marked and torn down when that
 * turn ends; every other child is disposed at once (as before).
 */

/**
 * Split the live children by whether they are mid-turn.
 *
 * @template {{ turnActive: boolean }} T
 * @param {T[]} children
 * @returns {{ disposeNow: T[], defer: T[] }}
 */
function classifyInvalidation(children) {
  const disposeNow = [];
  const defer = [];
  for (const child of Array.isArray(children) ? children : []) {
    if (!child) continue;
    (child.turnActive ? defer : disposeNow).push(child);
  }
  return { disposeNow, defer };
}

/**
 * Whether a turn is over for a marked child and it may now be retired.
 *
 * `agent_offline` also retires it: the child is already gone, so the
 * `turn_done` it was waiting for will never arrive.
 */
function shouldRetireAfter(event) {
  if (!event || typeof event !== 'object') return false;
  return event.type === 'turn_done' || event.type === 'agent_offline';
}

module.exports = { classifyInvalidation, shouldRetireAfter };
