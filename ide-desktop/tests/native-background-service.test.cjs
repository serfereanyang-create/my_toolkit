'use strict';
const assert = require('node:assert/strict');
const { test } = require('node:test');
const { createNativeBackgroundService, NATIVE_BACKGROUND_ROUTES } = require('../electron/native-background.cjs');

for (const [tool, expected] of Object.entries(NATIVE_BACKGROUND_ROUTES)) test(`native route ${tool} has one explicit background implementation`, async () => {
  const calls = []; const signal = new AbortController().signal;
  const service = createNativeBackgroundService({ invoke(...args) { calls.push(args); return Promise.resolve({ ok: true, output: 'result' }); } });
  const input = { window: '42' };
  assert.equal((await service.execute({ tool, input, signal, workspaceRoot: 'C:/owner' })).ok, true);
  assert.deepEqual(calls, [[expected, input, signal, { workspaceRoot: 'C:/owner' }]]);
  assert.ok(!['computer_press','computer_click','computer_type','computer_activate'].includes(expected));
});
test('unknown native operations never silently become screenshots or foreground input', async () => {
  let calls = 0; const service = createNativeBackgroundService({ invoke() { calls++; } });
  assert.equal((await service.execute({ tool: 'background_native_activate', input: {}, workspaceRoot: 'C:/owner' })).ok, false);
  const controller = new AbortController(); controller.abort();
  assert.equal((await service.execute({ tool: 'background_native_press', input: {}, signal: controller.signal })).ok, false);
  assert.equal(calls, 0);
});
test('native screenshot guidance does not invite a foreground coordinate fallback', async () => {
  const image = { path: 'C:/owner/shot.png', mediaType: 'image/png', data: 'fixture' };
  const service = createNativeBackgroundService({ invoke: async () => ({ ok: true, output: 'Use computer_click or computer_activate', data: { computerImage: image } }) });
  const result = await service.execute({ tool: 'background_native_window_screenshot', input: { window: '42' }, workspaceRoot: 'C:/owner' });
  assert.equal(result.ok, true); assert.deepEqual(result.data.computerImage, image);
  assert.doesNotMatch(result.output, /computer_click|computer_activate/);
  assert.match(result.output, /background_native_elements/);
});
