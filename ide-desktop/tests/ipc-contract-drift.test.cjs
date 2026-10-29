'use strict';
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');

/*
 * Per-channel CONTRACT check between the three IPC layers.
 *
 * `src/lib/ipc-channels.test.ts` (and tests/ipc-channel-parity.test.cjs) prove
 * the channel NAMES line up in both directions; they cannot see a channel that
 * exists everywhere but drops an argument on the way, which fails only at click
 * time and reads as "the button does nothing".
 *
 * This parses the parameter counts:
 *
 *   electron/preload.cjs   leaf(method) => ipcRenderer.invoke('channel', a, b)
 *   electron/ipc.cjs       ipcMain.handle('channel', async (_event, a, b) => …)
 *
 * and asserts every channel passes the same number of payload arguments on both
 * sides. The `_event` wrapper is discounted by construction: both sides are
 * compared to the payload, i.e. handler params minus the event parameter that
 * Electron prepends.
 *
 * The parsers are deliberately small and local: this file may only read source,
 * never import Electron.
 */

/** Count top-level parameters in a parameter list source. */
function countParams(source) {
  // `invoke` capture starts with the comma that separates the channel from the
  // payload; strip it so it is not counted as an empty leading parameter.
  const text = String(source ?? '').replace(/^\s*,/, '').trim();
  if (!text) return 0;
  let depth = 0;
  let count = 1;
  let quote = null;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (quote) {
      if (ch === '\\') { i += 1; continue; }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === "'" || ch === '"' || ch === '`') { quote = ch; continue; }
    if ('([{'.includes(ch)) depth += 1;
    else if (')]}'.includes(ch)) depth -= 1;
    else if (ch === ',' && depth === 0) count += 1;
    if (depth < 0) break;
  }
  return count;
}

/**
 * @param {string} preloadSource
 * @param {string} ipcSource
 * @returns {{ channel: string, preload: number, handler: number }[]} mismatches
 */
function arityMismatches(preloadSource, ipcSource) {
  const preload = new Map();
  for (const match of preloadSource.matchAll(/ipcRenderer\.invoke\(\s*'([^']+)'([^)]*)\)/g)) {
    preload.set(match[1], countParams(match[2]));
  }
  const handlers = new Map();
  for (const match of ipcSource.matchAll(/ipcMain\.handle\(\s*'([^']+)'\s*,\s*(?:async\s*)?(?:\(([^)]*)\)|([A-Za-z_$][\w$]*))\s*=>/g)) {
    // `(event, a, b)` → 3 params, one of which is Electron's event.
    const params = match[2] === undefined ? (match[3] ? 1 : 0) : countParams(match[2]);
    handlers.set(match[1], Math.max(0, params - 1));
  }
  const mismatches = [];
  for (const [channel, payloadArgs] of preload) {
    const handlerArgs = handlers.get(channel);
    if (handlerArgs === undefined) continue; // name parity is the other test's job
    if (handlerArgs !== payloadArgs) mismatches.push({ channel, preload: payloadArgs, handler: handlerArgs });
  }
  return mismatches;
}

const root = path.join(__dirname, '..');
const preloadSource = readFileSync(path.join(root, 'electron', 'preload.cjs'), 'utf8');
const ipcSource = readFileSync(path.join(root, 'electron', 'ipc.cjs'), 'utf8');

test('every channel passes the same payload arity through preload and handler', () => {
  assert.deepEqual(arityMismatches(preloadSource, ipcSource), []);
});

test('the arity check actually fails on an injected mismatch', () => {
  // Guard against a parser that silently matches nothing: a leaf and a handler
  // for the same channel with different arity must be reported.
  const preload = "const bridge = { x: () => ipcRenderer.invoke('demo.run', a, b) };";
  const ipc = "ipcMain.handle('demo.run', async (_event, a) => 1);";
  assert.deepEqual(arityMismatches(preload, ipc), [{ channel: 'demo.run', preload: 2, handler: 1 }]);
  assert.deepEqual(
    arityMismatches("ipcRenderer.invoke('demo.run', a)", "ipcMain.handle('demo.run', async (_event, a) => 1)"),
    [],
  );
});

test('every channel parses to a real arity (no silent no-op parse)', () => {
  // If a formatting change made the parser skip entries, the equality test
  // above would pass vacuously. Pin a few of the hot channels explicitly.
  const parsed = new Map();
  for (const match of preloadSource.matchAll(/ipcRenderer\.invoke\(\s*'([^']+)'([^)]*)\)/g)) {
    parsed.set(match[1], countParams(match[2]));
  }
  assert.equal(parsed.get('agent.prompt'), 4);
  assert.equal(parsed.get('agent.setEffort'), 2);
  assert.equal(parsed.get('agent.guardConfirmation'), 3);
  assert.equal(parsed.get('settings.set'), 1);
  assert.ok(parsed.size >= 200, `expected the full bridge surface, parsed ${parsed.size}`);
});
