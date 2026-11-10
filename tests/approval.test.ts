import assert from 'node:assert/strict';
import { mkdtemp, readFile, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { createDefaultToolRegistry } from '../src/tools/index.js';
import { ToolRegistry } from '../src/tools/registry.js';
import type { ToolContext, ToolDefinition } from '../src/tools/types.js';
import {
  isAutoAllowedCommand,
  isAutoAllowedWrite,
  isBlockedCommand,
  resolveReadablePath,
  resolveWorkspacePath,
} from '../src/safety/policy.js';

test('auto mode allows writing ordinary files inside the workspace', () => {
  const workspace = 'C:/work/app';
  assert.equal(isAutoAllowedWrite(workspace, 'note.md'), true);
  assert.equal(isAutoAllowedWrite(workspace, 'docs/guide.md'), true);
  assert.equal(isAutoAllowedWrite(workspace, 'src/index.ts'), true);
});

test('auto mode still refuses writes to protected workspace internals', () => {
  const workspace = 'C:/work/app';
  assert.equal(isAutoAllowedWrite(workspace, '.git/config'), false);
  assert.equal(isAutoAllowedWrite(workspace, 'node_modules/pkg/index.js'), false);
});

test('auto mode refuses writes that escape the workspace', () => {
  const workspace = 'C:/work/app';
  // A denial, not a throw. This used to let resolveWorkspacePath's throw escape,
  // and decideApproval does not catch it while registry.execute calls
  // decideApproval OUTSIDE its try block — so an out-of-workspace write raised
  // an unhandled error instead of a denial the model could read and recover from.
  assert.equal(isAutoAllowedWrite(workspace, '../outside.txt'), false);
});

/*
 * On Windows path.relative returns an absolute path when the two paths are on
 * different drives — relative('C:/work', 'D:/x') is 'D:\\x', which does not
 * start with '..'. The confinement check therefore admitted any other drive,
 * so D:/anything.txt was treated as inside the workspace.
 */
test('another drive is outside the workspace', () => {
  const workspace = 'C:/work/app';
  assert.throws(() => resolveWorkspacePath(workspace, 'D:/projects/x/file.md'), /Path escapes workspace/);
  assert.throws(() => resolveWorkspacePath(workspace, 'E:/x.txt'), /Path escapes workspace/);
  assert.equal(isAutoAllowedWrite(workspace, 'D:/projects/x/file.md'), false);
});

test('unrestricted scope reaches any drive, workspace scope does not', () => {
  const workspace = 'C:/work/app';
  assert.equal(resolveWorkspacePath(workspace, 'D:/projects/x/file.md', 'unrestricted'), resolve('D:/projects/x/file.md'));
  assert.throws(() => resolveWorkspacePath(workspace, 'D:/projects/x/file.md', 'workspace'));
});

test('omitting the scope keeps the old workspace-only behaviour', () => {
  // The default parameter is what let 89 call sites and every existing test stay
  // unchanged, so it is worth pinning.
  const workspace = 'C:/work/app';
  assert.equal(resolveWorkspacePath(workspace, 'note.md'), resolve(workspace, 'note.md'));
  assert.throws(() => resolveWorkspacePath(workspace, '../out.md'), /Path escapes workspace/);
  assert.throws(() => resolveReadablePath(workspace, 'C:/Windows/System32/drivers/etc/hosts'), /not allowed for read/i);
});

test('auto mode auto-approves a real workspace write end to end', async () => {
  const workspace = await mkdtemp(join(tmpdir(), 'aicode-auto-'));
  const registry = createDefaultToolRegistry();
  const result = await registry.execute(
    'write_file',
    { path: 'note.md', content: 'hello world\n' },
    { workspaceRoot: workspace, approval: 'auto' },
  );
  assert.equal(result.ok, true);
  assert.equal(await readFile(join(workspace, 'note.md'), 'utf8'), 'hello world\n');
  await rm(workspace, { recursive: true, force: true });
});

test('command policy allows read-only Windows disk inspection', () => {
  const command = 'powershell -NoProfile -Command "Get-PSDrive -Name C | Select-Object Name, @{Name=\'UsedGB\';Expression={[math]::Round($_.Used/1GB,2)}}, @{Name=\'FreeGB\';Expression={[math]::Round($_.Free/1GB,2)}}"';

  assert.equal(isBlockedCommand(command), false);
  assert.equal(isAutoAllowedCommand(command), true);
});

test('ask approval blocks write tools without a confirmation handler', async () => {
  const workspace = await mkdtemp(join(tmpdir(), 'aicode-approval-'));
  const registry = createDefaultToolRegistry();
  const result = await registry.execute('write_file', { path: '.smoke/ask.md', content: 'x' }, { workspaceRoot: workspace, approval: 'ask' });

  assert.equal(result.ok, false);
  assert.match(result.output, /no confirmation handler/);

  await rm(workspace, { recursive: true, force: true });
});

test('ask approval runs write tools after confirmation', async () => {
  const workspace = await mkdtemp(join(tmpdir(), 'aicode-approval-'));
  const registry = createDefaultToolRegistry();
  const prompts: string[] = [];
  const result = await registry.execute(
    'write_file',
    { path: '.smoke/ask.md', content: 'approved' },
    {
      workspaceRoot: workspace,
      approval: 'ask',
      confirm: async (message) => {
        prompts.push(message);
        return true;
      },
    },
  );

  assert.equal(result.ok, true);
  assert.match(prompts[0] ?? '', /Approve write tool write_file/);
  assert.equal(await readFile(join(workspace, '.smoke', 'ask.md'), 'utf8'), 'approved');

  await rm(workspace, { recursive: true, force: true });
});

test('ask approval cancels write tools when rejected', async () => {
  const workspace = await mkdtemp(join(tmpdir(), 'aicode-approval-'));
  const registry = createDefaultToolRegistry();
  const result = await registry.execute('write_file', { path: '.smoke/ask.md', content: 'rejected' }, { workspaceRoot: workspace, approval: 'ask', confirm: async () => false });

  assert.equal(result.ok, false);
  assert.match(result.output, /cancelled by user/);
  assert.equal(result.outcome, 'approval_declined');

  await rm(workspace, { recursive: true, force: true });
});

test('ask approval uses Chinese prompt when locale is zh', async () => {
  const workspace = await mkdtemp(join(tmpdir(), 'aicode-approval-zh-'));
  const registry = createDefaultToolRegistry();
  const prompts: string[] = [];
  const result = await registry.execute(
    'write_file',
    { path: '.smoke/ask-zh.md', content: 'ok' },
    {
      workspaceRoot: workspace,
      approval: 'ask',
      locale: 'zh',
      confirm: async (message) => {
        prompts.push(message);
        return true;
      },
    },
  );

  assert.equal(result.ok, true);
  assert.match(prompts[0] ?? '', /是否批准写入工具 write_file/);
  assert.doesNotMatch(prompts[0] ?? '', /^Approve /);

  await rm(workspace, { recursive: true, force: true });
});

test('ask approval cancels with Chinese outcome when locale is zh', async () => {
  const workspace = await mkdtemp(join(tmpdir(), 'aicode-approval-zh-cancel-'));
  const registry = createDefaultToolRegistry();
  const result = await registry.execute(
    'write_file',
    { path: '.smoke/ask.md', content: 'rejected' },
    { workspaceRoot: workspace, approval: 'ask', locale: 'zh', confirm: async () => false },
  );

  assert.equal(result.ok, false);
  assert.match(result.output, /已由用户取消/);
  await rm(workspace, { recursive: true, force: true });
});

test('write approval exposes a real diff and deny leaves write_file unchanged', async () => {
  const workspace = await mkdtemp(join(tmpdir(), 'aicode-diff-write-'));
  const target = join(workspace, 'note.md');
  await writeFile(target, 'before\n', 'utf8');
  const registry = createDefaultToolRegistry();
  let request: { diff?: { path: string; originalContent: string; modifiedContent: string } } | undefined;
  const result = await registry.execute('write_file', { path: 'note.md', content: 'after\n' }, {
    workspaceRoot: workspace,
    approval: 'ask',
    confirm: async (_message, approval) => { request = approval; return false; },
  });

  assert.equal(result.ok, false);
  assert.equal(request?.diff?.path, 'note.md');
  assert.equal(request?.diff?.originalContent, 'before\n');
  assert.equal(request?.diff?.modifiedContent, 'after\n');
  assert.equal(await readFile(target, 'utf8'), 'before\n');
  await rm(workspace, { recursive: true, force: true });
});

test('patch and line-edit approvals expose transformed content without writing on deny', async () => {
  const workspace = await mkdtemp(join(tmpdir(), 'aicode-diff-tools-'));
  const patchPath = join(workspace, 'patch.txt');
  const linesPath = join(workspace, 'lines.txt');
  await writeFile(patchPath, 'one\ntwo\n', 'utf8');
  await writeFile(linesPath, 'a\nb\nc\n', 'utf8');
  const registry = createDefaultToolRegistry();
  const requests: Array<{ diff?: { path: string; originalContent: string; modifiedContent: string } }> = [];
  const confirm = async (_message: string, approval?: { diff?: { path: string; originalContent: string; modifiedContent: string } }) => {
    if (approval) requests.push(approval);
    return false;
  };

  const patchResult = await registry.execute('apply_patch', { path: 'patch.txt', oldText: 'two', newText: 'TWO' }, { workspaceRoot: workspace, approval: 'ask', confirm });
  const editResult = await registry.execute('edit_lines', { path: 'lines.txt', start: 2, end: 2, mode: 'replace', text: 'B' }, { workspaceRoot: workspace, approval: 'ask', confirm });

  assert.equal(patchResult.ok, false);
  assert.equal(editResult.ok, false);
  assert.deepEqual(requests.map((item) => item.diff?.modifiedContent), ['one\nTWO\n', 'a\nB\nc\n']);
  assert.equal(await readFile(patchPath, 'utf8'), 'one\ntwo\n');
  assert.equal(await readFile(linesPath, 'utf8'), 'a\nb\nc\n');
  await rm(workspace, { recursive: true, force: true });
});

function boundaryTool(name: string, risk: ToolDefinition['risk'] = 'read'): ToolDefinition<Record<string, unknown>> {
  return {
    name,
    description: 'boundary fixture',
    inputHint: '{}',
    risk,
    validate: (input) => (input ?? {}) as Record<string, unknown>,
    async execute() { return { ok: true, output: 'executed' }; },
  };
}

test('policy exceptions become structured failures instead of escaping the registry', async () => {
  const registry = ToolRegistry.fromTools([boundaryTool('boundary_shell', 'shell')]);
  const context = { workspaceRoot: null, approval: 'auto' } as unknown as ToolContext;
  const result = await registry.execute('boundary_shell', { command: 'echo ok' }, context);

  assert.equal(result.ok, false);
  assert.match(result.output, /Tool boundary_shell failed/);
  assert.match(result.output, /paths\[0\]/i);
});

test('approval callback failures restore the prompt state and stay recoverable', async () => {
  const registry = ToolRegistry.fromTools([boundaryTool('boundary_write', 'write')]);
  let before = 0;
  let after = 0;
  const result = await registry.execute('boundary_write', { path: 'note.md' }, {
    workspaceRoot: 'C:/workspace',
    approval: 'ask',
    beforeConfirm: () => { before += 1; },
    afterConfirm: () => { after += 1; },
    autoReview: async () => { throw new Error('review service unavailable'); },
    confirm: async () => true,
  });

  assert.equal(result.ok, false);
  assert.match(result.output, /Tool boundary_write failed/);
  assert.match(result.output, /review service unavailable/);
  assert.equal(before, 1);
  assert.equal(after, 1);
});

test('hook failures remain structured even when onError also fails', async () => {
  const registry = ToolRegistry.fromTools([boundaryTool('boundary_hooks')]);
  const result = await registry.execute('boundary_hooks', {}, {
    workspaceRoot: 'C:/workspace',
    approval: 'auto',
    hooks: {
      beforeTool: async () => { throw new Error('before hook failed'); },
      afterTool: async () => {},
      onError: async () => { throw new Error('error hook failed'); },
    },
  });

  assert.equal(result.ok, false);
  assert.match(result.output, /before hook failed/);
  assert.doesNotMatch(result.output, /error hook failed/);
});

test('an already-cancelled request returns a structured cancellation result', async () => {
  const registry = ToolRegistry.fromTools([boundaryTool('boundary_cancel')]);
  const controller = new AbortController();
  controller.abort(new Error('stop now'));
  const result = await registry.execute('boundary_cancel', {}, {
    workspaceRoot: 'C:/workspace',
    approval: 'auto',
    signal: controller.signal,
  });

  assert.equal(result.ok, false);
  assert.match(result.output, /Tool boundary_cancel cancelled by user/);
  assert.deepEqual(result.data, { cancelled: true });
});

test('malformed tool return values become structured failures', async () => {
  const malformed: ToolDefinition<Record<string, unknown>> = {
    ...boundaryTool('boundary_malformed_return'),
    async execute() { return undefined as never; },
  };
  const registry = ToolRegistry.fromTools([malformed]);
  const result = await registry.execute('boundary_malformed_return', {}, { workspaceRoot: 'C:/workspace', approval: 'auto' });

  assert.equal(result.ok, false);
  assert.match(result.output, /invalid result/);
  assert.deepEqual(result.data, { invalidResult: true });
});

test('validation failures carry a structured invalid-input marker', async () => {
  const registry = ToolRegistry.fromTools([{
    ...boundaryTool('boundary_invalid_input'),
    validate() { throw new Error('path is required'); },
  }]);
  const result = await registry.execute('boundary_invalid_input', { wrong: true }, { workspaceRoot: 'C:/workspace', approval: 'auto' });

  assert.equal(result.ok, false);
  assert.match(result.output, /path is required/);
  assert.deepEqual(result.data, { invalidInput: true });
});

test('conversion validation exposes its default output for write approval', () => {
  const tool = createDefaultToolRegistry().get('convert_to_pdf');
  assert.ok(tool);
  const parsed = tool.validate({ source: 'docs/report.docx' }) as { output?: string };
  assert.equal(parsed.output, 'docs/report.pdf');
});
