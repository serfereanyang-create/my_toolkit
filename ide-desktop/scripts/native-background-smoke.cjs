'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');
const sharp = require('sharp');
const { createGuiControlService } = require('../electron/gui-control.cjs');
const { createNativeBackgroundService } = require('../electron/native-background.cjs');

const root = path.resolve(__dirname, '..');
const output = path.join(root, 'out', 'autonomy-reliability-review', 'native-live');
fs.mkdirSync(output, { recursive: true });
const nonce = `${Date.now()}-${process.pid}`;
const statePath = path.join(output, `state-${nonce}.json`);
const stopPath = path.join(output, `stop-${nonce}.flag`);
const events = [];
const observations = [];
let child;
let closed = false;
let fixtureStderr = '';
const gui = createGuiControlService({ cliRoot: path.resolve(root, '../cli'), execPath: require('electron') });
const service = createNativeBackgroundService(gui);
const context = { workspaceRoot: output, sessionId: `native-${nonce}` };
const readState = () => { try { return JSON.parse(fs.readFileSync(statePath, 'utf8')); } catch { return null; } };
async function waitFor(probe, label, timeoutMs = 12000) { const start = Date.now(); while (Date.now() - start < timeoutMs) { const value = await probe(); if (value) return value; if (closed) throw new Error('Owned fixture exited: ' + fixtureStderr); await new Promise(resolve => setTimeout(resolve, 50)); } throw new Error('Timed out: ' + label); }
async function call(tool, input) {
  const started = Date.now(); const result = await service.execute({ ...context, tool, input });
  const image = result.data?.computerImage;
  const saved = { tool, input, elapsedMs: Date.now() - started, result: { ...result, data: result.data ? { ...result.data, computerImage: image ? { ...image, data: `[${image.data.length} base64 chars]` } : undefined } : undefined } };
  events.push(saved); assert.equal(result.ok, true, result.output || result.error); return result;
}
async function capture(window, name, expectedColor) {
  const result = await call('background_native_window_screenshot', { window });
  const image = result.data?.computerImage; assert.equal(image?.mediaType, 'image/png');
  const png = Buffer.from(image.data, 'base64'); const metadata = await sharp(png).metadata();
  assert.ok(metadata.width > 300 && metadata.height > 200);
  const relative = path.relative(output, image.path); assert.ok(relative && !relative.startsWith('..') && !path.isAbsolute(relative), 'Screenshot belongs to the calling workspace');
  assert.deepEqual(fs.readFileSync(image.path), png);
  const raw = await sharp(png).removeAlpha().raw().toBuffer(); let matches = 0;
  for (let i = 0; i < raw.length; i += 3) if (expectedColor.every((color, channel) => Math.abs(raw[i + channel] - color) < 8)) matches++;
  assert.ok(matches > 2000, `${name}: expected panel color did not render (${matches} pixels)`);
  fs.writeFileSync(path.join(output, `${name}.png`), png);
  observations.push({ name, width: metadata.width, height: metadata.height, matchingPixels: matches, path: image.path });
  return png;
}
async function main() {
  child = spawn('powershell.exe', ['-NoProfile','-NonInteractive','-ExecutionPolicy','Bypass','-WindowStyle','Hidden','-File',path.join(root,'tests/fixtures/native-background.ps1'),'-StatePath',statePath,'-StopPath',stopPath], { windowsHide: true, stdio: ['ignore','ignore','pipe'] });
  child.stderr.on('data', chunk => { fixtureStderr = (fixtureStderr + chunk).slice(-8000); });
  child.once('close', () => { closed = true; });
  child.once('error', error => { closed = true; fixtureStderr += error.message; });
  const before = await waitFor(readState, 'native offscreen fixture ready');
  assert.equal(before.onScreen, false); assert.equal(before.focused, false);
  const window = before.title;
  const original = await capture(window, 'before', [180,30,40]);
  const inspected = await call('background_native_elements', { window });
  const elements = inspected.data?.elements;
  assert.ok(Array.isArray(elements), 'Native inspection returns structured element identities');
  const field = elements.find(element => (element.patterns?.includes('Value') || element.patterns?.includes('Win32Value')) && (!element.readOnly || element.win32?.readOnly === false) && !element.password);
  const button = elements.find(element => element.name === 'Apply value');
  assert.ok(field && button, JSON.stringify(elements));
  const value = 'Background verified 你好';
  await call('background_native_fill', { window, index: field.index, expected: field.name, value });
  await waitFor(() => readState()?.value === value, 'real native value update');
  // Refresh the tree before acting, so no previous index is reused blindly.
  const refreshed = await call('background_native_elements', { window });
  const currentButton = refreshed.data.elements.find(element => element.name === 'Apply value');
  await call('background_native_press', { window, index: currentButton.index, expected: currentButton.name });
  await waitFor(() => readState()?.applied === 1, 'real native button invocation');
  const after = await capture(window, 'after', [30,150,80]);
  assert.notDeepEqual(original, after);
  const current = readState(); assert.equal(current.onScreen, false); assert.equal(current.focused, false);
  assert.equal(current.everForeground, false, 'The native fixture must never become the foreground window');
  assert.equal(current.result, `APPLIED: ${value}`);
  observations.push({ name: 'native-window-state', before, after: current });
  const longTree = await call('background_native_elements', { window });
  const currentField = longTree.data.elements.find(element => element.patterns?.includes('Value') || element.patterns?.includes('Win32Value'));
  const longValue = '后台'.repeat(10000);
  await call('background_native_fill', { window, index: currentField.index, expected: currentField.name, value: longValue });
  await waitFor(() => readState()?.value === longValue, 'large Unicode input through the actual stdin transport');
  assert.equal(readState().applied, 1, 'The previous button action is not replayed');
  observations.push({ name: 'large-native-input', characters: longValue.length, actualReadback: readState().value.length });
  console.log('PASS native background screenshot, inspect, fill, invoke, fresh pixels, workspace and foreground invariants');
}
main().catch(error => { observations.push({ name: 'failure', ok: false, error: error.stack, fixtureStderr }); console.error(error.stack); process.exitCode = 1; }).finally(async () => {
  fs.writeFileSync(stopPath, 'stop');
  if (child && !closed) await Promise.race([new Promise(resolve => child.once('close', resolve)), new Promise(resolve => setTimeout(resolve, 3000))]);
  if (child && !closed) child.kill();
  fs.writeFileSync(path.join(output, 'results.json'), JSON.stringify({ passed: !process.exitCode, events, observations, fixtureStderr, screenshotCalls: events.filter(event => event.tool.includes('screenshot')).length, actualNativeApplication: true }, null, 2));
});
