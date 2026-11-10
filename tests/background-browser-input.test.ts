import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { createBackgroundBrowserTools } from '../src/tools/backgroundBrowser.js';
import type { ToolContext } from '../src/tools/types.js';

const browserId = 'page-under-test';
const context: ToolContext = { workspaceRoot: process.cwd(), approval: 'auto' };
const require = createRequire(import.meta.url);

/** Walk up from this test file to the repo root that holds the desktop app. */
function findDesktopHelper(): string {
  let dir = fileURLToPath(new URL('.', import.meta.url));
  for (let depth = 0; depth < 6; depth += 1) {
    const candidate = join(dir, 'ide-desktop', 'electron', 'background-input.cjs');
    if (existsSync(candidate)) return candidate;
    dir = dirname(dir);
  }
  throw new Error('ide-desktop/electron/background-input.cjs not found above the test file');
}

const { parseKeyChord } = require(findDesktopHelper()) as {
  parseKeyChord: (key: string) => { key: string; code?: string; modifiers: number; text?: string };
};

test('valid hidden browser keys retain their exact host payload and satisfy the shared consumer', async () => {
  const requests: Array<{ tool: string; input: Record<string, unknown> }> = [];
  const response = { ok: true, output: 'page input completed' };
  const tool = createBackgroundBrowserTools(async (name, input) => {
    requests.push({ tool: name, input });
    return response;
  }).find(candidate => candidate.name === 'background_browser_key')!;
  for (const key of ['Enter', 'Tab', 'Control+A', 'Ctrl+/', 'Control+Shift+/', '+', 'Control++', 'Shift+1', '?', '\\', '，', '中', 'é', '🦆', '\u0301']) {
    const input = { browserId, key, selector: '#editor' };
    const validated = tool.validate(input);
    assert.deepEqual(validated, input);
    assert.doesNotThrow(() => parseKeyChord(key), key);
    assert.deepEqual(await tool.execute(validated, context), response);
    assert.deepEqual(requests.at(-1), { tool: 'background_browser_key', input });
  }
});

test('every printable non-space ASCII character agrees between CLI validation and the real consumer', () => {
  const tool = createBackgroundBrowserTools(async () => ({ ok: true, output: '' }))
    .find(candidate => candidate.name === 'background_browser_key')!;
  for (let codepoint = 33; codepoint <= 126; codepoint += 1) {
    const key = String.fromCodePoint(codepoint);
    assert.deepEqual(tool.validate({ browserId, key }), { browserId, key });
    assert.equal(parseKeyChord(key).text, key);
  }
});

test('modifier aliases reject consistently before dispatch and do not change input approval metadata', () => {
  let invoked = false;
  const tools = createBackgroundBrowserTools(async () => { invoked = true; return { ok: true, output: '' }; });
  const tool = tools.find(candidate => candidate.name === 'background_browser_key')!;
  for (const key of ['Control+Ctrl+A', 'Ctrl+Control+/', 'Control+Ctrl++', 'Shift+Shift+A', 'Alt+Alt+1', 'Meta+Meta+A']) {
    assert.throws(() => tool.validate({ browserId, key }), /modifier/);
    assert.throws(() => parseKeyChord(key), /重复/);
  }
  assert.equal(invoked, false);
  for (const inputTool of tools.filter(candidate => ['background_browser_click', 'background_browser_key'].includes(candidate.name))) {
    assert.equal(inputTool.risk, 'shell');
    assert.equal(inputTool.autoApprove, true);
    assert.equal(inputTool.parallelSafe, false);
  }
});

test('unmapped Unicode chords and malformed keys reject consistently before host dispatch', () => {
  const tool = createBackgroundBrowserTools(async () => assert.fail('validation must reject before dispatch'))
    .find(candidate => candidate.name === 'background_browser_key')!;
  for (const key of ['Control+中', 'Shift+é', 'Meta+🦆']) {
    assert.throws(() => tool.validate({ browserId, key }), /Unicode.*without modifiers/);
    assert.throws(() => parseKeyChord(key), /Unicode.*物理/);
  }
  for (const key of ['Control+', '++', 'Control+++', 'constructor', 'e\u0301', '\ud800', '\udfff', '\u0080', '\0', 'Unknown+A']) {
    assert.throws(() => tool.validate({ browserId, key }), Error, key);
    assert.throws(() => parseKeyChord(key), Error, key);
  }
});

test('click and key host payloads preserve hostile selectors as data with no extra capabilities', async () => {
  // Hostile as a selector, but still a legal one: control characters are
  // rejected at validation (see nonemptyString), so a newline here would test
  // the wrong path — the point is that injection syntax survives as inert data.
  const selector = '\"); globalThis.injected = true; //\\[data-name="🦆"]';
  const requests: Array<{ tool: string; input: Record<string, unknown> }> = [];
  const tools = createBackgroundBrowserTools(async (name, input) => {
    requests.push({ tool: name, input });
    return { ok: true, output: 'page input completed' };
  });
  for (const name of ['background_browser_click', 'background_browser_key']) {
    const tool = tools.find(candidate => candidate.name === name)!;
    const input = name.endsWith('_key') ? { browserId, selector, key: '中' } : { browserId, selector, button: 'right', double: true };
    const validated = tool.validate(input);
    await tool.execute(validated, context);
    assert.deepEqual(requests.at(-1), { tool: name, input });
    for (const extra of [{ script: 'evil()' }, { x: 1, y: 2 }, { native: true }]) assert.throws(() => tool.validate({ ...input, ...extra }), /Unknown/);
  }
});

test('input descriptions state trusted Chromium input, Unicode limits and the hidden page boundary', () => {
  const tools = createBackgroundBrowserTools(async () => ({ ok: true, output: '' }));
  const click = tools.find(candidate => candidate.name === 'background_browser_click')!;
  const key = tools.find(candidate => candidate.name === 'background_browser_key')!;
  for (const tool of [click, key]) {
    assert.match(tool.description, /trusted Chromium page/);
    assert.match(tool.description, /hidden/);
    assert.match(tool.description, /follows approval policy/);
  }
  assert.match(key.description, /US keyboard mapping/);
  assert.match(key.description, /text insertion without synthetic key events/);
  assert.match(key.description, /Unicode modifier chords are unsupported/);
  const fill = tools.find(candidate => candidate.name === 'background_browser_fill')!;
  assert.match(fill.description, /trusted Chromium text insertion/);
  assert.match(fill.description, /selects use a page value change/);
  assert.match(fill.description, /No system keyboard input/);
});
