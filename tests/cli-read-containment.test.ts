import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { handleLsCommand, handleReadCommand } from '../src/cli/commands.js';
import type { AppConfig } from '../src/config/types.js';
import type { ApprovalMode } from '../src/providers/types.js';

/*
 * /read and /ls are file access with the model out of the loop, and they were
 * the two places that never consulted the read policy.
 *
 * The old /read guard was `relative(root, abs).startsWith('..')`. On Windows a
 * cross-drive target makes `relative()` return the other drive's absolute path
 * (`D:\secret`), which does not start with ".." — so `/read D:\secret` from a
 * C: workspace read it. /ls had no guard at all: `/ls C:\` listed any drive.
 *
 * Both now go through resolveReadablePath, the same resolver the read_file tool
 * uses: workspace + Desktop/Documents/Downloads/home, minus credential stores,
 * widened only by 完全访问.
 */

function config(workspaceRoot: string, approval: ApprovalMode): AppConfig {
  return {
    provider: 'openai',
    model: 'test-model',
    approval,
    workspaceRoot,
    sessionDir: join(workspaceRoot, '.sessions'),
  } as unknown as AppConfig;
}

/** Exists on every host, outside the workspace and outside every document root. */
const OUTSIDE = process.platform === 'win32' ? 'C:\\Windows' : '/etc';

test('/ls and /read refuse a directory outside the read roots', async () => {
  const ws = await mkdtemp(join(tmpdir(), 'cli-scope-'));
  try {
    await assert.rejects(
      handleLsCommand(`/ls ${OUTSIDE}`, { config: config(ws, 'ask') }),
      /Path not allowed for read/,
      '/ls must not list a directory outside the read roots',
    );
    await assert.rejects(
      handleReadCommand(`/read ${OUTSIDE}`, { config: config(ws, 'ask') }),
      /Path not allowed for read/,
      '/read must not read outside the read roots',
    );
  } finally {
    await rm(ws, { recursive: true, force: true });
  }
});

test('完全访问 widens /ls and /read to the same scope the tools get', async () => {
  const ws = await mkdtemp(join(tmpdir(), 'cli-scope-auto-'));
  try {
    const listing = await handleLsCommand(`/ls ${OUTSIDE}`, { config: config(ws, 'auto') });
    assert.ok(listing.length > 0, 'a listing under 完全访问');
  } finally {
    await rm(ws, { recursive: true, force: true });
  }
});

test('a cross-drive path cannot slip past the containment check', async (t) => {
  if (process.platform !== 'win32') return t.skip('drive letters are a Windows concern');
  const other = ['D:', 'E:'].find((drive) => existsSync(`${drive}\\`));
  if (!other) return t.skip('this machine has a single drive');
  const ws = await mkdtemp(join(tmpdir(), 'cli-scope-drive-'));
  try {
    // The exact shape the old guard let through: relative() returns "D:\\".
    await assert.rejects(
      handleReadCommand(`/read ${other}\\Windows`, { config: config(ws, 'ask') }),
      /Path not allowed for read/,
    );
    await assert.rejects(
      handleLsCommand(`/ls ${other}\\Windows`, { config: config(ws, 'ask') }),
      /Path not allowed for read/,
    );
  } finally {
    await rm(ws, { recursive: true, force: true });
  }
});

test('/read inside the workspace still works, and hides credential stores', async () => {
  const ws = await mkdtemp(join(tmpdir(), 'cli-scope-read-'));
  try {
    await writeFile(join(ws, 'note.md'), 'line one\nline two\n');
    const out = await handleReadCommand('/read note.md', { config: config(ws, 'ask') });
    assert.match(out, /--- note\.md ---/);
    assert.match(out, /line two/);

    // Under home (a read root) but a credential store: still refused.
    const key = join(homedir(), '.ssh', 'id_rsa');
    await assert.rejects(
      handleReadCommand(`/read ${key}`, { config: config(ws, 'ask') }),
      /off limits|not allowed for read/,
    );
  } finally {
    await rm(ws, { recursive: true, force: true });
  }
});

test('/ls keeps its dotfile filter and its usage-free default', async () => {
  const ws = await mkdtemp(join(tmpdir(), 'cli-scope-ls-'));
  try {
    await writeFile(join(ws, 'visible.txt'), 'x');
    await writeFile(join(ws, '.hidden'), 'x');
    const listing = await handleLsCommand('/ls', { config: config(ws, 'ask') });
    assert.match(listing, /visible\.txt/);
    assert.doesNotMatch(listing, /\.hidden/);
  } finally {
    await rm(ws, { recursive: true, force: true });
  }
});
