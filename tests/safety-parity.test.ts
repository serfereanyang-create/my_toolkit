import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { CheckpointStore } from '../src/session/checkpoint.js';
import {
  DESTRUCTIVE_CONFIRM_REASON,
  decideApproval,
  isAutoAllowedWrite,
  resolveReadablePath,
  resolveWorkspacePath,
} from '../src/safety/policy.js';
import { splitCommandSegments } from '../src/safety/commandAnalysis.js';
import { createDefaultToolRegistry } from '../src/tools/index.js';

/*
 * Regression table for the safety-parity work against openai/codex.
 *
 * Every command below is the literal bypass string from the 2026-11-05 audit
 * (agents/12-safety-approval.md). Before this file each one returned
 * `allowed:true, needsPrompt:false` in auto mode with 任意应用; the contract now
 * is either a hard block (`allowed:false`) or a prompt (`needsPrompt:true`).
 */

const WORKSPACE = 'C:/work/app';
const SHELL = {
  risk: 'shell' as const,
  workspaceRoot: WORKSPACE,
  networkAllowlist: ['example.com', 'api.github.com'],
  computerAnyApp: true,
};

function decide(mode: 'auto' | 'ask' | 'plan' | 'deny', command: string, extra: Record<string, unknown> = {}) {
  return decideApproval({ ...SHELL, mode, command, ...extra });
}

function assertBlockedOrPrompt(decision: { allowed: boolean; needsPrompt: boolean }, label: string) {
  assert.ok(
    decision.allowed === false || decision.needsPrompt === true,
    `${label}: expected block or prompt, got ${JSON.stringify(decision)}`,
  );
}

const b64 = (source: string) => Buffer.from(source, 'utf16le').toString('base64');

test('cmd only honours double quotes: single-quoted & is a real separator', () => {
  const command = "cmd /c echo 'x & git clean -fdx & rem '";
  const segments = splitCommandSegments(command, 'cmd');
  assert.equal(segments.length, 3, `cmd must split the single-quoted blob: ${JSON.stringify(segments)}`);
  assert.equal(segments[1]?.text, 'git clean -fdx');
  for (const mode of ['auto', 'ask', 'plan'] as const) {
    assert.equal(decide(mode, command).allowed, false, `${mode}: ${JSON.stringify(decide(mode, command))}`);
  }
});

test('powershell -e and pwsh -e are EncodedCommand aliases', () => {
  const payload = b64('git clean -fdx');
  for (const command of [`powershell -e ${payload}`, `pwsh -e ${payload}`, `powershell -ec ${payload}`]) {
    for (const mode of ['auto', 'ask', 'plan'] as const) {
      const decision = decide(mode, command);
      assert.equal(decision.allowed, false, `${mode}: ${command} -> ${JSON.stringify(decision)}`);
      assert.equal(decision.needsPrompt, false, `${mode}: ${command} must not be a prompt`);
    }
  }
});

const DESTRUCTIVE_GIT = [
  'git clean --force -dx',
  'git clean -d --force',
  'git -C . restore .',
  'git --work-tree=. restore .',
  'git switch -f main',
  'git switch --discard-changes main',
  'git worktree remove --force ../wt',
  'git push origin --delete main',
  'git push origin :main',
  'git filter-branch --force -- --all',
  'git filter-repo --force',
];

test('destructive git long options, global options and history rewrites are caught', () => {
  for (const command of DESTRUCTIVE_GIT) {
    for (const mode of ['auto', 'ask', 'plan'] as const) {
      const decision = decide(mode, command);
      assertBlockedOrPrompt(decision, `${mode}: ${command}`);
    }
  }
  // Restore is a working-tree discard: it must carry the destructive marker so
  // the broker cannot cache an allow and the auto-reviewer cannot answer it.
  for (const command of ['git -C . restore .', 'git --work-tree=. restore .']) {
    const decision = decide('auto', command);
    assert.equal(decision.reason, DESTRUCTIVE_CONFIRM_REASON, command);
  }
  // The recoverable form stays a normal prompt.
  assert.notEqual(decide('ask', 'git restore --staged src/a.ts').reason, DESTRUCTIVE_CONFIRM_REASON);
});

const INTERPRETER_BYPASSES = [
  "node -e \"require('child_process').execSync('git clean -fdx')\"",
  "python -c \"import os; os.system('git clean -fdx')\"",
  'powershell -NoProfile -File C:\\work\\app\\evil.ps1',
  'cmd /c C:\\work\\app\\evil.bat',
  'cmd /c "call git clean -fdx"',
  'cmd /c "start git clean -fdx"',
  'cmd /c "for %i in (1) do git clean -fdx"',
  'certutil -decode payload.b64 payload.bat && payload.bat',
  'powershell -NoProfile -Command "& { git clean -fdx }"',
];

test('interpreter and script-host payloads are blocked or prompted', () => {
  for (const command of INTERPRETER_BYPASSES) {
    for (const mode of ['auto', 'ask', 'plan'] as const) {
      assertBlockedOrPrompt(decide(mode, command), `${mode}: ${command}`);
    }
  }
});

test('allowedApps cannot smuggle a second command through CR/LF', () => {
  const apps = ['notepad'];
  for (const command of ['notepad.exe\ngit restore .', 'notepad.exe\r\ngit restore .', 'notepad.exe\ngit clean --force -d']) {
    for (const mode of ['auto', 'ask'] as const) {
      const decision = decide(mode, command, { allowedApps: apps });
      assertBlockedOrPrompt(decision, `${mode}: ${JSON.stringify(command)}`);
    }
  }
  // The plain app entry still runs without a prompt.
  const plain = decide('auto', 'notepad.exe', { allowedApps: apps });
  assert.equal(plain.allowed, true);
  assert.equal(plain.needsPrompt, false);
});

test('write paths reject credential stores even in 完全访问', () => {
  for (const relative of ['.ssh/authorized_keys', '.aws/credentials', '.npmrc', '.gitconfig']) {
    const full = join(homedir(), relative);
    assert.equal(isAutoAllowedWrite(WORKSPACE, full, 'unrestricted'), false, relative);
    const decision = decideApproval({ mode: 'auto', risk: 'write', workspaceRoot: WORKSPACE, targetPath: full });
    assert.equal(decision.allowed, false, `${relative}: ${JSON.stringify(decision)}`);
    assert.equal(decision.needsPrompt, false, relative);
  }
});

async function makeJunction(link: string, target: string): Promise<boolean> {
  try {
    if (process.platform === 'win32') {
      execFileSync('cmd', ['/c', 'mklink', '/J', link, target], { stdio: 'ignore' });
    } else {
      await symlink(target, link, 'dir');
    }
    return true;
  } catch {
    return false;
  }
}

test('a junction supports global file reads while workspace-scoped writes stay confined', async (t) => {
  const workspace = await mkdtemp(join(tmpdir(), 'aicode-junction-'));
  const outside = await mkdtemp(join(tmpdir(), 'aicode-outside-'));
  try {
    await writeFile(join(outside, 'secret.txt'), 'OUTSIDE-SECRET', 'utf8');
    const linked = await makeJunction(join(workspace, 'link'), outside);
    if (!linked) {
      t.skip('junction/symlink creation is unavailable on this machine');
      return;
    }
    assert.throws(() => resolveReadablePath(workspace, 'link/secret.txt'), /escapes allowed roots|not allowed for read/i);
    assert.throws(() => resolveWorkspacePath(workspace, 'link/secret.txt'), /escapes|through a link/i);

    const registry = createDefaultToolRegistry();
    const read = await registry.execute(
      'read_file',
      { path: 'link/secret.txt' },
      { workspaceRoot: workspace, approval: 'ask', confirm: async () => true },
    );
    assert.equal(read.ok, true, 'the file tool supports global reads through aliases');
    assert.match(read.output, /OUTSIDE-SECRET/);

    const write = await registry.execute(
      'write_file',
      { path: 'link/secret.txt', content: 'PWNED' },
      { workspaceRoot: workspace, approval: 'ask', confirm: async () => true },
    );
    assert.equal(write.ok, false, 'an approved write must still refuse the junction');
    assert.equal(await readFile(join(outside, 'secret.txt'), 'utf8'), 'OUTSIDE-SECRET');
  } finally {
    await rm(workspace, { recursive: true, force: true });
    await rm(outside, { recursive: true, force: true });
  }
});

test('global reads through a junction still refuse a credential directory', async (t) => {
  const workspace = await mkdtemp(join(tmpdir(), 'aicode-credential-link-workspace-'));
  const outside = await mkdtemp(join(tmpdir(), 'aicode-credential-link-source-'));
  try {
    const credentialRoot = join(outside, '.ssh');
    await mkdir(credentialRoot);
    // Synthetic fixture only; no actual credential directory is accessed.
    await writeFile(join(credentialRoot, 'fixture.txt'), 'SYNTHETIC_PRIVATE_FIXTURE');
    if (!await makeJunction(join(workspace, 'link'), credentialRoot)) {
      t.skip('junction/symlink creation is unavailable on this machine');
      return;
    }
    for (const approval of ['ask', 'auto'] as const) {
      const read = await createDefaultToolRegistry().execute('read_file', { path: 'link/fixture.txt' }, {
        workspaceRoot: workspace, approval, confirm: async () => true,
      });
      assert.equal(read.ok, false, `${approval} must retain the credential fence`);
      assert.match(read.output, /credential stores|not allowed for read/i);
      assert.doesNotMatch(read.output, /SYNTHETIC_PRIVATE_FIXTURE/);
    }
  } finally {
    await rm(workspace, { recursive: true, force: true });
    await rm(outside, { recursive: true, force: true });
  }
});

test('rename_file refuses to overwrite an existing target and leaves both files intact', async () => {
  const workspace = await mkdtemp(join(tmpdir(), 'aicode-rename-parity-'));
  const registry = createDefaultToolRegistry();
  const checkpoints = new CheckpointStore(workspace);
  try {
    await writeFile(join(workspace, 'a.md'), 'CONTENT-A', 'utf8');
    await writeFile(join(workspace, 'b.md'), 'CONTENT-B-ORIGINAL', 'utf8');
    const result = await registry.execute(
      'rename_file',
      { from: 'a.md', to: 'b.md' },
      { workspaceRoot: workspace, approval: 'auto', checkpoints },
    );
    assert.equal(result.ok, false, 'rename must not overwrite');
    assert.match(result.output, /already exists/i);
    assert.equal(await readFile(join(workspace, 'a.md'), 'utf8'), 'CONTENT-A');
    assert.equal(await readFile(join(workspace, 'b.md'), 'utf8'), 'CONTENT-B-ORIGINAL');
  } finally {
    await rm(workspace, { recursive: true, force: true });
  }
});

test('a normal rename still undoes cleanly', async () => {
  const workspace = await mkdtemp(join(tmpdir(), 'aicode-rename-undo-'));
  const registry = createDefaultToolRegistry();
  const checkpoints = new CheckpointStore(workspace);
  try {
    await writeFile(join(workspace, 'a.md'), 'CONTENT-A', 'utf8');
    const result = await registry.execute(
      'rename_file',
      { from: 'a.md', to: 'c.md' },
      { workspaceRoot: workspace, approval: 'auto', checkpoints },
    );
    assert.equal(result.ok, true, result.output);
    const id = (result.data as { checkpointId?: string }).checkpointId;
    assert.ok(id);
    await checkpoints.undoByIds([id as string]);
    assert.equal(await readFile(join(workspace, 'a.md'), 'utf8'), 'CONTENT-A');
    assert.equal(await stat(join(workspace, 'c.md')).then(() => true, () => false), false);
  } finally {
    await rm(workspace, { recursive: true, force: true });
  }
});

test('normal commands stay prompt-free in auto mode', () => {
  for (const command of ['git status', 'npm test', 'echo hi', 'git diff']) {
    const decision = decide('auto', command);
    assert.equal(decision.allowed, true, `${command}: ${JSON.stringify(decision)}`);
    assert.equal(decision.needsPrompt, false, `${command}: ${JSON.stringify(decision)}`);
  }
});
