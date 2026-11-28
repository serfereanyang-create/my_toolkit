/**
 * Process-wide ceiling on live sub-agents.
 *
 * Three limits used to bound delegation, and none of them bounded the process:
 * `subAgentDepth` (3) bounds how deep a chain is, `MAX_SUBAGENT_CONCURRENCY`
 * (16) bounds one batch, and the tool ceiling bounds each child's surface. A
 * batch of 8 agents that each spawn a batch of 8 is 64 sessions — each with its
 * own model loop — from a parent the user thought started one task.
 *
 * This is a refusal, not a queue, and the difference is deliberate. A queue
 * would deadlock at nesting: a running parent holds a slot for its whole
 * duration and cannot release it while it waits for children, so N parents
 * waiting on children with every slot held is a permanent stall. Refusing the
 * Nth acquisition instead keeps the cap deadlock-free and costs one tool call
 * the parent can retry later or do itself.
 *
 * Counting is per `runSubAgent` invocation, so it covers batches, nested spawns
 * and the direct callers (code review, task-board hand-off) alike. MAX is set
 * above the batch cap so a full 16-wide batch plus one level of nesting still
 * runs; anything past that is the tree the depth limit would have produced in
 * thousands.
 */

export const MAX_LIVE_SUBAGENTS = 32;

let live = 0;

export type SubagentSlot =
  | { ok: true; release: () => void }
  | { ok: false; live: number; limit: number };

/** Take a slot, or learn that the process is at the ceiling. Never blocks. */
export function reserveSubagentSlot(): SubagentSlot {
  if (live >= MAX_LIVE_SUBAGENTS) return { ok: false, live, limit: MAX_LIVE_SUBAGENTS };
  live += 1;
  let released = false;
  return {
    ok: true,
    release: () => {
      if (released) return;
      released = true;
      live -= 1;
    },
  };
}

/** For the refusal message and for tests. */
export function liveSubagentCount(): number {
  return live;
}
