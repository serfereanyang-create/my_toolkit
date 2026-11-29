'use strict';
const assert = require('node:assert/strict');
const { test } = require('node:test');
const { EventEmitter } = require('node:events');
const { runInNewContext } = require('node:vm');
const { parseKeyChord, keyRenderer, clickRenderer, fillRenderer, withRenderer } = require('../electron/background-input.cjs');
const { validateInput } = require('../electron/background-app.cjs');
const appId = '11111111-1111-4111-8111-111111111111';

function keyboardFixture({ attached = false, send, evaluate } = {}) {
  const events = [];
  const scripts = [];
  const connections = { attached: 0, detached: 0 };
  const win = { webContents: {
    debugger: {
      isAttached: () => attached,
      attach: () => { attached = true; connections.attached += 1; },
      detach: () => { attached = false; connections.detached += 1; },
      async sendCommand(method, parameters) {
        events.push({ method, ...parameters });
        await send?.(method, parameters);
      },
    },
    isDestroyed: () => false,
    async executeJavaScript(script) { scripts.push(script); return evaluate?.(script); },
    once() {}, removeListener() {},
  } };
  return { win, events, scripts, connections };
}

test('key parser uses Chromium modifier bits and rejects aliases that would repeat or access prototypes', () => {
  assert.equal(parseKeyChord('Control+A').modifiers, 2);
  assert.equal(parseKeyChord('Meta+Shift+F12').modifiers, 12);
  assert.equal(parseKeyChord('F12').windowsVirtualKeyCode, 123);
  assert.equal(parseKeyChord('Space').text, ' ');
  for (const chord of ['', 'Control+', 'Control+Ctrl+A', 'constructor', '__proto__+A', 'Shift+Shift+A', 'Control+unknown']) assert.throws(() => parseKeyChord(chord));
});

test('all printable ASCII characters retain their text and a real physical key mapping', () => {
  for (let codepoint = 32; codepoint <= 126; codepoint += 1) {
    const character = String.fromCodePoint(codepoint);
    const parsed = parseKeyChord(character);
    assert.equal(parsed.text, character, character);
    assert.equal(parsed.unmodifiedText, character, character);
    assert.equal(parsed.key, character, character);
    assert.ok(parsed.code, character);
    assert.ok(parsed.windowsVirtualKeyCode > 0, character);
  }
});

test('punctuation and number shortcuts use the US physical key and effective Shift character', () => {
  for (const [chord, key, code, virtualKey, modifiers] of [
    ['Control+/', '/', 'Slash', 191, 2], ['Control+Shift+/', '?', 'Slash', 191, 10],
    ['?', '?', 'Slash', 191, 8], ['Shift+1', '!', 'Digit1', 49, 8],
    ['Control+!', '!', 'Digit1', 49, 10], ['+', '+', 'Equal', 187, 8],
    ['Control++', '+', 'Equal', 187, 10], ['Control+Shift+=', '+', 'Equal', 187, 10],
    ['Control+[', '[', 'BracketLeft', 219, 2], ['Alt+\\', '\\', 'Backslash', 220, 1],
    ['Meta+;', ';', 'Semicolon', 186, 4], ['Shift+Space', ' ', 'Space', 32, 8],
  ]) {
    const parsed = parseKeyChord(chord);
    assert.equal(parsed.key, key, chord);
    assert.equal(parsed.code, code, chord);
    assert.equal(parsed.windowsVirtualKeyCode, virtualKey, chord);
    assert.equal(parsed.modifiers, modifiers, chord);
    assert.equal(parsed.text, modifiers & 7 ? undefined : key, chord);
  }
});

test('Unicode text is one scalar with no invented physical key or modifier chord', () => {
  for (const character of ['中', 'é', '🦆', '，', '\u0301']) {
    assert.deepEqual(parseKeyChord(character), { key: character, modifiers: 0, text: character, unmodifiedText: character });
  }
  for (const chord of ['Control+中', 'Shift+é', 'Alt+🦆', 'Meta+，']) assert.throws(() => parseKeyChord(chord), /Unicode.*物理/);
  for (const chord of ['\ud800', '\udfff', '\0', '\n', '\u0080', 'e\u0301', '👩‍💻', '++', 'Control+++']) assert.throws(() => parseKeyChord(chord), undefined, chord);
});

test('control aliases and every repeated modifier reject before contacting the renderer', async () => {
  const fixture = keyboardFixture();
  for (const chord of ['Control+Ctrl+A', 'Ctrl+Control+/', 'Command+Cmd+A', 'Meta+Command+A', 'Shift+Shift+1']) {
    await assert.rejects(keyRenderer(fixture.win, { key: chord, selector: '#input' }), /重复/);
  }
  assert.equal(fixture.events.length, 0);
  assert.equal(fixture.scripts.length, 0);
  assert.deepEqual(fixture.connections, { attached: 0, detached: 0 });
});

test('Unicode uses only Chromium text insertion and detaches only its owned debugger', async () => {
  for (const attached of [false, true]) {
    for (const character of ['中', 'é', '🦆', '，']) {
      const fixture = keyboardFixture({ attached });
      assert.deepEqual(await keyRenderer(fixture.win, { key: character }), { ok: true, key: character });
      assert.deepEqual(fixture.events, [{ method: 'Input.insertText', text: character }]);
      assert.deepEqual(fixture.connections, { attached: attached ? 0 : 1, detached: attached ? 0 : 1 });
    }
  }
});

test('punctuation shortcuts dispatch real page key transitions without inserting shortcut text', async () => {
  const fixture = keyboardFixture();
  await keyRenderer(fixture.win, { key: 'Control+/' });
  assert.deepEqual(fixture.events.map(event => [event.type, event.key, event.modifiers]), [
    ['rawKeyDown', 'Control', 2], ['rawKeyDown', '/', 2], ['keyUp', '/', 2], ['keyUp', 'Control', 0],
  ]);
  assert.ok(fixture.events.every(event => event.method === 'Input.dispatchKeyEvent' && !Object.hasOwn(event, 'text')));
  assert.equal(fixture.events[1].code, 'Slash');
  assert.equal(fixture.events[1].windowsVirtualKeyCode, 191);
});

test('a shifted printable character holds Shift while typing and releases text-free keys', async () => {
  const fixture = keyboardFixture();
  await keyRenderer(fixture.win, { key: '?' });
  assert.deepEqual(fixture.events.map(event => [event.type, event.key, event.modifiers]), [
    ['rawKeyDown', 'Shift', 8], ['keyDown', '?', 8], ['keyUp', '?', 8], ['keyUp', 'Shift', 0],
  ]);
  assert.equal(fixture.events[1].text, '?');
  assert.equal(fixture.events[1].unmodifiedText, '?');
  assert.equal(fixture.events[2].text, undefined);
  assert.equal(fixture.events[2].unmodifiedText, undefined);
});

test('failed text insertion still cleans up an owned debugger and preserves a borrowed one', async () => {
  const insertionError = new Error('insertion failed');
  for (const attached of [false, true]) {
    const fixture = keyboardFixture({ attached, send() { throw insertionError; } });
    await assert.rejects(keyRenderer(fixture.win, { key: '中' }), error => error === insertionError);
    assert.deepEqual(fixture.events, [{ method: 'Input.insertText', text: '中' }]);
    assert.deepEqual(fixture.connections, { attached: attached ? 0 : 1, detached: attached ? 0 : 1 });
  }
});

test('failed modifier down releases even an ambiguously delivered modifier', async () => {
  const pressError = new Error('modifier acknowledgement failed');
  const fixture = keyboardFixture({ send(_method, event) { if (event.type === 'rawKeyDown') throw pressError; } });
  await assert.rejects(keyRenderer(fixture.win, { key: 'Control+/' }), error => error === pressError);
  assert.deepEqual(fixture.events.map(event => [event.type, event.key, event.modifiers]), [
    ['rawKeyDown', 'Control', 2], ['keyUp', 'Control', 0],
  ]);
  assert.deepEqual(fixture.connections, { attached: 1, detached: 1 });
});

test('one failed modifier release does not skip the remaining releases or mask the operation error', async () => {
  const pressError = new Error('main key failed');
  const fixture = keyboardFixture({ send(_method, event) {
    if (event.key === '?') throw pressError;
    if (event.type === 'keyUp' && event.key === 'Shift') throw new Error('shift release failed');
  } });
  await assert.rejects(keyRenderer(fixture.win, { key: 'Control+Shift+/' }), error => error === pressError);
  assert.deepEqual(fixture.events.slice(-2).map(event => [event.type, event.key, event.modifiers]), [
    ['keyUp', 'Shift', 2], ['keyUp', 'Control', 0],
  ]);
  assert.deepEqual(fixture.connections, { attached: 1, detached: 1 });
});

test('modifier cleanup failures are reported after every remaining release is attempted', async () => {
  const releaseError = new Error('shift release failed');
  const fixture = keyboardFixture({ send(_method, event) {
    if (event.type === 'keyUp' && event.key === 'Shift') throw releaseError;
  } });
  await assert.rejects(keyRenderer(fixture.win, { key: 'Control+Shift+/' }), error => error === releaseError);
  assert.equal(fixture.events.at(-1).key, 'Control');
  assert.equal(fixture.events.at(-1).modifiers, 0);
  assert.deepEqual(fixture.connections, { attached: 1, detached: 1 });
});

test('production click and key selector expressions keep hostile selectors inside JSON strings', async () => {
  const malicious = '\"); globalThis.injected = true; //\n\\[data-name="🦆"]';
  for (const operation of ['click', 'key']) {
    const selectors = [];
    const element = {
      disabled: false, scrollIntoView() {}, focus() {}, contains: target => target === element,
      getBoundingClientRect: () => ({ left: 10, right: 30, top: 20, bottom: 60 }),
    };
    const document = {
      activeElement: element,
      querySelector(selector) { selectors.push(selector); return element; },
      elementFromPoint: () => element,
    };
    const sandbox = { document, innerWidth: 100, innerHeight: 100 };
    const fixture = keyboardFixture({ evaluate(script) {
      if (script.includes('requestAnimationFrame')) return undefined;
      return runInNewContext(script, sandbox);
    } });
    if (operation === 'click') await clickRenderer(fixture.win, { selector: malicious });
    else await keyRenderer(fixture.win, { key: '中', selector: malicious });
    assert.deepEqual(selectors, [malicious]);
    assert.equal(sandbox.injected, undefined);
    assert.ok(fixture.scripts[0].includes(JSON.stringify(malicious)));
    assert.equal(fixture.events[0].method, operation === 'click' ? 'Input.dispatchMouseEvent' : 'Input.insertText');
  }
});

test('fill uses trusted Chromium text insertion for editable controls and preserves select assignment', async () => {
  const inputFixture = keyboardFixture({ evaluate(script) {
    if (script.includes('const selector')) return { tagName: 'INPUT', editable: true, disabled: false, readOnly: false };
    return undefined;
  } });
  assert.deepEqual(await fillRenderer(inputFixture.win, { selector: '#input', value: '真实文本' }), { ok: true, characters: 4, native: true });
  assert.equal(inputFixture.events.at(-1).method, 'Input.insertText');
  assert.equal(inputFixture.events.at(-1).text, '真实文本');
  assert.ok(inputFixture.events.some(event => event.key === 'Control' && event.type === 'rawKeyDown'));

  const selectFixture = keyboardFixture({ evaluate(script) {
    if (script.includes('const selector')) return { tagName: 'SELECT', editable: false, disabled: false, readOnly: false };
    if (script.includes('dispatchEvent(new Event')) return { ok: true };
    return undefined;
  } });
  assert.deepEqual(await fillRenderer(selectFixture.win, { selector: '#choice', value: 'two' }), { ok: true, characters: 3, native: false });
  assert.equal(selectFixture.events.length, 0);
});

test('native input validation rejects mixed, missing, non-finite and out-of-domain coordinates', () => {
  for (const input of [{ x: 1 }, { x: '1', y: 1 }, { x: NaN, y: 1 }, { x: 1, y: Infinity }, { x: -1, y: 1 }, { x: 1, y: 1, selector: '#input' }, { selector: '#input', button: ['left'] }, { selector: '#input', double: 'true' }]) assert.throws(() => validateInput('background_app_click', { appId, ...input }));
  assert.equal(validateInput('background_app_click', { appId, x: 1.5, y: 2.5 }), 'click');
  for (const input of [{ text: '' }, { text: 1 }, { text: 'hello', script: 'ignored' }]) assert.throws(() => validateInput('background_app_type', { appId, ...input }));
  assert.throws(() => validateInput('background_app_windows', { appId, windowId: 1 }));
});

test('keyboard events release held modifiers and preserve a debugger connection owned by the app', async () => {
  const events = [];
  const win = { webContents: {
    debugger: { isAttached: () => true, attach: () => assert.fail('must not reattach'), detach: () => assert.fail('must not detach app connection'), async sendCommand(method, parameters) { events.push({ method, ...parameters }); } },
    isDestroyed: () => false,
    executeJavaScript: async () => undefined,
    once() {}, removeListener() {},
  } };
  await keyRenderer(win, { key: 'Control+A' });
  assert.ok(events.every(event => event.method === 'Input.dispatchKeyEvent'));
  assert.equal(events[0].key, 'Control');
  assert.equal(events[1].key, 'a');
  assert.equal(events.at(-1).key, 'Control');
  assert.equal(events.at(-1).type, 'keyUp');
  assert.equal(events.at(-1).modifiers, 0);
});

test('screenshot pixel clicks scale to renderer CSS coordinates and disconnect only an owned debugger', async () => {
  const events = [];
  let attached = false;
  const win = { webContents: {
    debugger: { isAttached: () => attached, attach: () => { attached = true; }, detach: () => { attached = false; }, async sendCommand(method, parameters) { events.push({ method, ...parameters }); } },
    isDestroyed: () => false,
    capturePage: async () => ({ isEmpty: () => false, getSize: () => ({ width: 1600, height: 900 }) }),
    executeJavaScript: async script => script.includes('innerWidth') ? { width: 800, height: 450 } : undefined,
    once() {}, removeListener() {},
  } };
  await clickRenderer(win, { x: 800, y: 450 });
  assert.ok(events.every(event => event.method === 'Input.dispatchMouseEvent' && event.x === 400 && event.y === 225));
  assert.equal(attached, false);
  const before = events.length;
  await assert.rejects(clickRenderer(win, { x: 1600, y: 1 }), /超出/);
  assert.equal(events.length, before);
});

test('destroying a renderer settles a hanging operation and removes its lifecycle listeners', async () => {
  for (const event of ['destroyed', 'render-process-gone']) {
    const contents = new EventEmitter(); contents.isDestroyed = () => false;
    const pending = withRenderer(contents, () => new Promise(() => {}));
    contents.emit(event);
    await assert.rejects(pending, /关闭|退出/);
    assert.equal(contents.listenerCount('destroyed'), 0);
    assert.equal(contents.listenerCount('render-process-gone'), 0);
  }
});
