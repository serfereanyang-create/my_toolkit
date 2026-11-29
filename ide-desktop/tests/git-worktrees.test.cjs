'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { test } = require('node:test');
const { getWorktrees, parseWorktreePorcelain } = require('../electron/git.cjs');

function runGit(cwd, args) {
  return execFileSync('git', ['-c', 'core.quotepath=false', ...args], { cwd, encoding: 'utf8', windowsHide: true }).trim();
}

test('worktree porcelain parser keeps optional states and branch names', () => {
  const records = parseWorktreePorcelain([
    'worktree C:\\repo',
    'HEAD 0123456789012345678901234567890123456789',
    'branch refs/heads/main',
    '',
    'worktree C:\\feature tree',
    'HEAD abcdefabcdefabcdefabcdefabcdefabcdefabcd',
    'detached',
    'locked another process',
    '',
    'worktree C:\\stale',
    'HEAD fedcbafedcbafedcbafedcbafedcbafedcbafed',
    'prunable gitdir file points to missing location',
  ].join('\n'));

  assert.deepEqual(records, [
    {
      path: 'C:\\repo',
      head: '0123456789012345678901234567890123456789',
      branch: 'main',
      detached: false,
      locked: false,
      prunable: false,
    },
    {
      path: 'C:\\feature tree',
      head: 'abcdefabcdefabcdefabcdefabcdefabcdefabcd',
      branch: null,
      detached: true,
      locked: true,
      prunable: false,
    },
    {
      path: 'C:\\stale',
      head: 'fedcbafedcbafedcbafedcbafedcbafedcbafed',
      branch: null,
      detached: false,
      locked: false,
      prunable: true,
    },
  ]);
});
test('getWorktrees reads the current repository and marks the active tree', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'yoy-worktrees-'));
  const linked = path.join(path.dirname(root), `${path.basename(root)}-linked`);
  try {
    runGit(root, ['init', '-b', 'main']);
    runGit(root, ['config', 'user.email', 'yoy@example.invalid']);
    runGit(root, ['config', 'user.name', 'YOY Test']);
    fs.writeFileSync(path.join(root, 'README.md'), 'worktree test\n');
    runGit(root, ['add', 'README.md']);
    runGit(root, ['commit', '-m', 'initial']);
    runGit(root, ['worktree', 'add', '-b', 'feature', linked, 'HEAD']);

    const result = await getWorktrees(root);
    assert.equal(result.ok, true, result.error);
    assert.equal(result.worktrees.length, 2);
    assert.equal(result.worktrees.filter((item) => item.current).length, 1);
    assert.deepEqual(result.worktrees.map((item) => item.branch).sort(), ['feature', 'main']);
  } finally {
    try { runGit(root, ['worktree', 'remove', '--force', linked]); } catch { /* cleanup below */ }
    fs.rmSync(linked, { recursive: true, force: true });
    fs.rmSync(root, { recursive: true, force: true });
  }
});
