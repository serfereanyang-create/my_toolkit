const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createUsageStore, parseEntries, summarize, summarizeHourly, localDateKey, predictCacheHitRate } = require('../electron/usage-store.cjs');

function iso(daysAgo, hour = 12) {
  const d = new Date();
  d.setDate(d.getDate() - daysAgo);
  d.setHours(hour, 0, 0, 0);
  return d.toISOString();
}

test('parseEntries skips corrupt lines and empty-usage rows', () => {
  const text = [
    JSON.stringify({ ts: iso(0), model: 'a', provider: 'anthropic', inputTokens: 10, outputTokens: 5 }),
    'not json at all',
    JSON.stringify({ ts: iso(0), model: 'b', provider: 'openai', inputTokens: 0, outputTokens: 0 }),
    JSON.stringify({ ts: 'bad-date', model: 'c', inputTokens: 3, outputTokens: 3 }),
    JSON.stringify({ ts: iso(0), model: 'd', provider: 'openai', inputTokens: 1, outputTokens: 2 }),
  ].join('\n');
  const entries = parseEntries(text);
  assert.equal(entries.length, 2);
  assert.equal(entries[0].model, 'a');
  assert.equal(entries[1].model, 'd');
});

test('summarize builds a dense per-day window and per-model daily breakdown', () => {
  const now = new Date();
  const entries = parseEntries([
    JSON.stringify({ ts: iso(0), model: 'claude-opus-4-8', provider: 'anthropic', inputTokens: 100, outputTokens: 50 }),
    JSON.stringify({ ts: iso(0), model: 'grok-4.5', provider: 'openai', inputTokens: 20, outputTokens: 10 }),
    JSON.stringify({ ts: iso(2), model: 'claude-opus-4-8', provider: 'anthropic', inputTokens: 5, outputTokens: 5 }),
  ].join('\n'));

  const summary = summarize(entries, 7, now);
  assert.equal(summary.days, 7);
  assert.equal(summary.daily.length, 7, 'dense 7-day window');
  assert.equal(summary.totals.tokens, 100 + 50 + 20 + 10 + 5 + 5);
  assert.equal(summary.totals.rounds, 3);

  // Today is the last column.
  const today = summary.daily[summary.daily.length - 1];
  assert.equal(today.date, localDateKey(now));
  assert.equal(today.total, 180);
  assert.equal(today.rounds, 2);
  assert.equal(today.byModel['claude-opus-4-8'], 150);
  assert.equal(today.byModel['grok-4.5'], 30);

  // Models sorted by total desc.
  assert.equal(summary.models[0].model, 'claude-opus-4-8');
  assert.equal(summary.models[0].total, 160);
  assert.equal(summary.models[1].model, 'grok-4.5');
});

test('summarize excludes entries older than the window', () => {
  const now = new Date();
  const entries = parseEntries([
    JSON.stringify({ ts: iso(10), model: 'old', provider: 'openai', inputTokens: 999, outputTokens: 999 }),
    JSON.stringify({ ts: iso(1), model: 'recent', provider: 'openai', inputTokens: 4, outputTokens: 4 }),
  ].join('\n'));
  const summary = summarize(entries, 7, now);
  assert.equal(summary.totals.tokens, 8);
  assert.equal(summary.models.length, 1);
  assert.equal(summary.models[0].model, 'recent');
});

test('30-day window keeps entries the 7-day window drops', () => {
  const now = new Date();
  const entries = parseEntries(
    JSON.stringify({ ts: iso(20), model: 'm', provider: 'openai', inputTokens: 7, outputTokens: 3 }),
  );
  assert.equal(summarize(entries, 7, now).totals.tokens, 0);
  assert.equal(summarize(entries, 30, now).totals.tokens, 10);
  assert.equal(summarize(entries, 30, now).daily.length, 30);
});

test('90-day window keeps entries the 30-day window drops', () => {
  const now = new Date();
  const entries = parseEntries(
    JSON.stringify({ ts: iso(60), model: 'm', provider: 'openai', inputTokens: 7, outputTokens: 3 }),
  );
  assert.equal(summarize(entries, 30, now).totals.tokens, 0);
  const summary90 = summarize(entries, 90, now);
  assert.equal(summary90.totals.tokens, 10);
  assert.equal(summary90.days, 90);
  assert.equal(summary90.daily.length, 90);
});

test('createUsageStore returns empty summary when ledger file is missing', () => {
  const missing = path.join(os.tmpdir(), `no-such-usage-${Date.now()}.jsonl`);
  const store = createUsageStore({ logPath: missing });
  const summary = store.summary(7);
  assert.equal(summary.totals.tokens, 0);
  assert.equal(summary.daily.length, 7);
  assert.deepEqual(summary.models, []);
});

test('createUsageStore reads and aggregates a real ledger file', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'usage-store-'));
  const logPath = path.join(dir, 'usage.jsonl');
  try {
    fs.writeFileSync(logPath, [
      JSON.stringify({ ts: iso(0), model: 'claude-opus-4-8', provider: 'anthropic', inputTokens: 42, outputTokens: 17 }),
      JSON.stringify({ ts: iso(1), model: 'gpt-5.5', provider: 'openai', inputTokens: 8, outputTokens: 4 }),
    ].join('\n') + '\n', 'utf8');
    const summary = createUsageStore({ logPath }).summary(7);
    assert.equal(summary.totals.tokens, 42 + 17 + 8 + 4);
    assert.equal(summary.totals.rounds, 2);
    assert.equal(summary.models.length, 2);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('predictCacheHitRate prefers local agent estimates over provider-reported fields', () => {
  const entries = parseEntries([
    JSON.stringify({ ts: iso(0), model: 'claude-opus-4-8', provider: 'anthropic', inputTokens: 100, outputTokens: 10, localCachePredictedRate: 0.8 }),
    JSON.stringify({ ts: iso(1), model: 'claude-opus-4-8', provider: 'anthropic', inputTokens: 50, outputTokens: 5, localCachePredictedRate: 0.6 }),
    JSON.stringify({ ts: iso(2), model: 'claude-opus-4-8', provider: 'anthropic', inputTokens: 50, outputTokens: 5, localCachePredictedRate: 0.4, cacheReadTokens: 0 }),
  ].join('\n'));
  const result = predictCacheHitRate(entries, 'claude-opus-4-8');
  assert.equal(result.source, 'local-estimate');
  assert.ok(result.predicted !== null);
  assert.equal(Number(result.predicted.toFixed(3)), 0.65);
});

test('predictCacheHitRate falls back to provider-reported cache when local estimates are insufficient', () => {
  const entries = parseEntries([
    JSON.stringify({ ts: iso(0), model: 'gpt-5.5', provider: 'openai', inputTokens: 100, outputTokens: 10, cacheReadTokens: 70 }),
    JSON.stringify({ ts: iso(1), model: 'gpt-5.5', provider: 'openai', inputTokens: 50, outputTokens: 5, cacheReadTokens: 25 }),
    JSON.stringify({ ts: iso(2), model: 'gpt-5.5', provider: 'openai', inputTokens: 50, outputTokens: 5, cacheReadTokens: 5 }),
  ].join('\n'));
  const result = predictCacheHitRate(entries, 'gpt-5.5');
  assert.equal(result.source, 'provider-reported');
  assert.ok(result.predicted !== null);
  // `inputTokens` is stored net of the cached part, so the denominator is
  // input + cacheRead: 100 / (200 + 100). Dividing by input alone gave 50%,
  // which is the hit rate of a shape that never occurs.
  assert.equal(Number(result.predicted.toFixed(3)), 0.333);
});

test('predictCacheHitRate weights a turn by the whole prompt it read', () => {
  const entries = parseEntries([
    // A cached megaturn and a tiny uncached one. Weighting by net input would
    // let the 10-token turn pull the prediction.
    JSON.stringify({ ts: iso(0), model: 'm', provider: 'p', inputTokens: 20000, outputTokens: 10, cacheReadTokens: 980000, localCachePredictedRate: 0.98 }),
    JSON.stringify({ ts: iso(1), model: 'm', provider: 'p', inputTokens: 10, outputTokens: 10, localCachePredictedRate: 0.0 }),
    JSON.stringify({ ts: iso(2), model: 'm', provider: 'p', inputTokens: 10, outputTokens: 10, localCachePredictedRate: 0.0 }),
  ].join('\n'));
  const result = predictCacheHitRate(entries, 'm');
  assert.equal(result.samples, 3);
  assert.ok(result.predicted > 0.9, `expected the megaturn to dominate, got ${result.predicted}`);
});

/*
 * Auto-compaction spend.
 *
 * The CLI records compaction in its own block because that call bypasses the
 * turn loop. A turn that spent nothing but a summarization therefore arrives as
 * `inputTokens: 0, outputTokens: 0` plus an `autoCompact` block. Before this,
 * parseEntries dropped exactly those rows — so the single largest request a
 * session makes (the packed full history) was invisible in the usage page.
 */
const compactLine = (overrides = {}) => JSON.stringify({
  ts: iso(0),
  model: 'gpt-5.5',
  provider: 'openai',
  inputTokens: 0,
  outputTokens: 0,
  autoCompact: { calls: 1, inputTokens: 900, outputTokens: 40, outcome: 'completed' },
  ...overrides,
});

test('a compaction-only turn is not dropped, and its tokens count', () => {
  const entries = parseEntries(compactLine());
  assert.equal(entries.length, 1);
  assert.equal(entries[0].input, 900);
  assert.equal(entries[0].output, 40);
  assert.deepEqual(entries[0].autoCompact, { calls: 1, input: 900, output: 40 });
});

test('compaction tokens are added to, not substituted for, main-loop tokens', () => {
  const entries = parseEntries(compactLine({ inputTokens: 100, outputTokens: 10 }));
  assert.equal(entries[0].input, 1000);
  assert.equal(entries[0].output, 50);
});

test('an ordinary turn carries no autoCompact field (old ledger rows unchanged)', () => {
  const entries = parseEntries(JSON.stringify({
    ts: iso(0), model: 'a', provider: 'p', inputTokens: 10, outputTokens: 5,
  }));
  assert.equal(entries[0].input, 10);
  assert.equal(entries[0].autoCompact, undefined);
});

test('an all-zero compaction block is still skipped', () => {
  // `calls: 0` means "compaction was attempted and never fired", which is not
  // spend and must not create a phantom row.
  const entries = parseEntries(JSON.stringify({
    ts: iso(0), model: 'a', provider: 'p', inputTokens: 0, outputTokens: 0,
    autoCompact: { calls: 0, inputTokens: 0, outputTokens: 0, outcome: 'failed' },
  }));
  assert.equal(entries.length, 0);
});

test('a junk autoCompact block cannot corrupt the totals', () => {
  const entries = parseEntries(JSON.stringify({
    ts: iso(0), model: 'a', provider: 'p', inputTokens: 7, outputTokens: 3,
    autoCompact: { calls: 'lots', inputTokens: -5, outputTokens: 'many' },
  }));
  assert.equal(entries.length, 1);
  assert.equal(entries[0].input, 7, 'negative / non-numeric values contribute nothing');
  assert.equal(entries[0].output, 3);
});

test('summarize includes compaction spend in the model and day totals', () => {
  const entries = parseEntries(compactLine());
  const summary = summarize(entries, 7);
  assert.equal(summary.totals.input, 900);
  assert.equal(summary.totals.output, 40);
  assert.equal(summary.totals.tokens, 940);
  const model = summary.models.find((m) => m.model === 'gpt-5.5');
  assert.ok(model, 'the model that paid for the summary is in the breakdown');
  assert.equal(model.input, 900);
});

test('randomized: parseEntries totals always equal the sum of finite non-negative parts', () => {
  // Deterministic PRNG (mulberry32) so a failure is reproducible.
  let seed = 0x1a2b3c4d;
  const random = () => {
    seed = (seed + 0x6d2b79f5) >>> 0;
    let t = seed;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const pick = () => Math.floor(random() * 5000);
  const maybeJunk = (value) => (random() < 0.15 ? -value : value);

  for (let trial = 0; trial < 200; trial++) {
    const mainIn = random() < 0.4 ? 0 : pick();
    const mainOut = random() < 0.4 ? 0 : pick();
    const hasCompact = random() < 0.5;
    const cIn = hasCompact ? maybeJunk(pick()) : 0;
    const cOut = hasCompact ? maybeJunk(pick()) : 0;
    const calls = hasCompact ? 1 + Math.floor(random() * 3) : 0;
    const row = {
      ts: iso(0), model: 'm', provider: 'p',
      inputTokens: mainIn, outputTokens: mainOut,
      ...(hasCompact ? { autoCompact: { calls, inputTokens: cIn, outputTokens: cOut, outcome: 'completed' } } : {}),
    };
    const entries = parseEntries(JSON.stringify(row));
    const expectedIn = mainIn + Math.max(0, cIn);
    const expectedOut = mainOut + Math.max(0, cOut);
    if (expectedIn === 0 && expectedOut === 0) {
      assert.equal(entries.length, 0, `trial ${trial}: an empty row must be skipped`);
      continue;
    }
    assert.equal(entries.length, 1, `trial ${trial}: real spend must be kept`);
    assert.equal(entries[0].input, expectedIn, `trial ${trial}: input`);
    assert.equal(entries[0].output, expectedOut, `trial ${trial}: output`);
  }
});

test('the summary names compaction spend in the totals, models and hourly view', () => {
  /*
   * The per-record badge says "this turn was expensive because it compacted".
   * Without the same figure on the aggregate, the only way to learn that a
   * window's spend is mostly compaction is to page through records and add them
   * up. The number is a BREAKDOWN of the total, never an addition to it — a UI
   * that added it again would double count, so that is asserted here too.
   */
  // A minute ago, not noon: the hourly window ends at the next whole hour, so
  // the fixed 12:00 in `iso` would sit outside it whenever the suite runs in
  // the morning.
  const recent = new Date(Date.now() - 60_000).toISOString();
  const entries = parseEntries([
    JSON.stringify({
      ts: recent, model: 'gpt-5.5', provider: 'openai', inputTokens: 100, outputTokens: 20,
      autoCompact: { calls: 2, inputTokens: 700, outputTokens: 30, outcome: 'completed' },
    }),
    JSON.stringify({ ts: recent, model: 'gpt-5.5', provider: 'openai', inputTokens: 60, outputTokens: 10 }),
  ].join('\n'));

  const summary = summarize(entries, 7, new Date());
  assert.equal(summary.totals.input, 860);
  assert.equal(summary.totals.tokens, 920);
  assert.deepEqual(summary.totals.autoCompact, { calls: 2, input: 700, output: 30 });
  assert.ok(summary.totals.autoCompact.input < summary.totals.input, 'it is a breakDOWN, not an extra');

  const model = summary.models.find((m) => m.model === 'gpt-5.5');
  assert.deepEqual(model.autoCompact, { calls: 2, input: 700, output: 30 });

  const hourly = summarizeHourly(entries, 24, new Date());
  assert.deepEqual(hourly.totals.autoCompact, { calls: 2, input: 700, output: 30 });
});

test('a window with no compaction omits the field rather than reporting zeros', () => {
  // `{calls: 0}` would render a "压缩" badge on every window that never
  // compacted, which reads as a permanent warning.
  const entries = parseEntries(JSON.stringify({
    ts: iso(0), model: 'a', provider: 'p', inputTokens: 10, outputTokens: 5,
  }));
  const summary = summarize(entries, 7, new Date());
  assert.equal(summary.totals.autoCompact, undefined);
});

test('compaction totals stay exact across randomized mixed windows', () => {
  let seed = 0x0badc0de;
  const random = () => {
    seed = (seed + 0x6d2b79f5) >>> 0;
    let t = seed;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  for (let trial = 0; trial < 150; trial += 1) {
    let expectedIn = 0;
    let expectedOut = 0;
    let expectedCalls = 0;
    let expectedCompactIn = 0;
    let expectedCompactOut = 0;
    const lines = [];
    const rows = 1 + Math.floor(random() * 6);
    for (let i = 0; i < rows; i += 1) {
      const mainIn = Math.floor(random() * 1000);
      const mainOut = Math.floor(random() * 1000);
      const hasCompact = random() < 0.5;
      const calls = hasCompact ? 1 + Math.floor(random() * 3) : 0;
      const cIn = hasCompact ? Math.floor(random() * 1000) : 0;
      const cOut = hasCompact ? Math.floor(random() * 1000) : 0;
      expectedIn += mainIn + cIn;
      expectedOut += mainOut + cOut;
      if (hasCompact) {
        expectedCalls += calls;
        expectedCompactIn += cIn;
        expectedCompactOut += cOut;
      }
      lines.push(JSON.stringify({
        ts: iso(0), model: 'm', provider: 'p', inputTokens: mainIn, outputTokens: mainOut,
        ...(hasCompact ? { autoCompact: { calls, inputTokens: cIn, outputTokens: cOut, outcome: 'completed' } } : {}),
      }));
    }
    const summary = summarize(parseEntries(lines.join('\n')), 7, new Date());
    assert.equal(summary.totals.input, expectedIn, `trial ${trial}: input`);
    assert.equal(summary.totals.output, expectedOut, `trial ${trial}: output`);
    if (expectedCalls === 0) {
      assert.equal(summary.totals.autoCompact, undefined, `trial ${trial}: no compaction ⇒ no field`);
    } else {
      assert.deepEqual(
        summary.totals.autoCompact,
        { calls: expectedCalls, input: expectedCompactIn, output: expectedCompactOut },
        `trial ${trial}: compaction breakdown`,
      );
    }
  }
});
