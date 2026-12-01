import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { CommandJobManager } from '../src/safety/commandJobs.js';
import { pollCommandTool } from '../src/tools/pollCommand.js';
import { runCommandTool } from '../src/tools/shell.js';
import { ToolRegistry } from '../src/tools/registry.js';

async function waitForDone(manager: CommandJobManager, jobId: string, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const snapshot = manager.poll(jobId);
    if (snapshot && snapshot.status !== 'running') return snapshot;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(`job ${jobId} did not finish in time`);
}

function context(workspaceRoot: string, commandJobs: CommandJobManager, signal?: AbortSignal) {
  return { workspaceRoot, approval: 'ask' as const, confirm: async () => true, commandJobs, signal };
}

test('command job manager starts and polls a completed job without exposing a pid', async () => {
  const workspace = await mkdtemp(join(tmpdir(), 'aicode-command-job-'));
  const manager = new CommandJobManager();
  try {
    const started = manager.start({
      command: 'node -e "console.log(\'job done\')"',
      cwd: workspace,
      timeoutMs: 5000,
    });
    assert.match(started.jobId, /^job_/);
    assert.equal(started.status, 'running');

    const result = await waitForDone(manager, started.jobId);
    assert.equal(result.status, 'completed');
    assert.equal(result.code, 0);
    assert.match(result.stdout, /job done/);
    assert.equal('pid' in result, false);
  } finally {
    await manager.close();
    await rm(workspace, { recursive: true, force: true });
  }
});

test('command job manager bounds retained snapshots in a long-lived runtime', async () => {
  const workspace = await mkdtemp(join(tmpdir(), 'aicode-command-job-retention-'));
  const manager = new CommandJobManager({ maxRetainedJobs: 2 });
  try {
    const first = manager.start({ command: "node -e \"console.log('one')\"", cwd: workspace, timeoutMs: 5000 });
    await waitForDone(manager, first.jobId);
    const second = manager.start({ command: "node -e \"console.log('two')\"", cwd: workspace, timeoutMs: 5000 });
    await waitForDone(manager, second.jobId);
    const third = manager.start({ command: "node -e \"console.log('three')\"", cwd: workspace, timeoutMs: 5000 });
    await waitForDone(manager, third.jobId);
    assert.equal(manager.poll(first.jobId), undefined, 'old completed snapshots should be evicted');
    assert.equal(manager.poll(second.jobId)?.status, 'completed');
    assert.equal(manager.poll(third.jobId)?.status, 'completed');
  } finally {
    await manager.close();
    await rm(workspace, { recursive: true, force: true });
  }
});

test('command job manager enforces a total output cap and reports truncation', async () => {
  const workspace = await mkdtemp(join(tmpdir(), 'aicode-command-job-output-'));
  const manager = new CommandJobManager();
  try {
    const started = manager.start({
      command: 'node -e "process.stdout.write(\'x\'.repeat(20000))"',
      cwd: workspace,
      timeoutMs: 5000,
      maxOutputBytes: 128,
    });
    const result = await waitForDone(manager, started.jobId);
    assert.equal(result.status, 'completed');
    assert.equal(result.truncated, true);
    assert.ok(Buffer.byteLength(result.stdout) + Buffer.byteLength(result.stderr) <= 128);
  } finally {
    await manager.close();
    await rm(workspace, { recursive: true, force: true });
  }
});

test('command job output truncation preserves UTF-8 boundaries', async () => {
  const workspace = await mkdtemp(join(tmpdir(), 'aicode-command-job-utf8-'));
  const manager = new CommandJobManager();
  try {
    const started = manager.start({
      command: "node -e \"process.stdout.write('界'.repeat(200))\"",
      cwd: workspace,
      timeoutMs: 5000,
      maxOutputBytes: 7,
    });
    const result = await waitForDone(manager, started.jobId);
    assert.equal(result.status, 'completed');
    assert.equal(result.stdout.includes('\uFFFD'), false);
    assert.ok(Buffer.byteLength(result.stdout, 'utf8') <= 7);
  } finally {
    await manager.close();
    await rm(workspace, { recursive: true, force: true });
  }
});

test('command job manager marks timed out jobs and close removes active jobs', async () => {
  const workspace = await mkdtemp(join(tmpdir(), 'aicode-command-job-lifecycle-'));
  const manager = new CommandJobManager();
  try {
    const started = manager.start({
      command: 'node -e "setTimeout(()=>{}, 60000)"',
      cwd: workspace,
      timeoutMs: 100,
    });
    const result = await waitForDone(manager, started.jobId);
    assert.equal(result.status, 'timed_out');
    assert.equal(result.timedOut, true);

    const active = manager.start({
      command: 'node -e "setTimeout(()=>{}, 60000)"',
      cwd: workspace,
      timeoutMs: 60000,
    });
    await manager.close();
    assert.equal(manager.poll(active.jobId), undefined);
    assert.throws(() => manager.start({ command: 'node --version', cwd: workspace }), /closed/);
  } finally {
    await manager.close();
    await rm(workspace, { recursive: true, force: true });
  }
});

test('run_command background starts a job and poll_command reads it through ToolContext', async () => {
  const workspace = await mkdtemp(join(tmpdir(), 'aicode-command-job-tools-'));
  const manager = new CommandJobManager();
  try {
    const registry = ToolRegistry.fromTools([runCommandTool, pollCommandTool]);
    const started = await registry.execute(
      'run_command',
      { command: 'node -e "console.log(\'tool job\')"', background: true, timeoutMs: 5000 },
      context(workspace, manager),
    );
    assert.equal(started.ok, true);
    const jobId = (started.data as { jobId: string }).jobId;
    const result = await waitForDone(manager, jobId);
    assert.equal(result.status, 'completed');

    const polled = await registry.execute('poll_command', { jobId }, context(workspace, manager));
    assert.equal(polled.ok, true);
    assert.match(polled.output, /completed/);
    assert.match(polled.output, /tool job/);
  } finally {
    await manager.close();
    await rm(workspace, { recursive: true, force: true });
  }
});

test('poll_command maxBytes truncates by UTF-8 bytes and reports the poll truncation', async () => {
  const workspace = await mkdtemp(join(tmpdir(), 'aicode-command-job-poll-utf8-'));
  const manager = new CommandJobManager();
  try {
    const started = manager.start({
      command: "node -e \"process.stdout.write('界'.repeat(200))\"",
      cwd: workspace,
      timeoutMs: 5000,
    });
    await waitForDone(manager, started.jobId);
    const polled = await pollCommandTool.execute(
      { jobId: started.jobId, maxBytes: 5 },
      context(workspace, manager),
    );
    assert.equal(polled.ok, true);
    assert.equal(polled.output.includes('\uFFFD'), false);
    assert.match(polled.output, /output truncated/);
  } finally {
    await manager.close();
    await rm(workspace, { recursive: true, force: true });
  }
});

test('poll_command wait can be cancelled before its delay completes', async () => {
  const workspace = await mkdtemp(join(tmpdir(), 'aicode-command-job-poll-cancel-'));
  const manager = new CommandJobManager();
  const controller = new AbortController();
  try {
    const started = manager.start({ command: 'echo ready', cwd: workspace, timeoutMs: 5000 });
    await waitForDone(manager, started.jobId);
    const registry = ToolRegistry.fromTools([pollCommandTool]);
    const pending = registry.execute(
      'poll_command',
      { jobId: started.jobId, waitMs: 5000 },
      context(workspace, manager, controller.signal),
    );
    setTimeout(() => controller.abort(), 30);
    const result = await pending;
    assert.equal(result.ok, false);
    assert.equal(result.outcome, 'cancelled');
  } finally {
    controller.abort();
    await manager.close();
    await rm(workspace, { recursive: true, force: true });
  }
});

test('run_command foreground remains available without a command job service', async () => {
  const workspace = await mkdtemp(join(tmpdir(), 'aicode-command-job-foreground-'));
  try {
    const registry = ToolRegistry.fromTools([runCommandTool, pollCommandTool]);
    const result = await registry.execute(
      'run_command',
      { command: 'node --version', timeoutMs: 5000 },
      { workspaceRoot: workspace, approval: 'auto' },
    );
    assert.equal(result.ok, true);
    assert.match(result.output, /^v\d+/);
  } finally {
    await rm(workspace, { recursive: true, force: true });
  }
});
