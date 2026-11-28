import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { yamlQueryTool } from '../src/tools/yaml.js';
import { createDefaultToolRegistry } from '../src/tools/index.js';

const context = { workspaceRoot: process.cwd(), approval: 'auto' as const };
for (const [source, query, expected] of [
  ['server:\n  port: 8080', 'server.port', 8080],
  ['enabled: false', 'enabled', false],
  ['value: null', 'value', null],
  ['values:\n  - first\n  - second', 'values[1]', 'second'],
] as const) test(`yaml_query returns the selected value rather than a lookup envelope (${query})`, async () => {
  const result = await yamlQueryTool.execute(yamlQueryTool.validate({ yaml: source, query }), context);
  assert.equal(result.ok, true);
  assert.deepEqual((result.data as { value: unknown }).value, expected);
});

for (const query of ['server.missing', 'server.port.x', '__proto__', 'constructor', '__proto__.polluted', 'constructor.prototype', 'values[99]']) test(`yaml_query does not report missing or forbidden path ${query} as success`, async () => {
  const registry = createDefaultToolRegistry();
  const result = await registry.execute('yaml_query', { yaml: 'server:\n  port: 8080\nvalues:\n  - first', query }, context);
  assert.equal(result.ok, false);
  assert.match(result.output, /not found|禁止|forbidden|invalid/i);
});

test('file-based YAML query uses the same scalar result contract', async () => {
  const root = await mkdtemp(join(tmpdir(), 'yoy-yaml-query-'));
  await writeFile(join(root, 'fixture.yaml'), 'server:\n  port: 8080');
  const result = await yamlQueryTool.execute(yamlQueryTool.validate({ path: 'fixture.yaml', query: 'server.port' }), { ...context, workspaceRoot: root });
  assert.equal(result.ok, true); assert.equal((result.data as { value: unknown }).value, 8080);
});
