import assert from 'node:assert/strict';
import { test } from 'node:test';
import { formatGenericResultCard, formatResultCard, isMetaTranslatedDone } from '../src/ui/resultCard.js';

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
