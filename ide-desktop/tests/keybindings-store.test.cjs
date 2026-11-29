const assert = require('node:assert/strict');
const { mkdtemp, readFile, rm, writeFile } = require('node:fs/promises');
const { tmpdir } = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { createKeybindingsStore, sanitizeMap } = require('../electron/keybindings-store.cjs');

async function fixture() {
  const dir = await mkdtemp(path.join(tmpdir(), 'zcode-kb-'));
  const store = createKeybindingsStore(dir);
  return { dir, store, cleanup: () => rm(dir, { recursive: true, force: true }) };
}

test('sanitizeMap keeps only string entries with valid ids', () => {
  const out = sanitizeMap({
    'quick-open': 'Ctrl+O',
    'BAD ID!': 'Ctrl+X',
    'UPPER-CASE': 'Ctrl+Y',
    ok2: 42,
    ok3: '   ',
    ok4: 'Ctrl+Shift+Z',
  });
  assert.deepEqual(out, { 'quick-open': 'Ctrl+O', ok4: 'Ctrl+Shift+Z' });
});

test('sanitizeMap survives non-object input', () => {
  assert.deepEqual(sanitizeMap(null), {});
  assert.deepEqual(sanitizeMap([]), {});
  assert.deepEqual(sanitizeMap('x'), {});
});

test('setOne persists and getAll returns the map', async () => {
  const fx = await fixture();
  try {
    const r = await fx.store.setOne('palette', 'Ctrl+Shift+Space');
    assert.equal(r.ok, true);
    assert.deepEqual(await fx.store.getAll(), { palette: 'Ctrl+Shift+Space' });
    const raw = JSON.parse(await readFile(path.join(fx.dir, 'keybindings.json'), 'utf8'));
    assert.equal(raw.palette, 'Ctrl+Shift+Space');
  } finally { await fx.cleanup(); }
});

test('setOne with null removes the override', async () => {
  const fx = await fixture();
  try {
    await fx.store.setOne('palette', 'Ctrl+Alt+K');
    await fx.store.setOne('palette', null);
    assert.deepEqual(await fx.store.getAll(), {});
  } finally { await fx.cleanup(); }
});

test('setOne rejects illegal ids', async () => {
  const fx = await fixture();
  try {
    const r = await fx.store.setOne('../evil', 'Ctrl+K');
    assert.equal(r.ok, false);
    assert.deepEqual(await fx.store.getAll(), {});
  } finally { await fx.cleanup(); }
});

test('corrupt file heals to empty and remains writable', async () => {
  const fx = await fixture();
  try {
    await writeFile(path.join(fx.dir, 'keybindings.json'), 'not json{', 'utf8');
    assert.deepEqual(await fx.store.getAll(), {});
    const r = await fx.store.setOne('settings', 'Ctrl+Shift+Comma');
    assert.equal(r.ok, true);
    assert.deepEqual(await fx.store.getAll(), { settings: 'Ctrl+Shift+,' });
  } finally { await fx.cleanup(); }
});

test('missing file heals to empty', async () => {
  const fx = await fixture();
  try {
    assert.deepEqual(await fx.store.getAll(), {});
  } finally { await fx.cleanup(); }
});

test('replaceAll accepts a valid complete map in GUI format', async () => {
  const fx = await fixture();
  try {
    await fx.store.setOne('palette', 'Ctrl+Alt+K');
    const r = await fx.store.replaceAll({ 'new-chat': 'Ctrl+Alt+J', browser: 'Ctrl+Alt+L' });
    assert.equal(r.ok, true);
    assert.equal(r.count, 2);
    const all = await fx.store.getAll();
    assert.deepEqual(all, { 'new-chat': 'Ctrl+Alt+J', browser: 'Ctrl+Alt+L' });
  } finally { await fx.cleanup(); }
});

test('reload from disk in a fresh store instance', async () => {
  const fx = await fixture();
  try {
    await fx.store.setOne('browser', 'Ctrl+Alt+B');
    const again = createKeybindingsStore(fx.dir);
    assert.deepEqual(await again.getAll(), { browser: 'Ctrl+Alt+B' });
  } finally { await fx.cleanup(); }
});

test('setOne rejects invalid values before writing and preserves every existing override', async t => {
  for (const chord of ['', 'Ctrl+', 'Ctrl+Ctrl+J', 'Ctrl+J++', 'ctrl-j', 'Ctrl+NotAKey', 'J', 'Ctrl+Alt+J'.padEnd(40, '!'), 42, undefined, {}]) {
    await t.test(String(chord), async () => {
      const fx = await fixture();
      try {
        await fx.store.replaceAll({ palette: 'Ctrl+Alt+J', browser: 'Ctrl+Alt+L' });
        const file = path.join(fx.dir, 'keybindings.json');
        const before = await readFile(file, 'utf8');
        const result = await fx.store.setOne('settings', chord);
        assert.equal(result.ok, false);
        assert.match(result.error, /打开设置/);
        assert.match(result.error, /选择|格式|使用/);
        assert.equal(await readFile(file, 'utf8'), before);
      } finally { await fx.cleanup(); }
    });
  }
});

test('setOne rejects default conflicts and reports both action names', async () => {
  const fx = await fixture();
  try {
    const result = await fx.store.setOne('quick-open', 'Ctrl+T');
    assert.equal(result.ok, false);
    assert.match(result.error, /快速打开文件/);
    assert.match(result.error, /底部终端/);
    assert.match(result.error, /Ctrl\+T/);
    assert.deepEqual(await fx.store.getAll(), {});
    await assert.rejects(readFile(path.join(fx.dir, 'keybindings.json')), { code: 'ENOENT' });
  } finally { await fx.cleanup(); }
});

test('setOne rejects Meta aliases, reserved editor and window keys', async t => {
  for (const chord of ['Meta+P', 'Ctrl+S', 'Ctrl+K', 'Ctrl+Space', 'Meta+W', 'Ctrl+Q', 'Alt+F4', 'Ctrl+Enter']) {
    await t.test(chord, async () => {
      const fx = await fixture();
      try {
        const result = await fx.store.setOne('settings', chord);
        assert.equal(result.ok, false);
        assert.match(result.error, /打开设置/);
        assert.match(result.error, /选择|修改/);
        assert.deepEqual(await fx.store.getAll(), {});
      } finally { await fx.cleanup(); }
    });
  }
});

test('reset refuses to shadow another action and keeps the whole file intact', async () => {
  const fx = await fixture();
  try {
    await fx.store.replaceAll({ palette: 'Ctrl+P', 'quick-open': 'Ctrl+Alt+P' });
    const file = path.join(fx.dir, 'keybindings.json');
    const before = await readFile(file, 'utf8');
    const result = await fx.store.setOne('quick-open', null);
    assert.equal(result.ok, false);
    assert.match(result.error, /命令面板/);
    assert.match(result.error, /快速打开文件/);
    assert.equal(await readFile(file, 'utf8'), before);
  } finally { await fx.cleanup(); }
});

test('replaceAll refuses malformed imports instead of filtering them into an empty configuration', async t => {
  for (const raw of [null, [], 'bad', {}, { palette: 'Ctrl+T' }, { settings: 'Ctrl+K' }, { teleport: 'Ctrl+Alt+J' }, { palette: 42 }, { browser: '' }]) {
    if (raw && !Array.isArray(raw) && typeof raw === 'object' && Object.keys(raw).length === 0) continue; // an explicit empty map is a valid reset
    await t.test(JSON.stringify(raw), async () => {
      const fx = await fixture();
      try {
        await fx.store.replaceAll({ palette: 'Ctrl+Alt+J', browser: 'Ctrl+Alt+L' });
        const file = path.join(fx.dir, 'keybindings.json');
        const before = await readFile(file, 'utf8');
        const result = await fx.store.replaceAll(raw);
        assert.equal(result.ok, false);
        assert.equal(await readFile(file, 'utf8'), before);
      } finally { await fx.cleanup(); }
    });
  }
});

test('concurrent conflicting saves from separate stores are serialized before validation', async () => {
  const fx = await fixture();
  try {
    const second = createKeybindingsStore(fx.dir);
    const results = await Promise.all([
      fx.store.setOne('palette', 'Ctrl+Alt+J'),
      second.setOne('quick-open', 'Ctrl+Alt+J'),
    ]);
    assert.equal(results.filter(result => result.ok).length, 1);
    assert.equal(results.filter(result => !result.ok).length, 1);
    assert.equal(Object.keys(await fx.store.getAll()).length, 1);
  } finally { await fx.cleanup(); }
});

test('setOne canonicalizes accepted GUI values and preserves unrelated legacy entries', async () => {
  const fx = await fixture();
  try {
    await writeFile(path.join(fx.dir, 'keybindings.json'), JSON.stringify({ 'old-action': 'Ctrl+Alt+U', browser: 'Ctrl+Alt+L' }), 'utf8');
    assert.equal((await fx.store.setOne('palette', 'Control+Alt+J')).ok, true);
    assert.deepEqual(await fx.store.getAll(), { 'old-action': 'Ctrl+Alt+U', browser: 'Ctrl+Alt+L', palette: 'Ctrl+Alt+J' });
    const result = await fx.store.setOne('teleport', 'Ctrl+Alt+Z');
    assert.equal(result.ok, false);
    assert.match(result.error, /teleport/);
  } finally { await fx.cleanup(); }
});

test('bare F6 persists and reloads in a fresh store without discarding other bindings', async () => {
  const fx = await fixture();
  try {
    await fx.store.setOne('browser', 'Ctrl+Alt+J');
    assert.equal((await fx.store.setOne('settings', 'F6')).ok, true);
    assert.deepEqual(await createKeybindingsStore(fx.dir).getAll(), { browser: 'Ctrl+Alt+J', settings: 'F6' });
  } finally { await fx.cleanup(); }
});

test('renderer and main process agree on actions, GUI syntax, reserved keys and effective conflicts', () => {
  const fs = require('node:fs');
  const Module = require('node:module');
  const ts = require('typescript');
  const filename = path.resolve(__dirname, '../src/lib/keybindings.ts');
  const compiled = ts.transpileModule(fs.readFileSync(filename, 'utf8'), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } });
  const frontend = new Module(filename, module);
  frontend.filename = filename;
  frontend._compile(compiled.outputText, filename);
  const backend = require('../electron/keybindings-store.cjs');
  assert.deepEqual(frontend.exports.SHORTCUT_ACTIONS.map(({ id, label, default: chord }) => ({ id, label, default: chord })), backend.SHORTCUT_ACTIONS);
  const values = ['Ctrl+T', 'Meta+P', 'Ctrl+Meta+P', 'Ctrl+Ctrl+J', 'Ctrl+J++', 'Ctrl+__proto__+J', 'Ctrl+S', 'Ctrl+K', 'Alt+F4', 'Ctrl+Enter', 'Ctrl+Comma', 'Ctrl+ArrowDown', 'Ctrl+Backspace', 'Ctrl++', 'F6', '', 'ctrl-j', null, 42];
  for (const value of values) {
    assert.equal(backend.validateBindingChange({}, 'settings', value), frontend.exports.validateBindingChange({}, 'settings', value), String(value));
  }
  for (const map of [{}, { settings: 'F6' }, { 'new-chat': 'Ctrl+T' }, { palette: 'Meta+P' }, { teleport: 'Ctrl+Alt+J' }, { settings: '' }, null, []]) {
    assert.equal(backend.validateBindings(map), frontend.exports.validateBindings(map), JSON.stringify(map));
  }
});
