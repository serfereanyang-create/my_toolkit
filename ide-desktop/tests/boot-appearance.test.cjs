'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const path = require('node:path');
const script = fs.readFileSync(path.join(__dirname, '../resources/boot-appearance.js'), 'utf8');
function boot(host, cached = '{}', systemDark = false) {
  const style = {};
  const root = { dataset: {}, style: { setProperty: (key, value) => { style[key] = value; } } };
  vm.runInNewContext(script, { window: { zcodeDesktop: { bootAppearance: host } }, document: { documentElement: root },
    localStorage: { getItem: () => cached }, matchMedia: () => ({ matches: systemDark }) });
  return { ...root.dataset, ...style };
}
test('host appearance wins over a stale browser cache before React starts', () => {
  assert.deepEqual(boot({ theme: 'light', sidebarWidth: 328, uiDensity: 'compact', uiFontSize: 18 }, '{"theme":"dark"}'),
    { theme: 'light', density: 'compact', '--boot-sidebar-width': '328px', '--fs-base': '18px' });
});
test('system bootstrap uses native resolution and missing preferences default dark', () => {
  assert.equal(boot({ theme: 'system', resolvedTheme: 'dark' }).theme, 'dark');
  assert.equal(boot(null, 'invalid').theme, 'dark');
  assert.equal(boot(null, '{"theme":"system"}', true).theme, 'dark');
});
test('invalid bootstrap values stay within sidebar and font bounds', () => {
  const result = boot({ theme: 'other', sidebarWidth: 10000, uiFontSize: -3 });
  assert.equal(result['--boot-sidebar-width'], '480px');
  assert.equal(result['--fs-base'], '12px');
  assert.equal(result.density, 'comfortable');
});
test('startup script is external and keeps the existing self-only script policy', () => {
  const index = fs.readFileSync(path.join(__dirname, '../index.html'), 'utf8');
  assert.match(index, /<script src="\.\/boot-appearance\.js"><\/script>/);
  assert.doesNotMatch(index, /<script\s*>/);
  const vite = fs.readFileSync(path.join(__dirname, '../vite.config.ts'), 'utf8');
  assert.match(vite, /"script-src 'self'"/);
});
