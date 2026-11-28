import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ToolRegistry } from '../src/tools/registry.js';
import type { ToolDefinition } from '../src/tools/types.js';

function echoTool(): ToolDefinition {
  return {
    name: 'echo_value',
    aliases: ['echo', 'say_value'],
    description: 'echo a value',
    inputHint: '{ "value": "text" }',
    inputSchema: {
      type: 'object',
      required: ['value'],
      properties: { value: { type: 'number', minimum: 1 } },
    },
    coerceInput(raw) {
      if (raw && typeof raw === 'object' && typeof (raw as Record<string, unknown>).value === 'string') {
        return { input: { ...(raw as Record<string, unknown>), value: Number((raw as Record<string, unknown>).value) } };
      }
      return null;
    },
    risk: 'read',
    validate(input) {
      if (!input || typeof input !== 'object' || typeof (input as Record<string, unknown>).value !== 'number') throw new Error('business validation should see the coerced number');
      return input;
    },
    async execute(input) {
      return { ok: true, output: String((input as Record<string, unknown>).value) };
    },
  };
}

test('registry resolves aliases without advertising duplicate tools', async () => {
  const registry = new ToolRegistry();
  registry.register(echoTool());
  assert.equal(registry.get('echo')?.name, 'echo_value');
  assert.equal(registry.list().filter((tool) => tool.name === 'echo_value').length, 1);
  const result = await registry.execute('echo', { value: '7' }, { workspaceRoot: '.', approval: 'auto' });
  assert.equal(result.ok, true);
  assert.equal(result.output, '7');
});

test('schema validation runs before business validation and returns structured issues', async () => {
  let businessCalls = 0;
  const tool = echoTool();
  const originalValidate = tool.validate;
  tool.validate = (input) => { businessCalls += 1; return originalValidate(input); };
  const registry = new ToolRegistry();
  registry.register(tool);
  const missing = await registry.execute('echo_value', {}, { workspaceRoot: '.', approval: 'auto' });
  assert.equal(missing.ok, false);
  assert.equal(missing.outcome, 'invalid_input');
  assert.equal((missing.data as { schemaIssues?: unknown[] }).schemaIssues?.length, 1);
  assert.equal(businessCalls, 0);
});

test('registry rejects canonical and alias collisions', () => {
  const registry = new ToolRegistry();
  registry.register(echoTool());
  assert.throws(() => registry.register({ ...echoTool(), name: 'echo' }), /name or alias already registered/);
  assert.throws(() => registry.register({ ...echoTool(), name: 'other', aliases: ['echo'] }), /name or alias already registered/);
});
