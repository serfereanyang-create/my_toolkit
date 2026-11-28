import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { runPromptMode } from '../src/cli/repl.js';
import type { AppConfig } from '../src/config/types.js';
import { createAgentRuntime } from '../src/runtime/createRuntime.js';

/*
 * A slash command that fails is a message, not the end of the session.
 *
 * `/read definitely-missing.txt` threw ENOENT out of handleSlashCommand. In
 * prompt mode that unwound runPromptMode to the CLI's top level (exit code 1,
 * later commands in the same input never ran); in the interactive REPL the
 * throw escaped the while loop. Both dispatch sites now catch and report.
 */

function configFor(workspace: string): AppConfig {
  return {
    provider: 'mock',
    model: 'mock-code-agent-v1',
    approval: 'auto',
    workspaceRoot: workspace,
    sessionDir: join(workspace, 'sessions'),
    noBanner: true,
    quiet: true,
  } as AppConfig;
}

test('a missing /read target resolves as a failed turn, never a thrown exit', async () => {
  const workspace = await mkdtemp(join(tmpdir(), 'cli-slash-errors-'));
  const created = await createAgentRuntime(configFor(workspace));
  try {
    const missing = await runPromptMode(created.runtime, '/read definitely-missing.txt');
    assert.equal(missing.ok, false);
    assert.match(missing.reason ?? '', /ENOENT|no such file/i, 'the reason names the real cause');
    // The runtime is still usable after the failed command.
    assert.equal(created.runtime.session.messages.length, 0, 'a failed command adds no history');
  } finally {
    await created.close();
    await rm(workspace, { recursive: true, force: true });
  }
});
