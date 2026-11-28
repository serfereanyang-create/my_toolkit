// TypeScript, tool-reliability-metrics.test.ts, node:test, Node >=22.
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { test } from 'node:test';

// Works from tests/ and dist/tests/, without copying the runner into dist.
let root = dirname(fileURLToPath(import.meta.url));
while (!existsSync(join(root, 'scripts', 'tool-reliability.mjs'))) {
  const parent = dirname(root);
  if (parent === root) throw new Error('tool reliability runner not found');
  root = parent;
}
const { summarizeResults, assessRun, buildMatrix, runSelfTests, fixtureZip, inspectZip, inside } =
  await import(pathToFileURL(join(root, 'scripts', 'tool-reliability.mjs')).href);

const passed = (tool: string, extra: Record<string, unknown> = {}) => ({
  tool, kind: 'positive', attempted: true, status: 'passed', assertionPassed: true,
  implementationReached: true, rawResult: { ok: true, output: 'verified' }, ...extra,
});

test('reliability separates protocol/rejection passes from functional numerator', () => {
  const metrics = summarizeResults([
    passed('read_file'),
    passed('read_file'),
    passed('write_file', { status: 'tool_failed', assertionPassed: false, implementationReached: false, rawResult: { ok: false, outcome: 'blocked' } }),
    passed('fetch_url', { kind: 'expected_rejection', implementationReached: false, rawResult: { ok: false, outcome: 'blocked' } }),
    passed('__missing__', { kind: 'protocol', implementationReached: false, rawResult: { ok: false } }),
  ], ['read_file', 'write_file', 'fetch_url', 'untested']);
  assert.equal(metrics.registryToolCount, 4);
  assert.equal(metrics.positive.numerator, 2);
  assert.equal(metrics.positive.denominator, 3);
  assert.equal(metrics.positive.repeatCalls, 1);
  assert.equal(metrics.coveredToolCount, 2);
  assert.equal(metrics.verifiedToolCount, 1);
  assert.equal(metrics.actualRegistryCalls, 5);
  assert.equal(metrics.expected_rejection.numerator, 1);
  assert.equal(metrics.protocol.numerator, 1);
});

test('reliability rejects ok:true without a semantic assertion or implementation entry', () => {
  const metrics = summarizeResults([
    passed('a', { assertionPassed: false, status: 'assertion_failed' }),
    passed('b', { implementationReached: false }),
    passed('c', { rawResult: { ok: false, output: 'dependency missing' } }),
  ], ['a', 'b', 'c']);
  assert.equal(metrics.positive.numerator, 0);
  assert.equal(metrics.positive.denominator, 3);
  assert.equal(metrics.positive.failed, 3);
  assert.equal(assessRun(metrics).exitCode, 1);
});

test('reliability retains timeouts and attempted environment errors in denominator', () => {
  const metrics = summarizeResults([
    passed('a', { status: 'timeout', assertionPassed: false, rawResult: undefined }),
    passed('b', { status: 'tool_failed', assertionPassed: false, rawResult: { ok: false, output: 'not installed' } }),
    passed('c', { attempted: false, status: 'unavailable' }),
  ], ['a', 'b', 'c']);
  assert.equal(metrics.positive.denominator, 2);
  assert.equal(metrics.positive.numerator, 0);
  assert.equal(metrics.positive.notRun, 1);
  assert.equal(metrics.coveredToolCount, 2);
  assert.equal(assessRun(metrics, { minCalls: 1, minTools: 1 }).exitCode, 1);
});

test('reliability thresholds use positive calls and unique tools independently', () => {
  const records = Array.from({ length: 200 }, (_, i) => passed(`tool_${i % 50}`));
  const names = Array.from({ length: 50 }, (_, i) => `tool_${i}`);
  const metrics = summarizeResults(records, names);
  assert.equal(metrics.positive.numerator, 200);
  assert.equal(metrics.coveredToolCount, 50);
  assert.equal(metrics.positive.repeatCalls, 150);
  assert.equal(assessRun(metrics).exitCode, 0);
  assert.equal(assessRun(metrics, { buildChanged: true }).exitCode, 1);
  assert.equal(assessRun(metrics, { infrastructureErrors: ['import failed'] }).exitCode, 1);
  assert.equal(assessRun(summarizeResults(records, ['tool_0'])).exitCode, 1);
});

test('reliability empty measurement has no invented success percentage', () => {
  const metrics = summarizeResults([], []);
  assert.equal(metrics.positive.successRate, null);
  assert.equal(metrics.positive.numerator, 0);
  assert.equal(metrics.positive.denominator, 0);
  assert.equal(assessRun(metrics).exitCode, 1);
});

test('reliability matrix has explicit oracles and enough distinct positive fixtures', () => {
  const matrix = buildMatrix();
  const positives = matrix.filter((row: { kind: string }) => row.kind === 'positive');
  assert.ok(positives.length >= 200);
  assert.ok(new Set(positives.map((row: { tool: string }) => row.tool)).size >= 50);
  assert.equal(new Set(matrix.map((row: { id: string }) => row.id)).size, matrix.length);
  for (const row of matrix) assert.equal(typeof row.verify, 'function');
  assert.equal(runSelfTests().status, 'passed');
});

test('reliability Office oracle inflates members and detects content corruption', () => {
  const bytes = fixtureZip([['word/document.xml', '<w:t>Fixture 世界</w:t>']]);
  assert.equal(inspectZip(bytes).get('word/document.xml').toString(), '<w:t>Fixture 世界</w:t>');
  const bad = Buffer.from(bytes);
  bad[30 + Buffer.byteLength('word/document.xml')] ^= 1;
  assert.throws(() => inspectZip(bad), /CRC/);
  assert.throws(() => inspectZip(Buffer.from('PK not an Office container')), /directory/);
  assert.equal(inside(root, join(root, 'scripts')), true);
  assert.equal(inside(root, dirname(root)), false);
});
