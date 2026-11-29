'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { previewPage, retryDecision, parsePageColors } = require('../electron/preview-pages.cjs');

test('waiting and failure pages are local, inert, escaped and theme-aware', () => {
  for (const kind of ['waiting', 'retry', 'error', 'crashed', 'stopped']) {
    const url = previewPage(kind, { url: 'https://example.com/', detail: '<script>alert("x")</script>', delay: 2000, attempt: 2 });
    assert.match(url, /^data:text\/html/);
    const html = decodeURIComponent(url.split(',').slice(1).join(','));
    assert.match(html, /default-src 'none'/);
    assert.match(html, /prefers-color-scheme:dark/);
    assert.match(html, /&lt;script&gt;/);
    assert.doesNotMatch(html, /<script|https:\/\//);
  }
});

test('transient retries have a finite exponential budget and unsafe failures stop immediately', () => {
  assert.deepEqual(Array.from({ length: 5 }, (_, i) => retryDecision(-102, i, 0, false).delay), [1000, 2000, 4000, 8000, 16000]);
  assert.equal(retryDecision(-102, 5, 0, false).retry, false);
  for (const code of [-3, -105, -200, -201, -202, -20, -10, -2]) assert.equal(retryDecision(code, 0, 0, false).retry, false);
});

test('server startup wait has an independent finite budget', () => {
  assert.equal(retryDecision(-102, 5, 0, true).delay, 1000);
  assert.equal(retryDecision(-102, 5, 11, true).delay, 5000);
  assert.equal(retryDecision(-102, 0, 12, true).retry, false);
  assert.equal(retryDecision(-101, 0, 0, true).held, false);
});

test('page colors accept opaque bounded RGB values and reject malformed scripts', () => {
  const sample = patch => JSON.stringify({ top: 'rgb(12, 13, 14)', bottom: 'rgb(200, 201, 202)', body: '', w: 800, h: 600, ...patch });
  assert.deepEqual(parsePageColors(sample({})), { top: 'rgb(12, 13, 14)', bottom: 'rgb(200, 201, 202)' });
  assert.deepEqual(parsePageColors(sample({ top: 'rgba(0, 0, 0, .5)', body: 'rgb(255, 255, 255)' })), { top: 'rgb(255, 255, 255)', bottom: 'rgb(200, 201, 202)' });
  for (const bad of [null, '{}', 'null', '{broken}', 'x'.repeat(513), sample({ w: 0 }), sample({ h: 1.2 }), sample({ top: 'rgb(999,0,0)', bottom: 'url(javascript:evil)' })]) assert.equal(parsePageColors(bad), null);
});
