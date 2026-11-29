'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const { mergePr, normalisePullRequestTarget } = require('../electron/git.cjs');

test('PR merge validates targets and maps the configured method to a fixed gh flag', async () => {
  const calls = [];
  const run = async (...args) => {
    calls.push(args);
    return { stdout: 'Merged', stderr: '' };
  };

  assert.equal(normalisePullRequestTarget('42'), '42');
  assert.equal(normalisePullRequestTarget('https://github.com/acme/app/pull/42'), 'https://github.com/acme/app/pull/42');
  assert.equal(normalisePullRequestTarget('https://github.com/acme/app/issues/42'), null);
  assert.equal(normalisePullRequestTarget('https://github.com/acme/app/pull/42?x=1'), null);
  assert.equal(normalisePullRequestTarget('42; whoami'), null);

  const result = await mergePr('D:/repo', 'https://github.com/acme/app/pull/42', 'squash', run);
  assert.deepEqual(result, {
    ok: true,
    target: 'https://github.com/acme/app/pull/42',
    method: 'squash',
    output: 'Merged',
  });
  assert.deepEqual(calls[0][0], 'gh');
  assert.deepEqual(calls[0][1], ['pr', 'merge', 'https://github.com/acme/app/pull/42', '--squash']);
  assert.equal(calls[0][2].cwd, 'D:/repo');
});

test('PR merge keeps invalid input and gh failures explicit', async () => {
  const invalidTarget = await mergePr('D:/repo', 'https://example.test/not-a-pr', 'merge', async () => {
    throw new Error('must not run');
  });
  assert.deepEqual(invalidTarget, { ok: false, code: 'invalid_target', error: 'Pull Request 编号或链接无效' });

  const invalidMethod = await mergePr('D:/repo', 7, 'octopus', async () => {
    throw new Error('must not run');
  });
  assert.deepEqual(invalidMethod, { ok: false, code: 'invalid_method', error: '不支持的 Pull Request 合并方式' });

  const failed = await mergePr('D:/repo', 7, 'rebase', async () => {
    const error = new Error('GraphQL: Pull request cannot be merged due to conflicts');
    error.stderr = 'GraphQL: Pull request cannot be merged due to conflicts';
    throw error;
  });
  assert.equal(failed.ok, false);
  assert.equal(failed.code, 'merge_failed');
  assert.equal(failed.target, '7');
  assert.equal(failed.method, 'rebase');
  assert.match(failed.error, /当前无法合并/);
});
