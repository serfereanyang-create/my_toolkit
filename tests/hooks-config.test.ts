import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createConfiguredHooks, defaultHookConfig, normalizeHookConfig } from '../src/hooks/config.js';

function result(code = 0, output = '') {
  return { code, output, stdout: output, stderr: '', signal: null, timedOut: false, scrubbed: true };
}

test('hook config normalizes safely and defaults to disabled', () => {
  assert.deepEqual(normalizeHookConfig(null), defaultHookConfig());
  assert.deepEqual(normalizeHookConfig({ enabled: true, beforeTool: { command: ' echo ok ', timeoutMs: 999999 } }), {
    version: 1,
    enabled: true,
    beforeTool: { enabled: true, command: 'echo ok', timeoutMs: 120000 },
  });
});

test('configured hooks execute workspace commands with structured environment', async () => {
  const workspace = await mkdtemp(join(tmpdir(), 'aicode-configured-hooks-'));
  try {
    await mkdir(join(workspace, '.aicode'), { recursive: true });
    await writeFile(join(workspace, '.aicode', 'hooks.json'), JSON.stringify({
      version: 1,
      enabled: true,
      beforeTool: { enabled: true, command: 'node check-hook.mjs', timeoutMs: 700 },
    }));
    const calls: Array<Record<string, unknown>> = [];
    const hooks = createConfiguredHooks(workspace, {
      runCommand: async (options) => {
        calls.push(options as unknown as Record<string, unknown>);
        return result();
      },
    });

    await hooks.beforeTool({ tool: 'read_file', input: { path: 'a.txt' } });
    assert.equal(calls.length, 1);
    assert.equal(calls[0].command, 'node check-hook.mjs');
    assert.equal(calls[0].cwd, workspace);
    const env = calls[0].env as Record<string, string>;
    assert.equal(env.AICODE_HOOK_PHASE, 'beforeTool');
    assert.equal(env.AICODE_HOOK_TOOL, 'read_file');
    assert.match(env.AICODE_HOOK_EVENT, /"path":"a.txt"/);
  } finally {
    await rm(workspace, { recursive: true, force: true });
  }
});

test('configured before hook failure vetoes while after hook failure is swallowed', async () => {
  const workspace = await mkdtemp(join(tmpdir(), 'aicode-configured-hooks-fail-'));
  try {
    await mkdir(join(workspace, '.aicode'), { recursive: true });
    await writeFile(join(workspace, '.aicode', 'hooks.json'), JSON.stringify({
      version: 1,
      enabled: true,
      beforeTool: { enabled: true, command: 'node veto.mjs', timeoutMs: 700 },
      afterTool: { enabled: true, command: 'node after.mjs', timeoutMs: 700 },
    }));
    const hooks = createConfiguredHooks(workspace, {
      runCommand: async (options) => String(options.command).includes('veto') ? result(1, 'vetoed') : result(1, 'after failed'),
    });
    await assert.rejects(() => hooks.beforeTool({ tool: 'write_file' }), /vetoed/);
    await hooks.afterTool({ tool: 'write_file', result: { ok: true, output: 'saved' } });
  } finally {
    await rm(workspace, { recursive: true, force: true });
  }
});
