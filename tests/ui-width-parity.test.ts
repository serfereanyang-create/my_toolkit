/**
 * ui-width-parity.test.ts — cross-checks the hand-written wcwidth table in
 * src/ui/width.ts against the platform's UAX #29 grapheme segmenter and pins
 * the tricky sequences the old table got wrong (skin-tone modifiers, ZWJ
 * families, regional indicators, Tangut/Hentaigana and other EAW=W ranges).
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  displayTokens,
  displayWidth,
  stripAnsi,
  takeByDisplayWidth,
  truncateToWidth,
} from '../src/ui/width.js';
import { formatGenericResultCard, formatResultCard } from '../src/ui/resultCard.js';

const segmenter = new Intl.Segmenter('en', { granularity: 'grapheme' });

function graphemes(value: string): string[] {
  return [...segmenter.segment(value)].map((part) => part.segment);
}

const ANSI = /\u001b(?:\[[0-?]*[ -/]*[@-~]|\][^\u0007]*?(?:\u0007|\u001b\\)|[@-Z\\-_])/y;

function ansiIsWellFormed(value: string): boolean {
  let index = 0;
  while (index < value.length) {
    const esc = value.indexOf('\u001b', index);
    if (esc < 0) return true;
    ANSI.lastIndex = esc;
    if (!ANSI.exec(value)) return false;
    index = ANSI.lastIndex;
  }
  return true;
}

const CLUSTER_TABLE: Array<[string, number, string]> = [
  ['👍🏽', 2, 'skin-tone modifier'],
  ['👩🏽‍💻', 2, 'skin tone inside ZWJ sequence'],
  ['🫱🏿‍🫲🏻', 2, 'two different skin tones'],
  ['☝🏽', 2, 'text-default base + modifier'],
  ['👨‍👩‍👧‍👦', 2, 'four-person ZWJ family'],
  ['❤️‍🔥', 2, 'VS16 + ZWJ'],
  ['🇨🇳', 2, 'regional indicator pair'],
  ['🇨🇳🇺🇸', 4, 'two flags = two clusters'],
  ['1️⃣', 2, 'keycap sequence'],
  ['e\u0301', 1, 'combining acute'],
  ['\u{17000}', 2, 'Tangut ideograph'],
  ['\u{18CD5}', 2, 'Khitan small script'],
  ['\u{1B002}', 2, 'Hentaigana letter'],
  ['\u{16FE0}', 2, 'Tangut iteration mark'],
  ['\u{1F260}', 2, 'U+1F260 pictograph'],
  ['\u{1F265}', 2, 'U+1F265 pictograph'],
];

test('Intl.Segmenter cluster counts and widths agree with the width table', () => {
  for (const [text, width, label] of CLUSTER_TABLE) {
    assert.equal(displayWidth(text), width, `${label}: ${JSON.stringify(text)}`);
    const clusters = graphemes(text);
    const expectedClusters = text === '🇨🇳🇺🇸' ? 2 : 1;
    assert.equal(clusters.length, expectedClusters, `${label}: cluster count`);
  }
});

test('every grapheme cluster measures 0–2 columns', () => {
  const pool = [
    'a', 'Z', '中', '語', '한', '😀', '🚀', '👍', '🏽', '👩', '👨', '👧', '👦',
    '🇨', '🇳', '\u200d', '\ufe0f', '\u0301', '\u200b', '\u{17000}', '\u{1B002}', '\u{1F260}',
  ];
  let state = 0x9e3779b9;
  const rand = () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 4294967296;
  };
  for (let caseIndex = 0; caseIndex < 800; caseIndex += 1) {
    let value = '';
    const length = Math.floor(rand() * 16);
    for (let i = 0; i < length; i += 1) value += pool[Math.floor(rand() * pool.length)]!;
    for (const cluster of graphemes(value)) {
      const width = displayWidth(cluster);
      // A degenerate run of bare skin-tone modifiers is several glyphs; the
      // ≤2 rule applies to real clusters with a base.
      const onlyModifiers = Array.from(cluster).every((character) => {
        const code = character.codePointAt(0) ?? 0;
        return code >= 0x1F3FB && code <= 0x1F3FF;
      });
      if (!onlyModifiers) {
        assert.ok(width >= 0 && width <= 2, `cluster ${JSON.stringify(cluster)} measured ${width}; case ${caseIndex}`);
      }
    }
    const total = displayTokens(value).reduce((sum, token) => sum + token.width, 0);
    assert.equal(displayWidth(value), total, `token sum mismatch; case ${caseIndex}`);
  }
});

test('nested ANSI never breaks truncation and never exceeds the budget', () => {
  const styled = '\u001b[1m\u001b[31m中文abc😀\u001b[39m\u001b[22m 👍🏽 🇨🇳\u001b[0m';
  for (let max = 0; max <= 32; max += 1) {
    const cut = takeByDisplayWidth(styled, max);
    assert.ok(displayWidth(cut) <= max, `take @${max} produced ${displayWidth(cut)} columns`);
    assert.ok(ansiIsWellFormed(cut), `take @${max} broke ANSI`);

    const truncated = truncateToWidth(styled, max, '…');
    assert.ok(displayWidth(truncated) <= Math.max(1, max), `truncate @${max} produced ${displayWidth(truncated)} columns`);
    assert.ok(ansiIsWellFormed(truncated), `truncate @${max} broke ANSI`);
  }
  assert.equal(displayWidth(styled), displayWidth(stripAnsi(styled)));
});

test('result cards stay inside 20/40-column terminals for parity edge cases', () => {
  const dataSets: Array<Parameters<typeof formatResultCard>[0]> = [
    {
      tool: 'disk_info', locale: 'zh', output: '',
      data: { disks: [{ name: '磁盘'.repeat(50), path: 'C:/', usedGb: 1, freeGb: 2, totalGb: 3 }] },
    },
    {
      tool: 'process_memory', locale: 'en', output: '',
      data: { processes: [{ name: '👨‍👩‍👧‍👦👍🏽'.repeat(20), pid: 1, memoryMb: 2 }] },
    },
    {
      tool: 'environment_info', locale: 'en', output: '',
      data: { osPlatform: 'win32', nodeVersion: 'v24.0.0', workspaceRoot: 'C:\\' + '深\\'.repeat(80) },
    },
    {
      tool: 'cache_probe', locale: 'zh', output: '',
      data: { averageHitRatePercent: 'n/a', totalLookups: 0, totalHits: 0, totalMisses: 0 },
    },
  ];
  for (const columns of [20, 40]) {
    for (const data of dataSets) {
      const card = formatResultCard({ ...data, columns });
      assert.ok(card);
      for (const line of card!.split('\n')) {
        assert.ok(displayWidth(line) <= columns, `${data.tool} @${columns}: ${displayWidth(line)} columns ${JSON.stringify(line)}`);
      }
    }
    const generic = formatGenericResultCard({
      tool: 'read_file',
      locale: 'zh',
      columns,
      output: '中文 mixed 👨‍👩‍👧‍👦 👍🏽 '.repeat(100),
    });
    for (const line of generic.split('\n')) {
      assert.ok(displayWidth(line) <= columns, `generic @${columns}: ${displayWidth(line)} columns`);
    }
  }
});
