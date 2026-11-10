import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { APPROVAL_MODES } from '../src/providers/types.js';
import { loadConfig, safeConfig } from '../src/config/config.js';

/**
 * Config parity with openai/codex: these are the defects from
 * audit-notes/cli/agents/07-provider-config.md. Every test is written to fail
 * on the old "silent normalization" implementation and pass only when the
 * documented precedence/validation rule holds.
 */

async function workspaceWithConfig(config: unknown): Promise<{ workspace: string; configPath: string }> {
  const workspace = await mkdtemp(join(tmpdir(), 'aicode-config-parity-'));
  await mkdir(join(workspace, '.aicode'), { recursive: true });
  const configPath = join(workspace, '.aicode', 'config.json');
  await writeFile(configPath, typeof config === 'string' ? config : JSON.stringify(config));
  return { workspace, configPath };
}

async function withConfig<T>(config: unknown, run: (workspace: string, configPath: string) => Promise<T>): Promise<T> {
  const { workspace, configPath } = await workspaceWithConfig(config);
  try {
    return await run(workspace, configPath);
  } finally {
    await rm(workspace, { recursive: true, force: true });
  }
}

test('a profile only overrides keys it defines; top-level provider/apiKey/approval/network survive', async () => {
  await withConfig({
    provider: 'mock',
    apiKey: 'file-key-123456',
    approval: 'deny',
    maxSteps: 7,
    network: { enabled: false, allowlist: [] },
    defaultProfile: 'tiny',
    profiles: { tiny: { model: 'profile-model' } },
  }, async (workspace) => {
    const config = await loadConfig({ workspace }, {});
    assert.equal(config.profile, 'tiny');
    assert.equal(config.model, 'profile-model');
    assert.equal(config.provider, 'mock', 'top-level provider must not be wiped by the profile');
    assert.equal(config.apiKey, 'file-key-123456', 'top-level apiKey must survive');
    assert.equal(config.approval, 'deny', 'top-level approval must survive');
    assert.equal(config.maxSteps, 7, 'top-level maxSteps must survive');
    assert.equal(config.network?.enabled, false);
    assert.deepEqual(config.network?.allowlist, []);
  });
});

test('a missing profile is an error even when the file has no profiles map', async () => {
  await assert.rejects(
    () => loadConfig({ profile: 'beginer', provider: 'mock' }, {}),
    /Profile not found in config: beginer/,
  );
});

test('config-file baseUrl takes effect for openai, anthropic and vendor providers', async () => {
  await withConfig({ provider: 'openai', baseUrl: 'http://127.0.0.1:11434/v1' }, async (workspace) => {
    const config = await loadConfig({ workspace }, {});
    assert.equal(config.baseUrl, 'http://127.0.0.1:11434/v1');
  });
  await withConfig({ provider: 'anthropic', baseUrl: 'http://127.0.0.1:8082/v1' }, async (workspace) => {
    assert.equal((await loadConfig({ workspace }, {})).baseUrl, 'http://127.0.0.1:8082/v1');
  });
  await withConfig({ provider: 'grok', baseUrl: 'http://127.0.0.1:9000/v1' }, async (workspace) => {
    assert.equal((await loadConfig({ workspace }, {})).baseUrl, 'http://127.0.0.1:9000/v1');
  });
  await withConfig({ provider: 'openai-responses', baseUrl: 'http://127.0.0.1:9100/v1' }, async (workspace) => {
    assert.equal((await loadConfig({ workspace }, {})).baseUrl, 'http://127.0.0.1:9100/v1');
  });
});

test('baseUrl precedence is environment > file > built-in constant', async () => {
  await withConfig({ provider: 'openai', baseUrl: 'http://file.local/v1' }, async (workspace) => {
    const config = await loadConfig({ workspace }, { AICODE_OPENAI_BASE_URL: 'http://env.local/v1' });
    assert.equal(config.baseUrl, 'http://env.local/v1');
  });
  await withConfig({ provider: 'openai' }, async (workspace) => {
    const config = await loadConfig({ workspace }, {});
    assert.equal(config.baseUrl, 'https://ai.furry.edu.gr/v1');
  });
});

test('blank environment variables do not override file values or defaults', async () => {
  await withConfig({
    provider: 'openai',
    model: 'file-model',
    apiKey: 'sk-file-KEY-9999',
    baseUrl: 'http://127.0.0.1:11434/v1',
    sessionDir: '.sessions',
  }, async (workspace) => {
    const config = await loadConfig({ workspace }, {
      OPENAI_API_KEY: '',
      OPENAI_MODEL: '',
      AICODE_OPENAI_BASE_URL: '   ',
      AICODE_SESSION_DIR: '',
      AICODE_USAGE_LOG: '',
    });
    assert.equal(config.apiKey, 'sk-file-KEY-9999');
    assert.equal(config.model, 'file-model');
    assert.equal(config.baseUrl, 'http://127.0.0.1:11434/v1');
    assert.equal(config.sessionDir, join(workspace, '.sessions'));
    assert.equal(config.usageLog, undefined);
  });
});

test('config.json with a UTF-8 BOM loads instead of throwing before startup', async () => {
  await withConfig('﻿' + JSON.stringify({ provider: 'mock' }), async (workspace) => {
    const config = await loadConfig({ workspace }, {});
    assert.equal(config.provider, 'mock');
  });
});

test('approval plan is accepted by the shared enum, file parser and environment parser', async () => {
  assert.deepEqual([...APPROVAL_MODES], ['ask', 'auto', 'deny', 'plan']);
  await withConfig({ provider: 'mock', approval: 'plan' }, async (workspace) => {
    assert.equal((await loadConfig({ workspace }, {})).approval, 'plan');
  });
  assert.equal((await loadConfig({ provider: 'mock' }, { AICODE_APPROVAL: 'plan' })).approval, 'plan');
});

test('network.enabled accepts spelled-out false and allowlist [] stays empty', async () => {
  for (const value of ['false', '0', 'no', 'off'] as const) {
    await withConfig({ provider: 'mock', network: { enabled: value } }, async (workspace) => {
      assert.equal((await loadConfig({ workspace }, {})).network?.enabled, false, `enabled=${value}`);
    });
  }
  await withConfig({ provider: 'mock', network: { enabled: 'false', allowlist: [] } }, async (workspace) => {
    const config = await loadConfig({ workspace }, {});
    assert.equal(config.network?.enabled, false);
    assert.deepEqual(config.network?.allowlist, [], 'an explicit empty allowlist must not fall back to the default 10 hosts');
  });
});

test('an unreadable network.enabled is rejected, not treated as enabled', async () => {
  await withConfig({ provider: 'mock', network: { enabled: 'maybe' } }, async (workspace) => {
    await assert.rejects(
      () => loadConfig({ workspace }, {}),
      /network\.enabled must be a boolean or one of/,
    );
  });
});

test('unknown providers are rejected instead of silently becoming openai', async () => {
  await withConfig({ provider: 'opengai', model: 'whatever' }, async (workspace) => {
    await assert.rejects(() => loadConfig({ workspace }, {}), /Unsupported provider: opengai/);
  });
  await assert.rejects(
    () => loadConfig({}, { AICODE_PROVIDER: 'bogus' }),
    /Unsupported provider: bogus/,
  );
});

test('blank string fields are rejected instead of producing an empty model or session dir', async () => {
  for (const field of ['provider', 'model', 'baseUrl', 'apiKey', 'sessionDir'] as const) {
    await withConfig({ provider: 'mock', [field]: '   ' }, async (workspace) => {
      await assert.rejects(
        () => loadConfig({ workspace }, {}),
        new RegExp(`${field} must not be blank`),
        `${field} blank must be rejected`,
      );
    });
  }
});

test('vendor model variables honour the vendor profile order (XAI_MODEL before GROK_MODEL)', async () => {
  await withConfig({ provider: 'grok' }, async (workspace) => {
    const config = await loadConfig({ workspace }, {
      XAI_MODEL: 'primary-model',
      GROK_MODEL: 'secondary-model',
    });
    assert.equal(config.model, 'primary-model');
  });
});

test('an explicitly configured endpoint turns tier dispatch off; absence leaves it on', async () => {
  await withConfig({ provider: 'openai', baseUrl: 'http://file.local/v1' }, async (workspace) => {
    assert.equal((await loadConfig({ workspace }, {})).dispatch, false);
  });
  await withConfig({ provider: 'openai' }, async (workspace) => {
    assert.equal((await loadConfig({ workspace }, {})).dispatch, true);
  });
  await withConfig({ provider: 'openai' }, async (workspace) => {
    assert.equal((await loadConfig({ workspace }, { AICODE_OPENAI_BASE_URL: 'http://env.local/v1' })).dispatch, false);
  });
});

test('safeConfig exposes network/dispatch/delegation and masks baseUrl userinfo', async () => {
  await withConfig({ provider: 'mock', baseUrl: 'https://user:sup3rsecret@gateway.local/v1' }, async (workspace) => {
    const config = await loadConfig({ workspace }, {});
    const safe = safeConfig(config);
    assert.equal(safe.baseUrl, 'https://***@gateway.local/v1');
    assert.ok('network' in safe);
    assert.ok('dispatch' in safe);
    assert.ok('delegation' in safe);
    assert.doesNotMatch(JSON.stringify(safe), /sup3rsecret/);
  });
});
