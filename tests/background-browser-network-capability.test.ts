import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DEFAULT_NETWORK_ALLOWLIST } from '../src/config/config.js';
import { createBackgroundBrowserTools } from '../src/tools/backgroundBrowser.js';
import { ToolRegistry } from '../src/tools/registry.js';
import type { ApprovalMode } from '../src/providers/types.js';

const publicUrl = 'https://research-outside-known-hosts.example.net/paper';
for (const [name, input] of [
  ['background_browser_open', { url: publicUrl }],
  ['background_browser_navigate', { browserId: 'fixture', url: publicUrl }],
  ['background_browser_download', { browserId: 'fixture', url: publicUrl }],
] as const) {
  for (const mode of ['auto', 'ask'] as ApprovalMode[]) {
    test(`${name} consumes the appropriate default public-network capability in ${mode}`, async () => {
      const invoked: string[] = [];
      const registry = ToolRegistry.fromTools(createBackgroundBrowserTools(async tool => {
        invoked.push(tool); return { ok: true, output: 'Host operation dispatched', data: { browserId: 'fixture' } };
      }));
      const result = await registry.execute(name, input, { workspaceRoot: process.cwd(), approval: mode,
        networkAllowlist: [...DEFAULT_NETWORK_ALLOWLIST], confirm: async () => true });
      const allowed = mode === 'auto' || name !== 'background_browser_download';
      assert.equal(result.ok, allowed, result.output);
      assert.deepEqual(invoked, allowed ? [name] : []);
    });
  }
  for (const allowlist of [[], ['only-permitted.example.org']]) {
    test(`${name} still respects an explicit host restriction ${JSON.stringify(allowlist)}`, async () => {
      let invoked = false;
      const registry = ToolRegistry.fromTools(createBackgroundBrowserTools(async () => {
        invoked = true; return { ok: true, output: 'must not execute' };
      }));
      const result = await registry.execute(name, input, { workspaceRoot: process.cwd(), approval: 'auto', networkAllowlist: allowlist });
      assert.equal(result.ok, false);
      assert.equal(invoked, false);
    });
  }
}
