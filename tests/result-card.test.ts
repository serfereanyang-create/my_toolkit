import assert from 'node:assert/strict';
import { test } from 'node:test';
import { formatGenericResultCard, formatResultCard, isMetaTranslatedDone } from '../src/ui/resultCard.js';
import { displayWidth } from '../src/ui/width.js';

function assertCardFits(card: string | undefined, columns: number, label: string) {
  assert.ok(card, `${label}: card must render`);
  for (const line of card!.split('\n')) {
    assert.ok(
      displayWidth(line) <= columns,
      `${label}: row is ${displayWidth(line)} columns > ${columns}: ${JSON.stringify(line)}`,
    );
  }
}

test('formatResultCard builds disk conclusion card in Chinese', () => {
  const card = formatResultCard({
    tool: 'disk_info',
    locale: 'zh',
    output: 'name\tpath\tusedGB\tfreeGB\ttotalGB\nC:\tC:/\t224.77\t188.01\t412.79',
    data: { disks: [{ name: 'C:', path: 'C:/', usedGb: 224.77, freeGb: 188.01, totalGb: 412.79 }] },
  });
  assert.match(card ?? '', /结论：C: 磁盘还有可用空间/);
  assert.match(card ?? '', /188\.01/);
  assert.match(card ?? '', /下一步：/);
  assert.doesNotMatch(card ?? '', /Done\. I translated/);
});

test('formatResultCard builds process memory card', () => {
  const card = formatResultCard({
    tool: 'process_memory',
    locale: 'zh',
    output: 'name\tpid\tmemoryMB\nSteam\t1\t900',
    data: { processes: [{ name: 'Steam', pid: 1, memoryMb: 900 }, { name: 'Explorer', pid: 2, memoryMb: 200 }] },
  });
  assert.match(card ?? '', /结论：当前内存占用较高的进程如下/);
  assert.match(card ?? '', /Steam/);
});

test('isMetaTranslatedDone detects mock meta finals', () => {
  assert.equal(isMetaTranslatedDone('Done. I translated the natural-language request into 1 tool call(s).'), true);
  assert.equal(isMetaTranslatedDone('结论：C: 磁盘还有可用空间。'), false);
});

test('formatGenericResultCard gives beginner mode a conclusion/data/next-step shape', () => {
  const card = formatGenericResultCard({ tool: 'read_file', output: 'package contents', locale: 'zh' });
  assert.match(card, /结论：/);
  assert.match(card, /数据：package contents/);
  assert.match(card, /下一步：/);
});

test('formatResultCard builds cache probe card', () => {
  const card = formatResultCard({
    tool: 'cache_probe',
    locale: 'zh',
    output: 'Cache probe\naverage hit rate: n/a (no samples)',
    data: { averageHitRatePercent: 'n/a (no samples)', totalLookups: 0, totalHits: 0, totalMisses: 0 },
  });
  assert.match(card ?? '', /结论：暂无命中样本/);
  assert.match(card ?? '', /lookups=0/);
});

test('generic card clips a 1200-CJK paragraph at 20/40/100 columns', () => {
  const output = '中'.repeat(1200);
  for (const columns of [20, 40, 100]) {
    const card = formatGenericResultCard({ tool: 'read_file', output, locale: 'zh', columns });
    assertCardFits(card, columns, `generic CJK @${columns}`);
  }
});

test('generic card handles mixed CJK/English and emoji without overflowing', () => {
  const output = `${'混排 English 中文 '.repeat(40)}👨‍👩‍👧‍👦 👍🏽 🇨🇳 e\u0301`;
  for (const columns of [20, 40]) {
    const card = formatGenericResultCard({ tool: 'grep', output, locale: 'en', columns });
    assertCardFits(card, columns, `mixed emoji @${columns}`);
  }
});

test('generic card strips unclosed ANSI instead of leaking colour past the card', () => {
  const output = `\u001b[31m${'x'.repeat(1300)}`;
  const card = formatGenericResultCard({ tool: 'read_file', output, locale: 'en', columns: 100 });
  assert.ok(card);
  assert.doesNotMatch(card!, /\u001b/, 'card must not contain escape sequences');
  assertCardFits(card, 100, 'unclosed ANSI');
});

test('disk card keeps the name and suffix inside the terminal budget', () => {
  for (const locale of ['zh', 'en'] as const) {
    for (const columns of [20, 40, 100]) {
      const card = formatResultCard({
        tool: 'disk_info',
        locale,
        columns,
        output: '',
        data: { disks: [{ name: '磁盘'.repeat(100), path: 'C:/', usedGb: 1, freeGb: 2, totalGb: 3 }] },
      });
      assertCardFits(card, columns, `disk ${locale} @${columns}`);
    }
  }
});

test('environment card clips a 340-character workspace path on every row', () => {
  const cwd = `C:\Users\${'very-long-directory\'.repeat(20)}cli`;
  for (const columns of [20, 40, 100]) {
    const card = formatResultCard({
      tool: 'environment_info',
      locale: 'zh',
      columns,
      output: '',
      data: { osPlatform: 'win32', nodeVersion: 'v24.0.0', workspaceRoot: cwd },
    });
    assertCardFits(card, columns, `environment @${columns}`);
  }
});

test('process card clips long CJK and emoji process names', () => {
  const card = formatResultCard({
    tool: 'process_memory',
    locale: 'en',
    columns: 40,
    output: '',
    data: { processes: [
      { name: '进程'.repeat(80), pid: 1, memoryMb: 900 },
      { name: `😀👍🏽${'x'.repeat(200)}`, pid: 2, memoryMb: 300 },
    ] },
  });
  assertCardFits(card, 40, 'process names');
});

test('cache card fits a narrow terminal', () => {
  const card = formatResultCard({
    tool: 'cache_probe',
    locale: 'zh',
    columns: 20,
    output: '',
    data: { averageHitRatePercent: '99%', totalLookups: 1, totalHits: 1, totalMisses: 0 },
  });
  assertCardFits(card, 20, 'cache @20');
});
