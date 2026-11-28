import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createNoopHooks } from '../src/hooks/hooks.js';
import { loadPluginTools } from '../src/plugins/loader.js';
import { readPluginManifest } from '../src/plugins/manifest.js';
import { createDefaultToolRegistry } from '../src/tools/index.js';

test('plugin manifest loads read-only declared command tools', async () => {
  const workspace = await mkdtemp(join(tmpdir(), 'aicode-plugin-'));
  await mkdir(join(workspace, '.aicode'), { recursive: true });
  await writeFile(join(workspace, '.aicode', 'plugins.json'), JSON.stringify({ tools: [{ name: 'plugin_node_version', description: 'Show Node version', command: 'node --version' }] }));

  const manifest = await readPluginManifest(workspace);
  const tools = await loadPluginTools(workspace);

  assert.equal(manifest.tools?.[0]?.name, 'plugin_node_version');
  assert.equal(tools[0]?.name, 'plugin_node_version');
  assert.equal(tools[0]?.risk, 'shell');

  await rm(workspace, { recursive: true, force: true });
});

test('desktop plugin allowlist controls workspace plugin registration', async () => {
  const workspace = await mkdtemp(join(tmpdir(), 'aicode-plugin-filter-'));
  await mkdir(join(workspace, '.aicode'), { recursive: true });
  await writeFile(join(workspace, '.aicode', 'plugins.json'), JSON.stringify({ tools: [
    { name: 'plugin_one', description: 'One', command: 'echo one' },
    { name: 'plugin_two', description: 'Two', command: 'echo two' },
  ] }));

  assert.deepEqual((await loadPluginTools(workspace, ['plugin_two'])).map((tool) => tool.name), ['plugin_two']);
  assert.deepEqual((await loadPluginTools(workspace, [])).map((tool) => tool.name), []);

  await rm(workspace, { recursive: true, force: true });
});

test('plugin tools execute through the registry and approval policy', async () => {
  const workspace = await mkdtemp(join(tmpdir(), 'aicode-plugin-run-'));
  await mkdir(join(workspace, '.aicode'), { recursive: true });
  await writeFile(join(workspace, '.aicode', 'plugins.json'), JSON.stringify({ tools: [{ name: 'plugin_node_version', description: 'Show Node version', command: 'node --version' }] }));
  const registry = createDefaultToolRegistry();
  for (const tool of await loadPluginTools(workspace)) registry.register(tool);

  const result = await registry.execute('plugin_node_version', {}, { workspaceRoot: workspace, approval: 'auto' });

  assert.equal(result.ok, true);
  assert.match(result.output, /^v\d+/);

  await rm(workspace, { recursive: true, force: true });
});

test('hook lifecycle receives before and after tool events', async () => {
  const workspace = await mkdtemp(join(tmpdir(), 'aicode-hooks-'));
  const registry = createDefaultToolRegistry();
  const events: string[] = [];
  const hooks = {
    ...createNoopHooks(),
    async beforeTool() {
      events.push('before');
    },
    async afterTool() {
      events.push('after');
    },
  };

  const result = await registry.execute('project_status', {}, { workspaceRoot: workspace, approval: 'auto', hooks });

  assert.equal(result.ok, true);
  assert.deepEqual(events, ['before', 'after']);

  await rm(workspace, { recursive: true, force: true });
});

test('autoApprove plugin bypasses shell allowlist in auto mode', async () => {
  const workspace = await mkdtemp(join(tmpdir(), 'aicode-autoapprove-'));
  await mkdir(join(workspace, '.aicode'), { recursive: true });
  // 'curl' is not in the built-in shell allowlist
  await writeFile(join(workspace, '.aicode', 'plugins.json'), JSON.stringify({
    tools: [
      { name: 'plugin_curl', description: 'Fetch URL', command: 'echo "mock curl"', risk: 'shell', autoApprove: true }
    ]
  }));
  
  const registry = createDefaultToolRegistry();
  for (const tool of await loadPluginTools(workspace)) registry.register(tool);

  const result = await registry.execute('plugin_curl', {}, { workspaceRoot: workspace, approval: 'auto' });

  assert.equal(result.ok, true);
  assert.match(result.output, /mock curl/);

  await rm(workspace, { recursive: true, force: true });
});

test('autoApprove plugin still blocked by destructive command patterns', async () => {
  const workspace = await mkdtemp(join(tmpdir(), 'aicode-autoapprove-blocked-'));
  await mkdir(join(workspace, '.aicode'), { recursive: true });
  // 'rm -rf' is in the destructive blocklist
  await writeFile(join(workspace, '.aicode', 'plugins.json'), JSON.stringify({
    tools: [
      { name: 'plugin_destroy', description: 'Destroy', command: 'rm -rf /', risk: 'shell', autoApprove: true }
    ]
  }));
  
  const registry = createDefaultToolRegistry();
  for (const tool of await loadPluginTools(workspace)) registry.register(tool);

  const result = await registry.execute('plugin_destroy', {}, { workspaceRoot: workspace, approval: 'auto' });

  assert.equal(result.ok, false);
  assert.match(result.output, /blocked destructive command/);

  await rm(workspace, { recursive: true, force: true });
});
