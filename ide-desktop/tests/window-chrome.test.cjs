// JavaScript (CommonJS), window-chrome.test.cjs, Node.js built-in test runner.
'use strict';

const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');
const {
  resolveWindowMode,
  windowColors,
  fitWindowBounds,
  trafficLightPosition,
} = require('../electron/window-chrome.cjs');

test('explicit themes override the OS, and system follows it', () => {
  for (const osDark of [true, false]) {
    assert.equal(resolveWindowMode('dark', osDark), 'dark');
    assert.equal(resolveWindowMode('light', osDark), 'light');
    assert.equal(resolveWindowMode('system', osDark), osDark ? 'dark' : 'light');
  }
});

test('missing and invalid preferences default to dark even on a light OS', () => {
  for (const preference of [undefined, null, '', 'auto', 'Dark', {}, 0, NaN]) {
    assert.equal(resolveWindowMode(preference, false), 'dark');
  }
  assert.equal(resolveWindowMode(), 'dark');
  assert.equal(resolveWindowMode('system'), 'dark');
});

test('windowColors returns the current light and dark surface and ink values', () => {
  assert.deepEqual(windowColors('dark'), {
    window: '#191a1c', page: '#191a1c', sidebar: '#131416', symbolColor: '#d4d4d4',
  });
  assert.deepEqual(windowColors('light'), {
    window: '#fcfcfb', page: '#fcfcfb', sidebar: '#f3f3f1', symbolColor: '#262626',
  });
});

test('native colors match the actual src/styles.css theme declarations', () => {
  const css = readFileSync(path.join(__dirname, '../src/styles.css'), 'utf8')
    .replace(/\/\*[\s\S]*?\*\//g, '');
  const selectors = { light: ':root', dark: ":root[data-theme='dark']" };
  for (const [mode, selector] of Object.entries(selectors)) {
    const block = css.split(selector + ' {')[1]?.split('}')[0];
    assert.ok(block, `missing ${selector} theme declarations`);
    const tokens = new Map([...block.matchAll(/(--[\w-]+)\s*:\s*([^;]+);/g)]
      .map(([, name, value]) => [name, value.trim()]));
    const colors = windowColors(mode);
    assert.equal(colors.window, tokens.get('--bg-app-solid'), `${mode} window`);
    assert.equal(colors.page, tokens.get('--bg-app-solid'), `${mode} page`);
    assert.equal(colors.sidebar, tokens.get('--bg-side-solid'), `${mode} sidebar`);
    assert.equal(colors.symbolColor, tokens.get('--fg'), `${mode} symbolColor`);
  }
});

test('windowColors defaults to dark and callers cannot change future palettes', () => {
  const expected = windowColors('dark');
  for (const mode of [undefined, null, 'system', 'invalid', '__proto__']) {
    assert.deepEqual(windowColors(mode), expected);
  }
  const colors = windowColors('dark');
  colors.window = '#ffffff';
  assert.deepEqual(windowColors('dark'), expected);
  assert.notStrictEqual(windowColors('light'), windowColors('light'));
});

test('large screens preserve 1200x800 defaults and 600x400 minima', () => {
  assert.deepEqual(fitWindowBounds([{ workArea: { x: 0, y: 0, width: 1920, height: 1040 } }]), {
    width: 1200, height: 800, minWidth: 600, minHeight: 400,
  });
});

test('small usable work areas clamp both default and minimum sizes', () => {
  assert.deepEqual(fitWindowBounds([{ workArea: { width: 500, height: 300 } }]), {
    width: 500, height: 300, minWidth: 500, minHeight: 300,
  });
  assert.deepEqual(fitWindowBounds([{ width: 1000, height: 700 }]), {
    width: 1000, height: 700, minWidth: 600, minHeight: 400,
  });
});

test('workArea takes precedence over physical bounds and scale factors', () => {
  assert.deepEqual(fitWindowBounds([{
    bounds: { width: 3840, height: 2160 },
    workArea: { x: -900, y: -50, width: 900, height: 650 },
    workAreaSize: { width: 950, height: 700 },
    scaleFactor: 2,
  }]), { width: 900, height: 650, minWidth: 600, minHeight: 400 });
});

test('workAreaSize and plain logical sizes are accepted without Electron', () => {
  assert.deepEqual(fitWindowBounds([{ workAreaSize: { width: 720, height: 480 } }]), {
    width: 720, height: 480, minWidth: 600, minHeight: 400,
  });
  assert.deepEqual(fitWindowBounds([{ width: 600, height: 400 }]), {
    width: 600, height: 400, minWidth: 600, minHeight: 400,
  });
});

test('mixed displays clamp each axis independently and ignore enumeration order', () => {
  const displays = [
    { workArea: { width: 3840, height: 2100 } },
    { workArea: { x: -500, y: 0, width: 500, height: 900 } },
    { workArea: { x: 0, y: -300, width: 1600, height: 300 } },
  ];
  const expected = { width: 500, height: 300, minWidth: 500, minHeight: 300 };
  assert.deepEqual(fitWindowBounds(displays), expected);
  assert.deepEqual(fitWindowBounds(displays.toReversed()), expected);
});

test('empty or non-array display lists use sanitized defaults', () => {
  for (const displays of [undefined, null, [], {}, 'invalid']) {
    assert.deepEqual(fitWindowBounds(displays), {
      width: 1200, height: 800, minWidth: 600, minHeight: 400,
    });
  }
});

test('invalid or incomplete displays cannot collapse or poison valid dimensions', () => {
  const invalid = [
    null, undefined, {}, { bounds: { width: 500, height: 300 } },
    { width: 500, height: NaN }, { width: Infinity, height: 300 },
    { width: -500, height: 300 }, { width: 0, height: 300 },
    { width: '500', height: 300 }, { width: 0.5, height: 300 },
    { workArea: { width: NaN, height: -1 } },
  ];
  assert.deepEqual(fitWindowBounds(invalid), fitWindowBounds([]));
  assert.deepEqual(fitWindowBounds([...invalid, { width: 800, height: 500 }]), {
    width: 800, height: 500, minWidth: 600, minHeight: 400,
  });
});

test('invalid requested sizes fall back per axis instead of returning NaN or negatives', () => {
  for (const invalid of [NaN, Infinity, -Infinity, -1, 0, 0.5, '900', null, Number.MAX_VALUE]) {
    assert.deepEqual(fitWindowBounds([], { width: invalid, height: 700 }, { width: 500, height: invalid }), {
      width: 1200, height: 700, minWidth: 500, minHeight: 400,
    });
  }
  assert.deepEqual(fitWindowBounds([], null, null), fitWindowBounds([]));
  assert.deepEqual(fitWindowBounds([], {}, {}), fitWindowBounds([]));
});

test('custom minimum sizes raise undersized defaults, then respect screen limits', () => {
  const defaults = { width: 300, height: 200 };
  const minimum = { width: 700, height: 500 };
  assert.deepEqual(fitWindowBounds([], defaults, minimum), {
    width: 700, height: 500, minWidth: 700, minHeight: 500,
  });
  assert.deepEqual(fitWindowBounds([{ width: 650, height: 450 }], defaults, minimum), {
    width: 650, height: 450, minWidth: 650, minHeight: 450,
  });
});

test('fractional logical dimensions round down to fit and one-pixel screens stay positive', () => {
  assert.deepEqual(fitWindowBounds(
    [{ width: 999.9, height: 699.9 }],
    { width: 999.8, height: 700.2 },
    { width: 599.9, height: 399.9 },
  ), { width: 999, height: 699, minWidth: 599, minHeight: 399 });
  assert.deepEqual(fitWindowBounds([{ width: 1, height: 1 }]), {
    width: 1, height: 1, minWidth: 1, minHeight: 1,
  });
});

test('fitWindowBounds accepts frozen inputs and returns independent results', () => {
  const displays = Object.freeze([
    Object.freeze({ workArea: Object.freeze({ x: -900, width: 900, height: 650 }) }),
  ]);
  const defaults = Object.freeze({ width: 1200, height: 800 });
  const minimum = Object.freeze({ width: 600, height: 400 });
  const expected = { width: 900, height: 650, minWidth: 600, minHeight: 400 };
  const result = fitWindowBounds(displays, defaults, minimum);
  assert.deepEqual(result, expected);
  result.width = 1;
  assert.deepEqual(fitWindowBounds(displays, defaults, minimum), expected);
});

test('traffic lights round the 16.5 baseline to 17 and compensate both axes', () => {
  assert.deepEqual(trafficLightPosition(), { x: 17, y: 17 });
  assert.deepEqual(trafficLightPosition(24, 2), { x: 39, y: 39 });
  assert.deepEqual(trafficLightPosition(24, 0.5), { x: 5, y: 5 });
  assert.deepEqual(trafficLightPosition(24, 1.25), { x: 22, y: 22 });
  assert.deepEqual(trafficLightPosition(32, 2), { x: 39, y: 55 });
});

test('title row center clamps at 16 and 32 while preserving fractional centers', () => {
  assert.deepEqual(trafficLightPosition(16), { x: 17, y: 9 });
  assert.deepEqual(trafficLightPosition(32), { x: 17, y: 25 });
  assert.deepEqual(trafficLightPosition(-100), { x: 17, y: 9 });
  assert.deepEqual(trafficLightPosition(100), { x: 17, y: 25 });
  assert.deepEqual(trafficLightPosition(24.5), { x: 17, y: 17 });
  assert.deepEqual(trafficLightPosition(24.5, 2), { x: 39, y: 40 });
});

test('invalid centers use 24 and invalid or overflowing zoom uses 1', () => {
  for (const center of [NaN, Infinity, -Infinity, null, '24', {}]) {
    assert.deepEqual(trafficLightPosition(center, 2), { x: 39, y: 39 });
  }
  for (const zoom of [NaN, Infinity, -Infinity, -1, 0, null, '2', Number.MAX_VALUE]) {
    assert.deepEqual(trafficLightPosition(32, zoom), { x: 17, y: 25 });
  }
});

test('tiny zoom clamps compensated positions to zero instead of negative coordinates', () => {
  assert.deepEqual(trafficLightPosition(16, 0.1), { x: 0, y: 0 });
  assert.deepEqual(trafficLightPosition(16, 0.3), { x: 1, y: 0 });
  assert.deepEqual(trafficLightPosition(32, Number.MIN_VALUE), { x: 0, y: 0 });
});
