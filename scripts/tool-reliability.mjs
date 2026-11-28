#!/usr/bin/env node
// JavaScript ESM, tool-reliability.mjs, Node >=22, offline CLI registry measurement.
import assert from 'node:assert/strict';
import { fork, execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { appendFileSync, existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, readdir, stat, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { inflateRawSync } from 'node:zlib';

const SELF = fileURLToPath(import.meta.url);
const REPO = resolve(dirname(SELF), '..');
const REPORT_ROOT = join(REPO, 'out', 'autonomy-reliability-review');
const exec = promisify(execFile);
const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');
const errorText = (error) => error instanceof Error ? `${error.name}: ${error.message}` : String(error);
const json = (value) => JSON.stringify(value, (_key, item) => typeof item === 'bigint' ? `${item}n` : item);

export function inside(root, target) {
  const rel = relative(resolve(root), resolve(target));
  return rel === '' || (!isAbsolute(rel) && rel !== '..' && !rel.startsWith(`..${sep}`));
}

export function summarizeResults(records, registryNames) {
  const names = new Set(registryNames);
  const summary = {};
  for (const kind of ['positive', 'protocol', 'expected_rejection']) {
    const all = records.filter((r) => r.kind === kind);
    const calls = all.filter((r) => r.attempted === true);
    // A correct negative result is never a functional success. A positive
    // requires BOTH implementation entry and a completed semantic assertion.
    const passed = calls.filter((r) => r.status === 'passed' && r.assertionPassed === true
      && (kind !== 'positive' || (r.implementationReached === true && r.rawResult?.ok === true)));
    const tools = [...new Set(calls.map((r) => r.tool).filter((n) => names.has(n)))].sort();
    summary[kind] = {
      planned: all.length, numerator: passed.length, denominator: calls.length,
      failed: calls.length - passed.length, notRun: all.length - calls.length,
      successRate: calls.length ? passed.length / calls.length : null,
      uniqueTools: tools.length, tools,
      repeatCalls: calls.length - new Set(calls.map((r) => r.tool)).size,
      uniqueFixtures: new Set(calls.map((r) => r.caseId ?? r.tool)).size,
      repeatFixtureCalls: calls.length - new Set(calls.map((r) => r.caseId ?? r.tool)).size,
      implementationCalls: calls.filter((r) => r.implementationReached === true).length,
    };
  }
  const verifiedTools = [...new Set(records.filter((r) => r.kind === 'positive' && r.attempted
    && r.status === 'passed' && r.assertionPassed && r.implementationReached && r.rawResult?.ok === true)
    .map((r) => r.tool).filter((n) => names.has(n)))].sort();
  return {
    registryToolCount: names.size,
    coveredToolCount: summary.positive.uniqueTools,
    verifiedToolCount: verifiedTools.length,
    verifiedTools,
    actualRegistryCalls: records.filter((r) => r.attempted).length,
    ...summary,
  };
}

export function assessRun(metrics, { minCalls = 200, minTools = 50, infrastructureErrors = [], buildChanged = false } = {}) {
  const reasons = [];
  if (metrics.positive.failed) reasons.push(`${metrics.positive.failed} positive calls failed`);
  if (metrics.positive.notRun) reasons.push(`${metrics.positive.notRun} positive fixtures not run`);
  if (metrics.protocol.failed || metrics.expected_rejection.failed) reasons.push('protocol or rejection assertion failed');
  if (metrics.protocol.notRun || metrics.expected_rejection.notRun) reasons.push('protocol or rejection fixture not run');
  if (metrics.positive.denominator < minCalls) reasons.push(`positive calls ${metrics.positive.denominator} < ${minCalls}`);
  if (metrics.coveredToolCount < minTools) reasons.push(`covered tools ${metrics.coveredToolCount} < ${minTools}`);
  if (buildChanged) reasons.push('compiled JavaScript changed during measurement');
  if (infrastructureErrors.length) reasons.push('runner infrastructure errors');
  return { exitCode: reasons.length ? 1 : 0, reasons };
}

function crc32(buffer) {
  let crc = 0xffffffff;
  for (const byte of buffer) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit += 1) crc = (crc >>> 1) ^ ((crc & 1) ? 0xedb88320 : 0);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

// Independent stored-ZIP fixture encoder; never calls a product tool in setup.
export function fixtureZip(entries) {
  const locals = [], central = [];
  let offset = 0;
  for (const [name, content] of entries) {
    const key = Buffer.from(name), body = Buffer.from(content), crc = crc32(body);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50); local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x800, 6); local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(body.length, 18); local.writeUInt32LE(body.length, 22); local.writeUInt16LE(key.length, 26);
    locals.push(local, key, body);
    const dir = Buffer.alloc(46);
    dir.writeUInt32LE(0x02014b50); dir.writeUInt16LE(20, 4); dir.writeUInt16LE(20, 6);
    dir.writeUInt16LE(0x800, 8); dir.writeUInt32LE(crc, 16);
    dir.writeUInt32LE(body.length, 20); dir.writeUInt32LE(body.length, 24);
    dir.writeUInt16LE(key.length, 28); dir.writeUInt32LE(offset, 42);
    central.push(dir, key); offset += local.length + key.length + body.length;
  }
  const directory = Buffer.concat(central), end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50); end.writeUInt16LE(entries.length, 8); end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(directory.length, 12); end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, directory, end]);
}

export function inspectZip(bytes) {
  let end = -1;
  for (let i = bytes.length - 22; i >= Math.max(0, bytes.length - 65557); i -= 1) {
    if (bytes.readUInt32LE(i) === 0x06054b50 && i + 22 + bytes.readUInt16LE(i + 20) === bytes.length) { end = i; break; }
  }
  assert.ok(end >= 0, 'ZIP end directory missing');
  const count = bytes.readUInt16LE(end + 10), directorySize = bytes.readUInt32LE(end + 12);
  let cursor = bytes.readUInt32LE(end + 16);
  const directoryEnd = cursor + directorySize, members = new Map();
  assert.ok(directoryEnd <= end, 'ZIP central directory exceeds container');
  for (let i = 0; i < count; i += 1) {
    assert.equal(bytes.readUInt32LE(cursor), 0x02014b50, 'central member signature');
    const method = bytes.readUInt16LE(cursor + 10), crc = bytes.readUInt32LE(cursor + 16);
    const compressed = bytes.readUInt32LE(cursor + 20), size = bytes.readUInt32LE(cursor + 24);
    const nameLength = bytes.readUInt16LE(cursor + 28), extra = bytes.readUInt16LE(cursor + 30), comment = bytes.readUInt16LE(cursor + 32);
    const local = bytes.readUInt32LE(cursor + 42), name = bytes.toString('utf8', cursor + 46, cursor + 46 + nameLength);
    assert.equal(bytes.readUInt32LE(local), 0x04034b50, `local signature: ${name}`);
    assert.ok(method === 0 || method === 8, `unsupported compression: ${method}`);
    const start = local + 30 + bytes.readUInt16LE(local + 26) + bytes.readUInt16LE(local + 28);
    assert.ok(start + compressed <= bytes.length, `truncated member: ${name}`);
    const raw = bytes.subarray(start, start + compressed);
    const content = method === 8 ? inflateRawSync(raw, { maxOutputLength: 16 * 1024 * 1024 }) : raw;
    assert.equal(content.length, size, `size: ${name}`);
    assert.equal(crc32(content), crc, `CRC: ${name}`);
    assert.ok(!members.has(name), `duplicate member: ${name}`);
    members.set(name, content); cursor += 46 + nameLength + extra + comment;
  }
  assert.equal(cursor, directoryEnd, 'central directory length');
  return members;
}

const exact = (expected) => Object.assign((r) => assert.equal(r.output, String(expected)), { oracle: `output === ${json(expected)}` });
const data = (expected) => Object.assign((r) => { for (const [key, value] of Object.entries(expected)) assert.deepEqual(r.data?.[key], value, `data.${key}`); }, { oracle: `data contains ${json(expected)}` });
const matches = (pattern) => Object.assign((r) => assert.match(r.output, pattern), { oracle: `output matches ${pattern}` });
const outputJson = (expected) => Object.assign((r) => assert.deepEqual(JSON.parse(r.output), expected), { oracle: `JSON output equals ${json(expected)}` });
const absent = async (path) => assert.equal(await stat(path).then(() => false, (e) => { if (e.code === 'ENOENT') return true; throw e; }), true, `${path} must be absent`);
const positive = (group, tool, input, verify, extra = {}) => ({ id: `${group}/${tool}`, group, tool, kind: 'positive', input, verify, ...extra });

// Each row has an explicit semantic oracle. Inputs never derive from live data.
export function buildMatrix() {
  const rows = [];
  const add = (group, tool, input, verify, extra) => rows.push(positive(group, tool, input, verify, extra));
  for (const [tool, input, expected] of [
    ['trim_text', { text: '  世界  ' }, '世界'],
    ['strip_empty_lines', { text: 'a\n \n\nb' }, 'a\nb'],
    ['dedupe_lines', { text: 'a\nb\na' }, 'a\nb'],
    ['filter_lines', { text: 'Error one\nok\nERROR two', query: 'error' }, 'Error one\nERROR two'],
    ['text_slice', { text: 'abcdef', start: 1, end: 4 }, 'bcd'],
    ['extract_between', { text: '[one][two]', startMarker: '[', endMarker: ']', occurrence: 2 }, 'two'],
    ['text_case', { text: 'Hello World', mode: 'snake' }, 'hello_world'],
    ['reverse_text', { text: 'a😀世', mode: 'chars' }, '世😀a'],
    ['split_text', { text: 'a,b,c', separator: ',' }, 'a\nb\nc'],
    ['join_text', { items: ['a', '世', 'c'], separator: '|' }, 'a|世|c'],
    ['text_frequency', { text: 'a a b', mode: 'word' }, '2\ta\n1\tb'],
    ['line_prefix', { text: 'a\nb', prefix: '> ' }, '> a\n> b'],
    ['line_suffix', { text: 'a\nb', suffix: ';' }, 'a;\nb;'],
    ['text_contains', { text: 'Hello', needle: 'ELL' }, 'true'],
    ['text_starts_with', { text: 'Hello', prefix: 'he' }, 'true'],
    ['text_ends_with', { text: 'Hello', suffix: 'LO' }, 'true'],
    ['text_repeat', { text: 'ha', count: 3, separator: '-' }, 'ha-ha-ha'],
    ['text_truncate', { text: 'abcdef', maxChars: 5, ellipsis: '..' }, 'abc..'],
    ['text_index_of', { text: 'banana', needle: 'an' }, '1'],
    ['char_at', { text: 'hello', index: 1 }, 'e'],
    ['common_prefix_text', { left: 'foobar', right: 'foobaz' }, 'fooba'],
    ['common_suffix_text', { left: 'foo.txt', right: 'bar.txt' }, '.txt'],
    ['line_numbers', { text: 'a\nb', start: 3 }, '3\ta\n4\tb'],
    ['line_lengths', { text: 'aa\nb' }, '1\t2\n2\t1'],
    ['longest_line', { text: 'a\nlong\nbb' }, 'long'],
    ['shortest_line', { text: '\nlong\nx', skipEmpty: true }, 'x'],
    ['first_nonempty_line', { text: '\n \na\nb' }, 'a'],
    ['last_nonempty_line', { text: 'a\nb\n \n' }, 'b'],
    ['count_substring', { text: 'banana', needle: 'ana', overlap: true }, '2'],
    ['text_equals', { left: 'a', right: 'A' }, 'true'],
    ['text_compare', { left: 'a', right: 'b' }, '-1'],
    ['text_pad', { text: '7', width: 3, side: 'start', fill: '0' }, '007'],
    ['text_wrap', { text: 'abcdef', width: 2 }, 'ab\ncd\nef'],
    ['text_unwrap', { text: ' a\n b\n\nc ' }, 'a b c'],
    ['text_remove_prefix', { text: 'prefix-value', prefix: 'prefix-' }, 'value'],
    ['text_remove_suffix', { text: 'file.txt', suffix: '.txt' }, 'file'],
    ['nth_line', { text: 'a\nb\nc', index: 2 }, 'b'],
    ['take_lines', { text: 'a\nb\nc', count: 2 }, 'a\nb'],
    ['drop_lines', { text: 'a\nb\nc', count: 2 }, 'c'],
    ['line_contains', { text: 'keep one\nskip\nkeep two', needle: 'keep' }, 'keep one\nkeep two'],
    ['text_slugify', { text: 'Hello, World!' }, 'hello-world'],
    ['text_surround', { text: 'name', before: '[', after: ']' }, '[name]'],
    ['text_repeat_lines', { text: 'a\nb', count: 2 }, 'a\na\nb\nb'],
    ['text_length', { text: '世界', mode: 'bytes' }, '6'],
    ['text_is_empty', { text: ' \n ', trim: true }, 'true'],
    ['sort_lines', { text: '3\n1\n3\n2', numeric: true, unique: true }, '1\n2\n3'],
    ['replace_text', { text: 'a1b2', search: '[0-9]', replace: '#', regex: true }, 'a#b#'],
    ['extract_matches', { text: 'x12 y34', pattern: '\\d+' }, '12\n34'],
  ]) add('text', tool, input, exact(expected));
  add('text', 'word_count', { text: 'one two\nthree' }, data({ words: 3, lines: 2 }));
  add('text', 'head_tail', { path: 'fixtures/lines.txt', mode: 'tail', lines: 2 }, exact('beta\ngamma'));

  for (const [tool, input, expected] of [
    ['number_sum', { numbers: [1, 2, -3, 4] }, '4'],
    ['number_average', { numbers: [2, 4, 9] }, '5'],
    ['number_median', { numbers: [7, 1, 3, 5] }, '4'],
    ['round_number', { value: 3.14159, digits: 2 }, '3.14'],
    ['clamp_number', { value: 15, min: 0, max: 10 }, '10'],
    ['percentage_of', { part: 1, whole: 4, digits: 1 }, '25.0%'],
    ['sequence_generate', { start: 5, end: 1, step: -2 }, '5\n3\n1'],
    ['base_convert', { value: 'ff', fromBase: 16, toBase: 2 }, '11111111'],
    ['parse_byte_size', { text: '1.5KB' }, '1536'],
    ['number_abs', { value: -7 }, '7'],
    ['number_sign', { value: -7 }, '-1'],
    ['number_compare', { left: 2, right: 3 }, 'less'],
    ['number_sort', { numbers: [3, 1, 2, 1], unique: true }, '1\n2\n3'],
    ['number_unique', { numbers: [3, 1, 3, 2] }, '3\n1\n2'],
    ['number_product', { numbers: [2, 3, 4] }, '24'],
    ['percentage_change', { from: 100, to: 125, digits: 1 }, '25.0%'],
    ['byte_size_format', { bytes: 1536 }, '1.5 KB'],
    ['duration_parse', { text: '1h 30m' }, '5400000'],
    ['number_range_check', { value: 10, min: 10, max: 0 }, 'true'],
    ['number_scale', { value: 5, fromMin: 0, fromMax: 10, toMin: 0, toMax: 100 }, '50'],
    ['number_modulo', { left: 10, right: 3 }, '1'],
    ['number_cumsum', { numbers: [1, 2, 3] }, '1\n3\n6'],
    ['number_percentile', { numbers: [0, 10, 20, 30], p: 50 }, '15'],
    ['linear_interpolate', { x: 5, x0: 0, y0: 0, x1: 10, y1: 100 }, '50'],
    ['calculate', { expression: '(2 + 3) * 4 - 6 / 2' }, '17'],
  ]) add('number', tool, input, exact(expected));
  add('number', 'number_min_max', { numbers: [5, 1, 9] }, data({ min: 1, max: 9 }));
  add('number', 'number_stats', { numbers: [1, 2, 3, 4] }, data({ count: 4, sum: 10, avg: 2.5, median: 2.5, min: 1, max: 4, range: 3 }));
  add('number', 'number_histogram', { numbers: [1, 2, 3, 4], bins: 2 }, data({ min: 1, max: 4, counts: [2, 2] }));
  add('number', 'format_duration', { seconds: 3661 }, (r) => { assert.match(r.output, /1h/); assert.match(r.output, /1m/); assert.match(r.output, /1s/); assert.equal(r.data.ms, 3661000); });
  add('number', 'ratio_simplify', { left: 12, right: 18 }, exact('2:3'));
  add('date', 'date_diff', { from: '2024-02-28T00:00:00Z', to: '2024-03-01T00:00:00Z' }, data({ ms: 172800000, days: 2, hours: 48, minutes: 2880 }));
  add('date', 'current_datetime', { timezone: 'UTC' }, (r, _s, timing) => {
    const ms = Date.parse(r.data.iso); assert.ok(ms >= timing.wallStart && ms <= timing.wallEnd);
    assert.equal(r.data.unix, Math.floor(ms / 1000)); assert.ok(r.output.includes(r.data.iso));
    assert.equal(r.data.local, new Date(ms).toLocaleString('sv-SE', { timeZone: 'UTC' }));
  });

  for (const [tool, input, expected] of [
    ['list_unique', { items: ['a', { x: 1 }, 'a', { x: 1 }] }, ['a', { x: 1 }]],
    ['list_sort', { items: [10, 2, 1], numeric: true }, [1, 2, 10]],
    ['list_reverse', { items: [1, 2, 3] }, [3, 2, 1]],
    ['list_slice', { items: [1, 2, 3, 4], start: 1, end: 3 }, [2, 3]],
    ['list_chunk', { items: [1, 2, 3], size: 2 }, [[1, 2], [3]]],
    ['list_union', { left: [1, 2], right: [2, 3] }, [1, 2, 3]],
    ['list_intersect', { left: [1, 2, 3], right: [2, 4] }, [2]],
    ['list_diff', { left: [1, 2, 3], right: [2] }, [1, 3]],
    ['list_flatten', { items: [1, [2, [3]]], depth: 2 }, [1, 2, 3]],
    ['list_zip_pairs', { left: [1, 2], right: ['a', 'b'] }, [[1, 'a'], [2, 'b']]],
  ]) add('list', tool, input, outputJson(expected));
  add('list', 'list_count', { items: [1, 'x', {}] }, exact(3));
  add('list', 'list_contains', { items: [{ x: 1 }, 2], value: { x: 1 } }, exact('true'));
  add('list', 'list_frequency', { items: ['a', 'b', 'a'] }, data({ ranked: [{ value: 'a', count: 2 }, { value: 'b', count: 1 }] }));
  add('list', 'list_join', { items: ['a', 2], separator: '|' }, exact('a|2'));
  add('list', 'list_index_of', { items: ['a', 'b', 'a'], value: 'a', last: true }, exact(2));

  add('encoding', 'base64_encode', { text: 'héllo 世界' }, exact('aMOpbGxvIOS4lueVjA=='));
  add('encoding', 'base64_decode', { data: 'aMOpbGxvIOS4lueVjA==' }, exact('héllo 世界'));
  add('encoding', 'hash_text', { text: 'abc', algorithm: 'sha256' }, exact('ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad'));
  add('encoding', 'url_encode', { text: 'a b&c' }, exact('a%20b%26c'));
  add('encoding', 'url_decode', { text: 'a%20b%26c' }, exact('a b&c'));
  add('encoding', 'uuid_generate', { count: 3 }, (r) => {
    assert.equal(r.data.ids.length, 3); assert.equal(new Set(r.data.ids).size, 3);
    for (const id of r.data.ids) assert.match(id, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  });

  for (const [tool, input, expected] of [
    ['path_join', { parts: ['src', 'sub', '..', 'app.ts'] }, join('src', 'app.ts')],
    ['path_relative', { from: 'src', to: join('src', 'sub', 'app.ts') }, join('sub', 'app.ts')],
    ['path_dirname', { path: join('src', 'sub', 'app.ts') }, join('src', 'sub')],
    ['path_basename', { path: join('src', 'app.ts'), suffix: '.ts' }, 'app'],
    ['path_extname', { path: 'archive.tar.gz' }, '.gz'],
    ['path_is_absolute', { path: 'src/app.ts' }, 'false'],
    ['path_change_ext', { path: join('src', 'app.ts'), ext: '.js' }, join('src', 'app.js')],
    ['path_depth', { path: join('src', 'sub', 'app.ts') }, '3'],
    ['path_common_prefix', { paths: ['src/a.ts', 'src/b.ts'] }, 'src/'],
    ['path_matches_glob', { path: join('src', 'app.test.ts'), pattern: '*.test.ts' }, 'true'],
    ['path_compare', { left: join('src', '..', 'src', 'app.ts'), right: join('src', 'app.ts') }, 'equal'],
    ['path_stem', { path: 'report.final.pdf' }, 'report.final'],
    ['path_parent', { path: join('src', 'sub', 'app.ts') }, join('src', 'sub')],
  ]) add('path', tool, input, exact(expected));
  add('path', 'path_normalize', { path: 'src/../fixtures/lines.txt' }, (r, s) => assert.equal(r.output, join(s.root, 'fixtures', 'lines.txt')));
  add('path', 'path_parts', { path: join('src', 'app.ts') }, data({ dirname: 'src', basename: 'app.ts', stem: 'app', extname: '.ts' }));
  add('path', 'path_ancestors', { path: join('src', 'sub', 'app.ts'), maxDepth: 2 }, data({ ancestors: [join('src', 'sub'), 'src'] }));
  add('path', 'path_exists', { path: 'fixtures/lines.txt' }, data({ exists: true }));
  add('path', 'list_dirs', { path: 'fixtures', recursive: true }, (r) => assert.deepEqual([...r.data.dirs].sort(), ['empty', 'nested']));
  add('path', 'recent_files', { path: 'fixtures', maxResults: 100 }, (r) => {
    assert.ok(r.data.files.some((f) => f.path === 'fixtures/lines.txt'));
    for (let i = 1; i < r.data.files.length; i += 1) assert.ok(r.data.files[i - 1].mtime >= r.data.files[i].mtime);
  });
  add('path', 'largest_files', { path: 'fixtures', maxResults: 100 }, (r) => {
    assert.ok(r.data.files.some((f) => f.path === 'fixtures/document.docx'));
    for (let i = 1; i < r.data.files.length; i += 1) assert.ok(r.data.files[i - 1].size >= r.data.files[i].size);
  });
  add('path', 'directory_summary', { path: 'fixtures' }, async (r, s) => {
    const entries = await fixtureFiles(join(s.root, 'fixtures'));
    assert.equal(r.data.fileCount, entries.length);
    assert.equal(r.data.totalBytes, (await Promise.all(entries.map((p) => stat(p)))).reduce((a, b) => a + b.size, 0));
  });
  add('path', 'file_extensions_in_dir', { path: 'fixtures' }, (r) => assert.equal(r.data.byExtension['.txt'], 4));
  add('path', 'empty_dirs', { path: 'fixtures' }, (r) => { assert.equal(r.data.count, 1); assert.ok(r.output.includes('empty')); });
  add('path', 'sibling_files', { path: 'fixtures/lines.txt' }, (r) => { assert.ok(r.data.siblings.includes('other.txt')); assert.ok(r.data.siblings.includes('data.json')); });
  add('path', 'duplicate_filenames', { path: 'fixtures' }, (r) => { assert.equal(r.data.count, 1); assert.match(r.output, /copy\.txt/); });
  add('path', 'hidden_files', { path: 'fixtures' }, (r) => { assert.equal(r.data.count, 1); assert.match(r.output, /\.hidden/); });
  add('path', 'directory_depth_summary', { path: 'fixtures' }, (r) => { assert.equal(r.data.byDepth['2'], 1); assert.ok(r.data.byDepth['1'] >= 10); });
  add('path', 'nearest_ancestor_with', { path: 'fixtures/nested/copy.txt', targetName: 'data.json' }, (r, s) => assert.equal(r.output, join(s.root, 'fixtures', 'data.json')));

  add('files', 'project_status', {}, (r, s) => { assert.equal(r.data.workspaceRoot, s.root); assert.equal(r.data.node, process.version); });
  add('files', 'list_files', { path: 'fixtures', maxFiles: 100 }, (r) => assert.ok(r.data.files.some((p) => p.replaceAll('\\', '/').endsWith('lines.txt'))));
  add('files', 'read_file', { path: 'fixtures/lines.txt' }, exact('alpha\nbeta\ngamma'));
  add('files', 'write_file', { path: 'output/含 空格.txt', content: 'written 世界\n' }, async (_r, s) => assert.equal(await readFile(join(s.root, 'output', '含 空格.txt'), 'utf8'), 'written 世界\n'));
  add('files', 'append_file', { path: 'output/append.txt', content: 'after' }, async (_r, s) => assert.equal(await readFile(join(s.root, 'output', 'append.txt'), 'utf8'), 'beforeafter'), { before: (s) => put(s.root, 'output/append.txt', 'before') });
  add('files', 'edit_lines', { path: 'output/edit.txt', start: 2, end: 2, mode: 'replace', text: 'X' }, async (_r, s) => assert.equal(await readFile(join(s.root, 'output', 'edit.txt'), 'utf8'), 'a\nX\nc'), { before: (s) => put(s.root, 'output/edit.txt', 'a\nb\nc') });
  add('files', 'apply_patch', { path: 'output/patch.txt', oldText: 'before', newText: 'after' }, async (_r, s) => assert.equal(await readFile(join(s.root, 'output', 'patch.txt'), 'utf8'), 'a after b'), { before: (s) => put(s.root, 'output/patch.txt', 'a before b') });
  add('files', 'make_dir', { path: 'output/new/deep' }, async (_r, s) => assert.ok((await stat(join(s.root, 'output', 'new', 'deep'))).isDirectory()));
  add('files', 'copy_file', { from: 'fixtures/lines.txt', to: 'output/copied.txt' }, async (_r, s) => assert.equal(await readFile(join(s.root, 'output', 'copied.txt'), 'utf8'), 'alpha\nbeta\ngamma'));
  add('files', 'rename_file', { from: 'output/old.txt', to: 'output/renamed.txt' }, async (_r, s) => { await absent(join(s.root, 'output', 'old.txt')); assert.equal(await readFile(join(s.root, 'output', 'renamed.txt'), 'utf8'), 'rename-me'); }, { before: (s) => put(s.root, 'output/old.txt', 'rename-me') });
  add('files', 'delete_path', { path: 'output/delete-me' }, async (_r, s) => absent(join(s.root, 'output', 'delete-me')), { before: (s) => put(s.root, 'output/delete-me/child.txt', 'delete only this fixture') });
  add('files', 'file_info', { path: 'fixtures/lines.txt' }, data({ kind: 'file', bytes: 16 }));
  add('files', 'find_files', { path: 'fixtures', pattern: '*.txt' }, (r) => { assert.equal(r.data.count, 4); assert.match(r.output, /lines\.txt/); });
  add('files', 'count_files', { path: 'fixtures' }, async (r, s) => { assert.equal(r.data.total, (await fixtureFiles(join(s.root, 'fixtures'))).length); assert.equal(r.data.byExtension['.txt'], 4); });
  add('files', 'search_text', { path: 'fixtures', query: 'beta', maxMatches: 20 }, (r) => { assert.match(r.output, /lines\.txt:2/); assert.match(r.output, /beta/); });
  add('files', 'filename_search', { path: 'fixtures', query: 'lines', maxResults: 20 }, (r) => { assert.equal(r.data.count, 1); assert.match(r.output, /lines\.txt/); });
  add('files', 'glob_files', { path: 'fixtures', pattern: '**/*.txt', maxResults: 20 }, (r) => { assert.equal(r.data.matches, 4); assert.match(r.output, /lines\.txt/); });
  add('files', 'read_many_files', { paths: ['fixtures/lines.txt', 'fixtures/data.json'] }, (r) => { assert.equal(r.data.ok, 2); assert.match(r.output, /alpha/); assert.match(r.output, /active/); });
  add('files', 'read_lines', { path: 'fixtures/lines.txt', start: 2, end: 2 }, (r) => { assert.match(r.output, /beta/); assert.doesNotMatch(r.output, /alpha|gamma/); assert.equal(r.data.returned, 1); });
  add('files', 'diff_files', { left: 'fixtures/lines.txt', right: 'fixtures/other.txt' }, (r) => { assert.match(r.output, /^-[ \t]+beta$/m); assert.match(r.output, /^\+[ \t]+CHANGED$/m); assert.equal(r.data.added, 1); assert.equal(r.data.removed, 1); });
  add('files', 'list_tree', { path: 'fixtures', maxDepth: 3, maxEntries: 100 }, (r) => { assert.match(r.output, /nested/); assert.match(r.output, /copy\.txt/); assert.ok(r.data.entries >= 14); });

  add('data', 'read_json', { path: 'fixtures/data.json', query: 'a.b.1' }, outputJson(20));
  add('data', 'write_json', { path: 'output/value.json', value: { a: [1, '世'] }, pretty: true }, async (_r, s) => assert.deepEqual(JSON.parse(await readFile(join(s.root, 'output', 'value.json'), 'utf8')), { a: [1, '世'] }));
  add('data', 'json_keys', { json: '{"a":{"b":1}}', maxDepth: 2 }, (r) => { assert.match(r.output, /a: Object\{1\}/); assert.deepEqual(r.data.structure, { kind: 'object', keyCount: 1, sampleKeys: ['a'] }); });
  add('data', 'json_type_summary', { json: '[1,2,3]' }, (r) => { assert.equal(r.data.kind, 'array'); assert.match(r.output, /3/); });
  add('data', 'json_merge', { sources: [{ json: '{"a":1,"nested":{"x":1}}' }, { json: '{"b":2,"nested":{"y":2}}' }], deep: true }, outputJson({ a: 1, nested: { x: 1, y: 2 }, b: 2 }));
  add('data', 'format_json', { json: '{ "x":  1 }', minify: true }, exact('{"x":1}'));
  add('data', 'read_csv', { path: 'fixtures/data.csv' }, data({ rows: CSV_ROWS, rowCount: 3, colCount: 2 }));
  add('data', 'write_csv', { path: 'output/written.csv', rows: CSV_ROWS }, async (_r, s) => assert.equal(await readFile(join(s.root, 'output', 'written.csv'), 'utf8'), CSV));
  add('data', 'csv_stats', { path: 'fixtures/data.csv', header: true }, (r) => { assert.equal(r.data.rowCount, 3); assert.equal(r.data.colCount, 2); assert.match(r.output, /name/); assert.match(r.output, /2 data/); });
  add('data', 'csv_preview', { path: 'fixtures/data.csv', rows: 2 }, (r) => { assert.match(r.output, /Doe, John/); assert.match(r.output, /name/); assert.doesNotMatch(r.output, /Jane/); assert.equal(r.data.rowsReturned, 2); });
  add('data', 'json_to_csv', { json: '[{"name":"a","n":1},{"name":"b","n":2}]', headers: ['name', 'n'] }, (r) => assert.equal(r.output.replaceAll('\r\n', '\n'), 'name,n\na,1\nb,2'));
  add('data', 'csv_to_json', { csv: 'name,n\n"a,b",1', header: true }, outputJson([{ name: 'a,b', n: '1' }]));

  const markdown = '# Title\n\n## Section\n\n[Link](/about)\n\n```js\nconsole.log(42);\n```';
  add('markup', 'markdown_to_html', { markdown: '# Title\n\n**bold**' }, (r) => { assert.match(r.output, /<h1[^>]*>Title<\/h1>/); assert.match(r.output, /<strong>bold<\/strong>/); });
  add('markup', 'markdown_outline', { markdown }, (r) => assert.deepEqual(r.data.headings.map((h) => [h.level, h.text]), [[1, 'Title'], [2, 'Section']]));
  add('markup', 'markdown_links', { markdown }, (r) => { assert.equal(r.data.count, 1); assert.equal(r.data.links[0].url, '/about'); });
  add('markup', 'markdown_code_blocks', { markdown }, (r) => { assert.equal(r.data.count, 1); assert.match(JSON.stringify(r.data.codeBlocks[0]), /console\.log\(42\)/); });
  const html = '<html><head><title>Fixture</title><meta name="description" content="Description"></head><body><h1>Title</h1><h2>Section</h2><a href="/about">About</a><p>Hello &amp; World</p><script>secretNoise()</script></body></html>';
  add('markup', 'html_to_text', { html }, (r) => { assert.match(r.output, /Hello & World/); assert.doesNotMatch(r.output, /secretNoise/); });
  add('markup', 'html_links', { html, baseUrl: 'http://fixture.invalid/' }, (r) => { assert.equal(r.data.count, 1); assert.match(r.output, /http:\/\/fixture\.invalid\/about/); });
  add('markup', 'html_metadata', { html }, (r) => { assert.match(r.output, /Fixture/); assert.match(r.output, /Description/); });
  add('markup', 'html_headings', { html }, (r) => { assert.equal(r.data.count, 2); assert.match(r.output, /Title/); assert.match(r.output, /Section/); });
  add('markup', 'extract_page_links', { html, baseUrl: 'http://fixture.invalid/' }, data({ links: [{ url: 'http://fixture.invalid/about', text: 'About' }], count: 1 }));
  add('markup', 'parse_url', { url: 'http://fixture.invalid:8080/a?x=1#part' }, data({ protocol: 'http', hostname: 'fixture.invalid', port: '8080', pathname: '/a', search: '?x=1', hash: '#part', params: { x: '1' } }));
  add('markup', 'xml_to_text', { xml: '<root><title>Hello &amp; World</title></root>' }, matches(/Hello & World/));
  add('markup', 'xml_summary', { xml: '<root><item id="1">a</item><item>b</item></root>' }, data({ root: 'root', elementCount: 3, uniqueTags: ['root', 'item'], attributeCount: 1 }));
  add('markup', 'xml_query', { xml: '<root><item>one</item><item>two</item></root>', tag: 'item' }, (r) => { assert.equal(r.data.count, 2); assert.match(r.output, /one/); assert.match(r.output, /two/); });
  add('markup', 'yaml_parse', { yaml: 'server:\n  port: 8080\nactive: true' }, data({ parsed: { server: { port: 8080 }, active: true } }));
  add('markup', 'yaml_query', { yaml: 'server:\n  port: 8080', query: 'server.port' }, data({ value: 8080 }));
  add('markup', 'yaml_keys', { yaml: 'server:\n  port: 8080', maxDepth: 2 }, (r) => { assert.match(r.output, /server/); assert.match(r.output, /port/); });
  add('markup', 'yaml_stringify', { json: { server: { port: 8080 } } }, matches(/server:\s*\n\s+port: 8080/));
  add('markup', 'ini_parse', { path: 'fixtures/settings.ini', query: 'server.port' }, data({ value: '8080' }));
  add('markup', 'properties_parse', { path: 'fixtures/app.properties', query: 'app.name' }, exact('fixture'));
  add('markup', 'toml_parse', { path: 'fixtures/config.toml', query: 'server.port' }, data({ value: 8080 }));

  // The code fixtures are intentionally small but semantic: they contain
  // exported symbols, a cross-file call, an inheritance edge, and an import
  // cycle so analysis/navigation tools are exercised against real source.
  add('code', 'project_index', { path: '.', maxFiles: 100 }, (r) => {
    assert.ok(r.data.files >= 10);
    assert.ok(r.data.keyFiles.includes('package.json'));
    assert.ok(r.data.extensions['.ts'] >= 4);
  });
  add('code', 'find_symbol', { query: 'loadUser', kind: 'function', maxResults: 20 }, (r) => {
    assert.ok(r.data.hits.some((hit) => hit.name === 'loadUser'));
    assert.match(r.output, /loadUser/);
  });
  add('code', 'find_references', { query: 'loadUser', maxResults: 20 }, (r) => {
    assert.ok(r.data.refs.some((ref) => ref.text.includes('loadUser')));
    assert.match(r.output, /src\/api\.ts/);
  });
  add('code', 'codebase_search', { query: 'loadUser', mode: 'symbol', maxResults: 10 }, (r) => {
    assert.equal(r.data.layer, 'symbol');
    assert.ok(r.data.hits.some((hit) => hit.name === 'loadUser'));
  });
  add('code', 'repo_map', { refresh: true }, (r) => {
    assert.ok(r.data.files >= 10);
    assert.ok(r.data.modules >= 4);
    assert.match(r.output, /Repository Map/);
  });
  add('code', 'analyze_complexity', { pattern: 'src/**/*.ts' }, (r) => {
    assert.ok(r.data.totalFiles >= 4);
    assert.ok(r.data.totalFunctions >= 4);
    assert.match(r.output, /代码复杂度分析报告/);
  });
  add('code', 'analyze_dependencies', { pattern: 'src/**/*.ts', layerConfig: 'none', exportGraph: true }, (r) => {
    assert.ok(r.data.totalModules >= 4);
    assert.ok(r.data.externalDependencies >= 0);
    assert.match(r.output, /依赖关系分析报告/);
    assert.match(r.output, /```dot/);
  });
  add('code', 'detect_import_cycles', { pattern: 'src/**/*.ts', maxFiles: 50, showCycles: 5 }, (r) => {
    assert.ok(r.data.scannedFiles >= 4);
    assert.ok(r.data.cycles.length >= 1);
    assert.match(r.output, /检测到\s+\d+\s+个强连通分量/);
  });
  add('codegraph', 'build_code_graph', { maxFiles: 50 }, (r) => {
    assert.ok(r.data.stats.nodeCount >= 8);
    assert.ok(r.data.stats.edgeCount >= 2);
    assert.match(r.output, /Code graph (?:built|is up to date)/);
  });
  add('codegraph', 'query_call_graph', { target: 'loadUser', direction: 'callers', depth: 2, maxResults: 20 }, (r) => {
    assert.ok(r.data.result.nodes.some((item) => item.node.name === 'handleUser'));
    assert.match(r.output, /handleUser/);
  });
  add('codegraph', 'impact_analysis', { target: 'loadUser', maxDepth: 2 }, (r) => {
    assert.ok(r.data.result.affectedFiles.includes('src/api.ts'));
    assert.ok(r.data.result.directImpact.length >= 1);
  });
  add('codegraph', 'query_type_relations', { type: 'BaseRepo' }, (r) => {
    assert.ok(r.data.result.subclasses.some((node) => node.name === 'UserRepo'));
    assert.match(r.output, /UserRepo/);
  });

  add('workspace', 'workspace_list', {}, (r) => {
    assert.equal(r.data.packages.length, 2);
    assert.equal(r.data.tool, 'npm');
    assert.match(r.output, /@fixture\/core/);
    assert.match(r.output, /@fixture\/app/);
  });
  add('workspace', 'workspace_affected', { files: ['packages/core/src/index.ts'] }, (r) => {
    assert.ok(r.data.direct.some((pkg) => pkg.name === '@fixture/core'));
    assert.ok(r.data.dependents.some((pkg) => pkg.name === '@fixture/app'));
    assert.equal(r.data.allAffected.length, 2);
  });
  add('workspace', 'workspace_filter', { expression: '@fixture/app', showBreakdown: true }, (r) => {
    assert.equal(r.data.matched.length, 1);
    assert.equal(r.data.matched[0].name, '@fixture/app');
  });
  add('workspace', 'workspace_graph', { format: 'json' }, (r) => {
    assert.equal(r.data.format, 'json');
    assert.equal(r.data.graph.nodes.length, 2);
    assert.ok(r.data.graph.edges.some((edge) => edge.from === '@fixture/app' && edge.to === '@fixture/core'));
  });
  add('workspace', 'workspace_deps_check', {}, (r) => {
    assert.equal(r.data.packagesScanned, 2);
    assert.equal(r.data.violations.length, 0);
    assert.match(r.output, /未发现违规/);
  });
  add('workspace', 'workspace_run', { script: 'probe', dryRun: true, showPlan: true }, (r) => {
    assert.equal(r.data.mode, 'dry-run');
    assert.equal(r.data.plan.queue.length, 2);
    assert.match(r.output, /Workspace Run/);
  }, { context: { approval: 'ask', confirm: async () => true } });
  add('workspace', 'workspace_run', { script: 'probe', dryRun: false, concurrency: 2, timeoutSec: 10, showPlan: false }, (r) => {
    assert.equal(r.data.summary.ok, 2);
    assert.equal(r.data.summary.failed, 0);
  }, { id: 'workspace/workspace_run/execute', context: { approval: 'ask', confirm: async () => true } });
  add('workspace', 'workspace_run_history', { limit: 10, script: 'probe' }, (r) => {
    assert.ok(r.data.count >= 1);
    assert.match(r.output, /workspace_run/);
  });
  add('workspace', 'workspace_run_diff', { script: 'probe' }, (r) => {
    assert.match(r.output, /workspace_run 对比/);
    assert.ok(r.data.latestSummary);
  });
  add('workspace', 'list_scripts', {}, (r) => {
    assert.ok(r.data.count >= 1);
    assert.match(r.output, /probe:/);
  });
  add('workspace', 'dependency_tree', { depth: 1 }, (r) => {
    assert.equal(r.data.depth, 1);
    assert.equal(typeof r.output, 'string');
  });
  add('workspace', 'outdated_deps', {}, (r) => {
    assert.equal(typeof r.data.code, 'number');
    assert.equal(typeof r.output, 'string');
  });

  add('quality', 'complexity_hotspots', { pattern: 'src/**/*.ts', maxFiles: 50, topN: 5 }, (r) => {
    assert.ok(r.data.totalFunctions >= 4);
    assert.ok(r.data.scannedFiles >= 4);
    assert.match(r.output, /复杂度热点报告/);
  });
  add('quality', 'function_signature_report', { pattern: 'src/**/*.ts', maxFiles: 50, topN: 5 }, (r) => {
    assert.ok(r.data.totalFunctions >= 4);
    assert.match(r.output, /函数签名分析/);
  });
  add('quality', 'naming_check', { pattern: 'src/**/*.ts', maxFiles: 50, maxShow: 10 }, (r) => {
    assert.ok(r.data.violations.length >= 1);
    assert.match(r.output, /命名规范报告/);
  });
  add('quality', 'class_metrics', { pattern: 'src/**/*.ts', maxFiles: 50, topN: 5 }, (r) => {
    assert.ok(r.data.totalClasses >= 2);
    assert.match(r.output, /类级度量报告/);
  });
  add('quality', 'comment_density', { pattern: 'src/**/*.ts', maxFiles: 50, topN: 5 }, (r) => {
    assert.ok(r.data.scannedFiles >= 4);
    assert.match(r.output, /注释密度报告/);
  });
  add('quality', 'find_unused_exports', { pattern: 'src/**/*.ts', maxFiles: 50, maxReport: 10 }, (r) => {
    assert.ok(r.data.exportedCount >= r.data.unusedCount);
    assert.ok(r.data.unusedCount >= 1);
    assert.match(r.output, /未使用导出扫描/);
  });
  add('quality', 'find_unused_imports', { pattern: 'src/**/*.ts', maxFiles: 50, maxShow: 10 }, (r) => {
    assert.ok(r.data.unusedCount >= 1);
    assert.match(r.output, /未使用 import 报告/);
  });
  add('quality', 'todo_report', { pattern: 'src/**/*.ts', maxFiles: 50, showItems: 10 }, (r) => {
    assert.ok(r.data.items.some((item) => item.tag === 'TODO'));
    assert.match(r.output, /注释标记汇总/);
  });
  add('quality', 'scan_hardcoded_text', { pattern: 'src/**/*.ts', maxFiles: 50, jsxOnly: false }, (r) => {
    assert.ok(r.data.total >= 1);
    assert.match(r.output, /硬编码文本扫描/);
  });
  add('quality', 'lang_histogram', { pattern: 'src/**/*.{ts,tsx}', maxFiles: 50, top: 5 }, (r) => {
    assert.ok(r.data.scannedFiles >= 4);
    assert.match(r.output, /语言分布/);
  });
  add('quality', 'detect_duplicate_deps', {}, (r) => {
    assert.equal(typeof r.output, 'string');
    assert.match(r.output, /扫描/);
  });
  add('quality', 'scan_licenses', {}, (r) => {
    assert.equal(typeof r.output, 'string');
    assert.match(r.output, /node_modules/);
  });
  add('quality', 'lockfile_diff', { before: 'fixtures/lock-before.json', after: 'fixtures/lock-after.json' }, (r) => {
    assert.equal(r.data.total, 3);
    assert.equal(r.data.changed[0].name, 'fixture-a');
    assert.match(r.output, /Lockfile 差异/);
  });
  add('quality', 'audit_dependencies', { includeDev: false }, (r) => {
    assert.match(r.output, /没有依赖项/);
    assert.equal(r.data, undefined);
  });
  add('quality', 'detect_code_smells', { pattern: 'src/**/*.ts', severity: 'all' }, (r) => {
    assert.ok(r.data.totalSmells >= 1);
    assert.match(r.output, /代码异味检测报告/);
  });
  add('quality', 'generate_eslint_config', { write: false }, (r) => {
    assert.equal(r.data.wouldWrite, false);
    assert.ok(r.data.suggestion.configSource.length > 20);
    assert.match(r.output, /eslint\.config\.js/);
  }, { context: { approval: 'ask', confirm: async () => true } });

  add('coverage', 'analyze_coverage', { pattern: 'src/**/*.ts' }, (r) => {
    assert.ok(r.data.summary);
    assert.ok(r.data.summary.totalFiles >= 1);
    assert.match(r.output, /覆盖率/);
  });
  add('coverage', 'file_coverage', { file: 'src/auth.ts' }, (r) => {
    assert.equal(typeof r.data.lineCoverage, 'number');
    assert.equal(typeof r.data.totalLines, 'number');
    assert.match(r.output, /覆盖率详情/);
  });
  add('coverage', 'incremental_coverage', {
    files: ['src/auth.ts'],
    changedLines: { 'src/auth.ts': [2, 11] },
  }, (r) => {
    assert.equal(r.data.changedLinesTotal, 2);
    assert.equal(typeof r.data.incrementalCoverage, 'number');
    assert.match(r.output, /增量覆盖率/);
  });
  add('coverage', 'generate_coverage_badge', { pattern: 'src/**/*.ts', outputFile: 'coverage-badge.svg' }, async (r, s) => {
    const badge = await readFile(join(s.root, 'coverage-badge.svg'), 'utf8');
    assert.match(badge, /<svg/);
    assert.match(r.output, /徽章已生成/);
  }, { context: { approval: 'ask', confirm: async () => true } });
  add('coverage', 'coverage_gate', { pattern: 'src/**/*.ts', minLine: 0, minBranch: 0, minFunction: 0 }, (r) => {
    assert.equal(r.data.passed, true);
    assert.match(r.output, /覆盖率门禁/);
  });

  add('performance', 'analyze_performance', { file: 'src/perf.ts', severity: 'minor' }, (r) => {
    assert.ok(Array.isArray(r.data));
    assert.match(r.output, /性能分析报告|未发现性能问题/);
  });
  add('performance', 'performance_suggestions', { pattern: 'src/**/*.ts' }, (r) => {
    assert.match(r.output, /项目性能优化建议/);
    assert.equal(typeof r.data.avgScore, 'number');
  });

  add('audit', 'audit_code_quality', { pattern: 'src/**/*.ts', includeTests: false, minSeverity: 'info' }, (r) => {
    assert.ok(r.data.metrics);
    assert.ok(r.data.metrics.totalFiles >= 1);
    assert.match(r.output, /质量|审计/);
  }, { context: (s) => ({ workspaceRoot: s.root }) });
  add('audit', 'scan_security', { file: 'src/security.ts', minSeverity: 'low' }, (r) => {
    assert.ok(r.data.summary);
    assert.match(r.output, /安全扫描/);
  }, { context: (s) => ({ workspaceRoot: s.root }) });
  add('audit', 'structure_audit', { hugeFileLines: 1000, maxDepth: 8, maxFiles: 500 }, (r) => {
    assert.match(r.output, /结构审计|结构健康/);
  });

  add('codegen', 'codegen_list_templates', {}, (r) => {
    assert.ok(r.data.templates.includes('typescript-interface'));
    assert.match(r.output, /可用模板/);
  });
  add('codegen', 'codegen_generate', {
    template: 'typescript-interface', fileName: 'User.ts',
    context: { name: 'User', fields: [{ name: 'id', type: 'string' }] }, outputDir: 'output/codegen-one',
  }, async (r, s) => {
    const source = await readFile(join(s.root, 'output', 'codegen-one', 'User.ts'), 'utf8');
    assert.match(source, /interface User/);
    assert.match(r.output, /已生成/);
  }, { context: { approval: 'ask', confirm: async () => true } });
  add('codegen', 'codegen_generate_batch', {
    items: [
      { template: 'typescript-interface', fileName: 'A.ts', context: { name: 'A' } },
      { template: 'typescript-interface', fileName: 'B.ts', context: { name: 'B' } },
    ], outputDir: 'output/codegen-batch',
  }, async (r, s) => {
    assert.equal((await stat(join(s.root, 'output', 'codegen-batch', 'A.ts'))).isFile(), true);
    assert.equal((await stat(join(s.root, 'output', 'codegen-batch', 'B.ts'))).isFile(), true);
    assert.match(r.output, /批量生成完成/);
  }, { context: { approval: 'ask', confirm: async () => true } });
  add('codegen', 'codegen_react_component', { name: 'FixtureButton', withProps: true, props: [{ name: 'title', type: 'string' }], outputDir: 'output/codegen-react' }, async (r, s) => {
    const source = await readFile(join(s.root, 'output', 'codegen-react', 'FixtureButton.tsx'), 'utf8');
    assert.match(source, /FixtureButton/);
    assert.match(r.output, /已生成组件/);
  }, { context: { approval: 'ask', confirm: async () => true } });
  add('codegen', 'codegen_express_route', { path: '/api/users', hasAuth: true, hasValidation: true, validationFields: [{ name: 'email', required: true }], outputDir: 'output/codegen-route' }, async (r, s) => {
    const files = await readdir(join(s.root, 'output', 'codegen-route'));
    assert.ok(files.some((file) => file.endsWith('.ts')));
    assert.match(r.output, /已生成路由/);
  }, { context: { approval: 'ask', confirm: async () => true } });
  add('codegen', 'codegen_interface', { name: 'Profile', fields: [{ name: 'id', type: 'string' }, { name: 'active', type: 'boolean', optional: true }], outputDir: 'output/codegen-interface' }, async (r, s) => {
    const source = await readFile(join(s.root, 'output', 'codegen-interface', 'Profile.ts'), 'utf8');
    assert.match(source, /interface Profile/);
    assert.match(r.output, /已生成接口/);
  }, { context: { approval: 'ask', confirm: async () => true } });

  add('scaffold', 'scaffold_list', {}, (r) => {
    assert.ok(r.data.presets.some((preset) => preset.id === 'node-cli'));
    assert.match(r.output, /可用脚手架模板/);
  });
  add('scaffold', 'scaffold_project', { preset: 'node-cli', projectName: 'fixture-cli', targetDir: 'output/scaffold-cli' }, async (r, s) => {
    assert.equal((await stat(join(s.root, 'output', 'scaffold-cli', 'package.json'))).isFile(), true);
    assert.equal((await stat(join(s.root, 'output', 'scaffold-cli', 'src', 'main.ts'))).isFile(), true);
    assert.match(r.output, /脚手架生成/);
  }, { context: { approval: 'ask', confirm: async () => true } });

  add('docs', 'generate_api_docs', { pattern: 'src/**/*.ts', writeToFile: false }, (r) => {
    assert.ok(r.data.apis.length >= 1);
    assert.match(r.output, /API 文档预览/);
  }, { context: { approval: 'ask', confirm: async () => true } });
  add('docs', 'generate_architecture_doc', { rootDir: 'src', writeToFile: false }, (r) => {
    assert.ok(r.data.modules.length >= 1);
    assert.match(r.output, /架构|模块/);
  }, { context: { approval: 'ask', confirm: async () => true } });
  add('docs', 'generate_readme', { projectName: 'Fixture Project', description: 'Offline fixture project', features: ['deterministic', 'local'], includeArchitecture: false, outputFile: 'output/README.md' }, async (r, s) => {
    const readme = await readFile(join(s.root, 'output', 'README.md'), 'utf8');
    assert.match(readme, /Fixture Project/);
    assert.match(r.output, /README 已生成/);
  }, { context: { approval: 'ask', confirm: async () => true } });

  add('openapi', 'openapi_ts', { specPath: 'fixtures/openapi.json', writeToFile: false }, (r) => {
    assert.equal(r.data.typeCount, 2);
    assert.match(r.output, /interface User/);
  }, { context: { approval: 'ask', confirm: async () => true } });
  add('openapi', 'openapi_ts', { specPath: 'fixtures/openapi.json', writeToFile: true, outputFile: 'output/api-generated.ts' }, async (r, s) => {
    const source = await readFile(join(s.root, 'output', 'api-generated.ts'), 'utf8');
    assert.match(source, /interface User/);
    assert.equal(r.data.path, 'output/api-generated.ts');
  }, { id: 'openapi/openapi_ts/write', context: { approval: 'ask', confirm: async () => true } });

  add('typescript', 'ts_hover', { path: 'src/api.ts', line: 1, column: 10 }, (r) => {
    assert.equal(typeof r.data.type, 'string');
    assert.match(r.output, /loadUser|function|User/);
  });
  add('typescript', 'ts_goto_definition', { path: 'src/api.ts', line: 1, column: 10 }, (r) => {
    assert.ok(r.data.definitions.some((definition) => definition.includes('src/auth.ts')));
  });
  add('typescript', 'ts_exact_references', { path: 'src/api.ts', line: 1, column: 10 }, (r) => {
    assert.ok(r.data.count >= 2);
    assert.ok(r.data.references.some((reference) => reference.includes('src/auth.ts')));
  });
  add('typescript', 'ts_migration_status', { pattern: 'src/**/*.{js,jsx,ts,tsx}', maxFiles: 100 }, (r) => {
    assert.ok(r.data.scanned >= 1);
    assert.match(r.output, /迁移进度/);
  });

  add('semantic', 'build_semantic_index', { maxFiles: 50, maxSymbols: 50, force: true }, (r) => {
    assert.ok(r.data.candidates >= 1);
    assert.ok(r.data.embedded >= 1);
    assert.equal(r.data.provider, 'local');
    assert.match(r.output, /Semantic index build complete/);
  }, { context: { approval: 'ask', confirm: async () => true } });
  add('semantic', 'semantic_index_stats', {}, (r) => {
    assert.ok(r.data.stats.embeddingCount >= 1);
    assert.ok(r.data.stats.dimensions >= 1);
    assert.match(r.output, /Semantic Index Statistics/);
  });
  add('semantic', 'semantic_search', { query: 'loop over values and calculate a total', maxResults: 5, minSimilarity: 0 }, (r) => {
    assert.ok(r.data.result.totalCount >= 1);
    assert.ok(r.data.result.matches.some((match) => match.embedding.path === 'src/perf.ts'));
    assert.match(r.output, /semantic matches|lexical approximation/i);
  });
  add('semantic', 'find_similar_code', { targetId: 'src/perf.ts::slowFixture', maxResults: 5, minSimilarity: 0.5 }, (r) => {
    assert.ok(Array.isArray(r.data.matches));
    assert.ok(r.data.matches.some((match) => match.embedding.path === 'src/duplicate.ts'));
    assert.match(r.output, /similar code/i);
  });
  add('semantic', 'detect_code_clones', { minSimilarity: 0.5, minClusterSize: 2 }, (r) => {
    assert.ok(Array.isArray(r.data.clusters));
    assert.ok(r.data.clusters.length >= 1);
    assert.match(r.output, /code clone clusters/i);
  });

  add('refactor', 'extract_method', { file: 'src/refactor-target.ts', startLine: 2, endLine: 3, methodName: 'doubleAndAdd', preview: true }, (r) => {
    assert.match(r.output, /Extract Method 预览/);
    assert.match(r.output, /doubleAndAdd/);
  }, { context: { approval: 'ask', confirm: async () => true } });
  add('refactor', 'refactor_preview', { file: 'src/refactor-target.ts', operations: [{ type: 'extract', startLine: 2, endLine: 3, name: 'doubleAndAdd' }] }, (r) => {
    assert.match(r.output, /Extract Method 预览/);
    assert.equal(r.data.result.signature.name, 'doubleAndAdd');
  });
  add('refactor', 'rename_symbol', { file: 'src/rename-target.ts', line: 1, column: 17, newName: 'newName', preview: true }, (r) => {
    assert.match(r.output, /重命名|Rename/);
    assert.ok(r.data.files.length >= 1);
  }, { context: { approval: 'ask', confirm: async () => true } });
  add('refactor', 'rename_symbol', { file: 'src/rename-target.ts', line: 1, column: 17, newName: 'newName', preview: false }, async (r, s) => {
    const source = await readFile(join(s.root, 'src', 'rename-target.ts'), 'utf8');
    assert.match(source, /function newName/);
    assert.match(r.output, /已应用|重命名/);
  }, { id: 'refactor/rename_symbol/apply', context: { approval: 'ask', confirm: async () => true } });

  add('workspace', 'apply_unified_diff', (s) => ({
    patch: [
      'diff --git a/output/unified.txt b/output/unified.txt',
      '--- a/output/unified.txt',
      '+++ b/output/unified.txt',
      '@@ -1,3 +1,3 @@',
      ' one',
      '-old',
      '+new',
      ' three',
    ].join('\n'),
    dryRun: false,
    atomic: true,
  }), async (r, s) => {
    assert.equal(r.data.ok, true);
    assert.equal(r.data.filesAffected, 1);
    assert.equal(await readFile(join(s.root, 'output', 'unified.txt'), 'utf8'), 'one\nnew\nthree\n');
  }, { before: (s) => put(s.root, 'output/unified.txt', 'one\nold\nthree\n'), context: { approval: 'ask', confirm: async () => true } });
  add('workspace', 'apply_unified_diff', (s) => ({
    patch: [
      'diff --git a/output/unified-dry.txt b/output/unified-dry.txt',
      '--- a/output/unified-dry.txt',
      '+++ b/output/unified-dry.txt',
      '@@ -1,2 +1,2 @@',
      ' before',
      '-old',
      '+new',
    ].join('\n'),
    dryRun: true,
    atomic: true,
  }), async (r, s) => {
    assert.equal(r.data.ok, true);
    assert.equal(await readFile(join(s.root, 'output', 'unified-dry.txt'), 'utf8'), 'before\nold\n');
    assert.match(r.output, /Dry run result/);
  }, { id: 'workspace/apply_unified_diff/dry-run', before: (s) => put(s.root, 'output/unified-dry.txt', 'before\nold\n'), context: { approval: 'ask', confirm: async () => true } });

  add('text', 'rtf_to_text', { rtf: '{\\rtf1\\ansi Hello\\par 世界\\line Fixture}' }, (r) => {
    assert.match(r.output, /Hello/);
    assert.match(r.output, /世界/);
    assert.equal(r.data.textLength > 0, true);
  });

  add('environment', 'environment_info', { includeVersions: false }, (r, s) => {
    assert.equal(r.data.workspaceRoot, s.root);
    assert.equal(r.data.node, process.version);
  });
  add('environment', 'env_contract', { pattern: 'src/**/*.ts' }, (r) => {
    assert.ok(r.data.codeKeys.includes('FIXTURE_API_URL'));
    assert.match(r.output, /环境变量契约/);
  });
  add('environment', 'recent_activity', { maxSessions: 5, maxFiles: 10 }, (r) => {
    assert.ok(Array.isArray(r.data.files));
    assert.match(r.output, /recent files|sessions/i);
  });
  add('environment', 'disk_growth', { path: '.', hours: 48, minMb: 0, maxFiles: 10, maxVisited: 500 }, (r) => {
    assert.ok(r.data.visited >= 1);
    assert.match(r.output, /visited:/);
  });
  add('environment', 'disk_info', {}, (r) => {
    assert.equal(r.data.disks.length, 1);
    assert.ok(r.data.disks[0].totalGb > 0);
    assert.ok(r.data.disks[0].freeGb >= 0);
  });
  add('environment', 'process_memory', { limit: 3 }, (r) => {
    assert.ok(r.data.processes.length >= 1);
    assert.ok(r.data.processes.every((item) => item.pid > 0 && item.memoryMb >= 0));
    assert.match(r.output, /name\tpid\tmemoryMB/);
  });

  add('image', 'image_info', { path: 'fixtures/dot.png' }, (r) => {
    assert.equal(r.data.format, 'PNG');
    assert.equal(r.data.width, 1);
    assert.equal(r.data.height, 1);
  });
  add('image', 'image_batch_info', { paths: ['fixtures/dot.png', 'fixtures/dot.png'], maxFiles: 2 }, (r) => {
    assert.equal(r.data.successCount, 2);
    assert.equal(r.data.failedCount, 0);
  });
  add('image', 'image_aspect_ratio', { path: 'fixtures/dot.png' }, (r) => {
    assert.equal(r.data.ratioSimplified, '1:1');
    assert.equal(r.data.orientation, 'square');
  });
  add('image', 'image_dominant_colors', { path: 'fixtures/dot.png', maxColors: 2 }, (r) => {
    assert.ok(r.data.colors.length >= 1);
    assert.match(r.output, /Dominant colors/);
  });
  add('image', 'image_transparency', { path: 'fixtures/dot.png' }, (r) => {
    assert.equal(r.data.totalPixels, 1);
    assert.equal(r.data.semiTransparentPixels, 1);
    assert.equal(r.data.opaquePixels, 0);
    assert.equal(r.data.hasTransparency, true);
  });
  add('image', 'image_content_bounds', { path: 'fixtures/dot.png', background: 'white', threshold: 0 }, (r) => {
    assert.ok(r.data.bounds);
    assert.equal(r.data.bounds.width, 1);
    assert.equal(r.data.bounds.height, 1);
  });

  add('pdf', 'pdf_to_text', { path: 'fixtures/text.pdf' }, (r) => {
    assert.equal(r.data.extracted, true);
    assert.match(r.output, /PDF Fixture/);
  });

  add('quality-gate', 'quality_gate_list', {}, (r) => {
    assert.match(r.output, /门禁类型/);
    assert.match(r.output, /standard/);
  });
  add('quality-gate', 'quality_gate_check', { type: 'declared', threshold: 80, declaredValue: 85 }, (r) => {
    assert.equal(r.data.result.passed, true);
    assert.match(r.output, /85/);
  });
  add('quality-gate', 'quality_gate_run', { gates: [{ type: 'declared', threshold: 80, declaredValue: 85, blocking: true }] }, (r) => {
    assert.equal(r.data.report.passed, true);
    assert.match(r.output, /质量门禁/);
  });
  add('quality-gate', 'quality_history', { tool: 'analyze_coverage', limit: 5 }, (r) => {
    assert.match(r.output, /analyze_coverage|No history/);
  }, { before: (s) => put(s.root, '.aicode/quality/analyze_coverage/history.jsonl', JSON.stringify({ schemaVersion: 1, tool: 'analyze_coverage', capturedAt: '2024-01-01T00:00:00.000Z', result: { ok: true } }) + '\n') });

  add('workflow', 'workflow_create', { name: 'Fixture Flow', template: 'bugfix', maxParallelTasks: 2 }, (r) => {
    assert.ok(r.data.workflow.id.startsWith('wf_'));
    assert.ok(r.data.workflow.nodes.length >= 1);
    assert.match(r.output, /工作流已创建/);
  });
  add('workflow', 'workflow_list_templates', {}, (r) => {
    assert.ok(r.data.templates.includes('bugfix'));
    assert.match(r.output, /bugfix/);
  });
  add('workflow', 'workflow_list', {}, (r) => {
    assert.ok(r.data.workflows.some((workflow) => workflow.name === 'Bug Fix'));
    assert.match(r.output, /Bug Fix/);
  });
  add('workflow', 'workflow_analyze_impact', {}, (r) => {
    assert.match(r.output, /没有未提交的变更|影响范围/);
  });
  add('workflow', 'workflow_performance_report', {}, (r) => {
    assert.match(r.output, /暂无工作流执行历史|总耗时/);
  });
  add('workflow', 'workflow_execute', {
    name: 'Fixture Executable Flow',
    tasks: [
      { title: 'Inspect fixture', acceptance: 'The fixture is inspected' },
      { title: 'Summarize fixture', acceptance: 'A summary is produced', dependsOn: ['task_1'] },
    ],
  }, (r, s) => {
    assert.equal(r.data.execution.status, 'completed');
    assert.equal(r.data.execution.completedNodes.length, 2);
    assert.equal(s.workflowCalls, 2);
    assert.match(r.output, /工作流执行结束: completed/);
  }, {
    context: (s) => ({
      approval: 'ask',
      confirm: async () => true,
      subAgentRunner: async (goal) => {
        s.workflowCalls = (s.workflowCalls ?? 0) + 1;
        return `Fixture sub-agent completed: ${goal.split('\\n')[0]}`;
      },
    }),
  });
  add('workflow', 'workflow_resume', (s) => ({ executionId: s.resumeExecutionId }), (r, s) => {
    assert.equal(r.data.execution.status, 'completed');
    assert.equal(r.data.execution.completedNodes.length, 2);
    assert.equal(s.resumeCalls, 1);
    assert.match(r.output, /工作流恢复执行结束: completed/);
  }, {
    before: async (s) => {
      const [{ WorkflowBuilder }, { WorkflowStore }] = await Promise.all([
        import(pathToFileURL(join(REPO, 'dist', 'src', 'workflow', 'builder.js')).href),
        import(pathToFileURL(join(REPO, 'dist', 'src', 'workflow', 'store.js')).href),
      ]);
      const builder = new WorkflowBuilder('Fixture Resume Flow');
      const workflow = builder
        .addTask('Already complete')
        .addTask('Resume this node', { dependsOn: ['task_1'] })
        .build();
      const store = new WorkflowStore(join(s.root, '.aicode', 'workflows'));
      store.saveWorkflow(workflow);
      const executionId = 'exec_fixture_resume';
      store.saveExecution({
        id: executionId,
        workflowId: workflow.id,
        workflowVersion: workflow.version,
        status: 'paused',
        currentNodes: [],
        completedNodes: ['task_1'],
        failedNodes: [],
        blockedNodes: [],
        skippedNodes: [],
        checkpoints: [],
        rollbacks: [],
        startedAt: '2024-01-01T00:00:00.000Z',
        pausedAt: '2024-01-01T00:01:00.000Z',
        context: { task_1: { summary: 'Already complete' } },
      });
      s.resumeExecutionId = executionId;
    },
    context: (s) => ({
      approval: 'ask',
      confirm: async () => true,
      subAgentRunner: async () => {
        s.resumeCalls = (s.resumeCalls ?? 0) + 1;
        return 'Fixture resumed node completed';
      },
    }),
  });

  add('review', 'review_checklist', {
    diffText: [
      'diff --git a/src/auth.ts b/src/auth.ts',
      '--- a/src/auth.ts',
      '+++ b/src/auth.ts',
      '@@ -1,1 +1,4 @@',
      '+const token = "secret";',
      '+export async function apiHandler() { return token; }',
      '+// changed',
      'diff --git a/src/store.ts b/src/store.ts',
      '--- a/src/store.ts',
      '+++ b/src/store.ts',
      '@@ -1,1 +1,3 @@',
      '+export function persistModel() { return true; }',
      '+export function runQueueJob() { return true; }',
    ].join('\n'),
  }, (r) => {
    assert.ok(r.data.items.length >= 4);
    assert.ok(r.data.items.some((item) => item.priority === 'P0'));
    assert.match(r.output, /评审清单/);
  });
  add('review', 'review_pr', {
    diff: [
      'diff --git a/src/auth.ts b/src/auth.ts',
      '--- a/src/auth.ts',
      '+++ b/src/auth.ts',
      '@@ -1,2 +1,5 @@',
      '+const token = "secret";',
      '+console.log(token);',
      '+// TODO: remove debug path',
      '+export function changedFixture(value: string): string { return value as any; }',
    ].join('\n'),
  }, (r) => {
    assert.equal(r.data.summary.files, 1);
    assert.ok(r.data.findings.length >= 1);
    assert.match(r.output, /评审|Review/);
  });

  add('review', 'generate_pr_description', {
    diffText: [
      'diff --git a/src/new-feature.ts b/src/new-feature.ts',
      'new file mode 100644',
      '--- /dev/null',
      '+++ b/src/new-feature.ts',
      '@@ -0,0 +1,3 @@',
      '+export function newFeature(): string {',
      '+  return "ok";',
      '+}',
      'diff --git a/tests/new-feature.test.ts b/tests/new-feature.test.ts',
      'new file mode 100644',
      '--- /dev/null',
      '+++ b/tests/new-feature.test.ts',
      '@@ -0,0 +1,1 @@',
      '+it("works", () => expect(newFeature()).toBe("ok"));',
    ].join('\n'),
    branch: 'feature/new-feature',
  }, (r) => {
    assert.equal(r.data.addedFiles.length, 2);
    assert.equal(r.data.conventionalType, 'feat');
    assert.match(r.output, /### 概述/);
    assert.match(r.output, /new-feature/);
  });

  add('testing', 'generate_function_test', { file: 'src/auth.ts', functionName: 'normalizeId', framework: 'node-test' }, (r) => {
    assert.match(r.output, /normalizeId/);
    assert.match(r.output, /node:test/);
    assert.ok(r.data.testCode.length > 100);
  });

  add('performance', 'benchmark_file_function', { file: 'src/bench.mjs', functionName: 'add', args: [1, 2], iterations: 8 }, (r) => {
    assert.equal(r.data.iterations, 8);
    assert.ok(Number.isFinite(r.data.mean));
    assert.match(r.output, /基准测试完成/);
  }, { context: { approval: 'ask', confirm: async () => true } });

  add('performance', 'detect_regression_from_history', { currentFile: 'src/bench.mjs', threshold: 10 }, (r) => {
    assert.equal(r.data.status, 'compared');
    assert.equal(r.data.hasRegression, true);
    assert.equal(r.data.severity, 'critical');
    assert.match(r.output, /性能回归检测/);
  }, { before: (s) => put(s.root, '.aicode/performance/history.jsonl', JSON.stringify({ currentFile: 'src/bench.mjs', baselineMs: 1, currentMs: 2 }) + '\n') });

  add('cache', 'cache_probe', {}, (r) => {
    assert.equal(r.data.buckets.length, 2);
    assert.equal(typeof r.data.averageHitRatePercent, 'string');
    assert.match(r.output, /Cache probe/);
  });

  add('application', 'discover_application', { target: 'node' }, (r) => {
    assert.equal(r.data.localEvidence, true);
    assert.ok(r.data.commands.length >= 1 || r.data.processes.length >= 1 || r.data.candidateExecutables.length >= 1);
    assert.match(r.output, /\[DISCOVER\]/);
  });

  add('git', 'commit_lint', { title: 'feat(fixture): add semantic fixture', body: 'A body with enough detail.' }, (r) => {
    assert.equal(r.data.ok, true);
    assert.match(r.output, /规范通过/);
  });
  add('git', 'git_quality', { maxCount: 10 }, (r) => {
    assert.ok(r.data.commitCount >= 1);
    assert.match(r.output, /Git 品质报告/);
  });
  add('git', 'git_hotspots', { minCoCommits: 1 }, (r) => {
    assert.ok(r.data.hot.length >= 1);
    assert.match(r.output, /提交热点分析/);
  });
  add('git', 'predict_merge_conflicts', { baseA: 'main', headA: 'fixture-a', baseB: 'main', headB: 'fixture-b' }, (r) => {
    assert.ok(r.data.sharedFiles >= 1);
    assert.match(r.output, /合并冲突预判/);
  }, { before: async (s) => {
    await s.git(['checkout', '-b', 'fixture-a']);
    await put(s.gitRoot, 'tracked.txt', 'branch-a\n');
    await s.git(['add', '--', 'tracked.txt']);
    await s.git(['commit', '-m', 'feat: branch a']);
    await s.git(['checkout', 'main']);
    await s.git(['checkout', '-b', 'fixture-b']);
    await put(s.gitRoot, 'tracked.txt', 'branch-b\n');
    await s.git(['add', '--', 'tracked.txt']);
    await s.git(['commit', '-m', 'feat: branch b']);
    await s.git(['checkout', 'main']);
  } });

  add('memory', 'memory_write', { kind: 'convention', summary: 'Fixture memory keeps local tool verification deterministic.', ifVersion: 'new' }, (r) => {
    assert.equal(r.data.outcome, 'ok');
    assert.ok(r.data.entry.id.startsWith('mem_'));
  }, { context: { approval: 'ask', confirm: async () => true } });
  add('memory', 'memory_list', { includeInactive: false, limit: 10 }, (r) => {
    assert.ok(r.data.entries.length >= 1);
    assert.match(r.output, /Fixture memory/);
  });
  add('memory', 'memory_read', { query: 'deterministic', limit: 5 }, (r) => {
    assert.ok(r.data.entries.length >= 1);
    assert.match(r.output, /deterministic/);
  });
  add('memory', 'memory_audit', { staleDays: 90 }, (r) => {
    assert.equal(typeof r.data.entries, 'number');
    assert.equal(Array.isArray(r.data.findings), true);
  });
  add('memory', 'memory_digest', { dryRun: true }, (r) => {
    assert.equal(r.data.applied, false);
    assert.match(r.output, /记忆整理/);
  }, { context: { approval: 'ask', confirm: async () => true } });
  add('memory', 'reflection_list', { limit: 10 }, (r) => {
    assert.match(r.output, /失败教训|尚无失败教训/);
  });
  add('memory', 'reflection_forget', { id: 'fixture-reflection-1' }, async (_r, s) => {
    const raw = JSON.parse(await readFile(join(s.root, '.aicode', 'reflections.json'), 'utf8'));
    assert.equal(raw.entries.some((entry) => entry.id === 'fixture-reflection-1'), false);
  }, { context: { approval: 'ask', confirm: async () => true }, before: (s) => put(s.root, '.aicode/reflections.json', JSON.stringify({ version: 1, entries: [{ id: 'fixture-reflection-1', topic: 'fixture', failure: 'fixture failure', lesson: 'use a second route', kind: 'tool_failure', at: '2024-01-01T00:00:00.000Z', hits: 1 }] })) });
  add('memory', 'session_analytics', { sessionId: 'fixture-session', limit: 20 }, (r) => {
    assert.ok(r.data.turns >= 2);
    assert.equal(r.data.totalToolCalls, 2);
    assert.match(r.output, /会话使用分析/);
  }, { before: async (s) => {
    await put(s.root, '.aicode/sessions/fixture-session.json', JSON.stringify({ id: 'fixture-session', updatedAt: '2024-01-01T00:00:00.000Z', toolCalls: [{ tool: 'read_file', ok: true, output: 'ok' }, { tool: 'run_command', ok: false, output: 'failed' }] }));
    await put(s.root, '.aicode/usage.jsonl', [
      JSON.stringify({ ts: '2024-01-01T00:00:00.000Z', sessionId: 'fixture-session', provider: 'fixture', model: 'fixture-model', inputTokens: 1000, outputTokens: 100, cacheReadTokens: 900, durationMs: 1000 }),
      JSON.stringify({ ts: '2024-01-01T01:00:00.000Z', sessionId: 'fixture-session', provider: 'fixture', model: 'fixture-model', inputTokens: 1200, outputTokens: 120, cacheReadTokens: 1000, durationMs: 1200 }),
    ].join('\n') + '\n');
  } });
  add('memory', 'cache_health', { limit: 20 }, (r) => {
    assert.equal(r.data.report.totalTurns, 2);
    assert.ok(r.data.report.patternCounts.healthy >= 1);
    assert.match(r.output, /缓存健康/);
  }, { before: (s) => put(s.root, '.aicode/usage.jsonl', [
    JSON.stringify({ ts: '2024-01-01T00:00:00.000Z', sessionId: 'fixture-session', provider: 'fixture', model: 'fixture-model', inputTokens: 1000, outputTokens: 100, cacheReadTokens: 0, cacheCreationTokens: 1000, cacheEfficiency: 0 }),
    JSON.stringify({ ts: '2024-01-01T01:00:00.000Z', sessionId: 'fixture-session', provider: 'fixture', model: 'fixture-model', inputTokens: 1200, outputTokens: 120, cacheReadTokens: 1000, cacheCreationTokens: 0, cacheEfficiency: 0.45 }),
  ].join('\n') + '\n') });

  add('health', 'health_snapshot', { skipSecurity: true, skipAnalyzers: true }, (r) => {
    assert.ok(r.data.snapshot.metrics.sourceFiles >= 4);
    assert.match(r.output, /健康快照/);
  });
  add('health', 'health_snapshot', { skipSecurity: true, skipAnalyzers: true }, (r) => {
    assert.ok(r.data.snapshot.id);
  }, { id: 'health/health_snapshot/second' });
  add('health', 'health_report', {}, (r) => {
    assert.ok(r.data.report.latest);
    assert.match(r.output, /健康/);
  });
  add('health', 'health_clear_history', {}, async (_r, s) => {
    const history = await readFile(join(s.root, '.aicode', 'health', 'history.json'), 'utf8');
    assert.deepEqual(JSON.parse(history), { snapshots: [] });
  }, { context: { approval: 'ask', confirm: async () => true } });

  add('session', 'session_title_suggest', { sessionId: 'fixture-session-title' }, (r) => {
    assert.ok(r.data.suggestion.title.length > 0);
    assert.match(r.output, /标题建议/);
  }, { before: (s) => put(s.root, '.aicode/sessions/fixture-session-title.json', JSON.stringify({
    id: 'fixture-session-title',
    updatedAt: '2024-01-01T00:00:00.000Z',
    messages: [
      { role: 'user', content: '修复工具调用失败并补充测试' },
      { role: 'assistant', content: '我会先检查工具链' },
    ],
    toolCalls: [{ tool: 'read_file' }, { tool: 'run_tests' }],
  })) });

  add('skills', 'skill_list', {}, (r) => {
    assert.ok(r.data.skills.some((skill) => skill.name === 'release-checklist'));
    assert.match(r.output, /release-checklist/);
  }, { before: (s) => put(s.root, '.aicode/skills/release-checklist/SKILL.md', [
    '---',
    'name: release-checklist',
    'description: Fixture release checks',
    'triggers: release, publish',
    '---',
    '',
    'Check tests, changelog, and version before release.',
  ].join('\n')) });
  add('skills', 'skill_show', { name: 'release-checklist' }, (r) => {
    assert.equal(r.data.name, 'release-checklist');
    assert.match(r.data.instructions, /Check tests/);
    assert.match(r.output, /Fixture release checks/);
  }, { before: (s) => put(s.root, '.aicode/skills/release-checklist/SKILL.md', [
    '---',
    'name: release-checklist',
    'description: Fixture release checks',
    'triggers: release, publish',
    '---',
    '',
    'Check tests, changelog, and version before release.',
  ].join('\n')) });

  add('suggestions', 'suggest_improvements', { maxResults: 5 }, (r) => {
    assert.ok(r.data.report.totalFiles >= 1);
    assert.ok(Array.isArray(r.data.report.suggestions));
    assert.match(r.output, /改进建议|没有匹配/);
  });
  add('suggestions', 'suggest_quick_wins', {}, (r) => {
    assert.ok(Array.isArray(r.data?.quickWins) || /没有明显的快赢机会/.test(r.output));
    assert.match(r.output, /快赢/);
  });

  const zipMember = async (s, path, member) => {
    const members = inspectZip(await readFile(join(s.root, path)));
    assert.ok(members.has('[Content_Types].xml'), 'Office content types');
    assert.ok(members.has(member), `missing Office part: ${member}`);
    return members.get(member).toString('utf8');
  };
  add('office', 'create_docx', (s) => ({ path: join(s.root, 'generated.docx'), title: '文档 Fixture', body: '## Section\n世界 & 42' }), async (_r, s) => {
    const xml = await zipMember(s, 'generated.docx', 'word/document.xml');
    assert.match(xml, /文档 Fixture/); assert.match(xml, /世界 &amp; 42/); assert.match(xml, /Section/);
  });
  add('office', 'create_docx_table', (s) => ({ path: join(s.root, 'table.docx'), title: 'Table Fixture', headers: ['name', 'value'], rows: [['世界', '42']] }), async (_r, s) => {
    const xml = await zipMember(s, 'table.docx', 'word/document.xml');
    assert.equal([...xml.matchAll(/<w:tr>/g)].length, 2); assert.equal([...xml.matchAll(/<w:tc>/g)].length, 4);
    assert.match(xml, /世界/); assert.match(xml, /42/);
  });
  add('office', 'insert_docx_image', (s) => ({ path: join(s.root, 'image.docx'), title: 'Image Fixture', images: [{ source: join(s.root, 'fixtures', 'dot.png'), caption: 'Pixel' }] }), async (_r, s) => {
    const members = inspectZip(await readFile(join(s.root, 'image.docx')));
    assert.deepEqual(members.get('word/media/image1.png'), PNG);
    assert.match(members.get('word/document.xml').toString(), /Image Fixture/);
    assert.match(members.get('word/_rels/document.xml.rels').toString(), /media\/image1\.png/);
  });
  add('office', 'create_pptx', (s) => ({ path: join(s.root, 'slides.pptx'), title: 'Slides Fixture', subtitle: '世界', slides: [{ title: 'Metric', bullets: ['value 42'] }] }), async (_r, s) => {
    const xml = await zipMember(s, 'slides.pptx', 'ppt/presentation.xml');
    assert.equal([...xml.matchAll(/<p:sldId\b/g)].length, 2);
    const members = inspectZip(await readFile(join(s.root, 'slides.pptx')));
    assert.match(members.get('ppt/slides/slide1.xml').toString(), /Slides Fixture/);
    assert.match(members.get('ppt/slides/slide2.xml').toString(), /value 42/);
  });
  add('office', 'create_xlsx', (s) => ({ path: join(s.root, 'book.xlsx'), sheets: [{ name: 'Data', headers: ['name', 'n'], rows: [['世界', 42], ['sum', '=SUM(B2:B2)']] }] }), async (_r, s) => {
    const xml = await zipMember(s, 'book.xlsx', 'xl/worksheets/sheet1.xml');
    assert.match(xml, /世界/); assert.match(xml, /<v>42<\/v>/); assert.match(xml, /<f>SUM\(B2:B2\)<\/f>/);
  });
  add('office', 'docx_to_text', { path: 'fixtures/document.docx' }, matches(/Fixture 世界 & 42/));
  add('office', 'read_file', { path: 'fixtures/document.docx' }, matches(/Fixture 世界 & 42/));
  add('archive', 'create_zip', { path: 'output/result.zip', files: [{ path: 'hello.txt', content: 'ZIP 世界' }, { path: 'sub/data.json', content: '{"x":42}' }] }, async (_r, s) => {
    const members = inspectZip(await readFile(join(s.root, 'output', 'result.zip')));
    assert.equal(members.size, 2); assert.equal(members.get('hello.txt').toString(), 'ZIP 世界'); assert.equal(members.get('sub/data.json').toString(), '{"x":42}');
  });
  add('archive', 'list_zip', { path: 'fixtures/archive.zip' }, (r) => assert.deepEqual(r.data.entries.map((e) => e.name).sort(), ['hello.txt', 'sub/data.json']));
  add('archive', 'extract_zip', { path: 'fixtures/archive.zip', to: 'output/extracted' }, async (_r, s) => {
    assert.equal(await readFile(join(s.root, 'output', 'extracted', 'hello.txt'), 'utf8'), 'ZIP 世界');
    assert.deepEqual(JSON.parse(await readFile(join(s.root, 'output', 'extracted', 'sub', 'data.json'), 'utf8')), { x: 42 });
  });
  add('archive', 'zip_summary', { path: 'fixtures/archive.zip' }, data({ totalFiles: 2, totalUncompressed: Buffer.byteLength('ZIP 世界') + 8 }));

  add('git', 'git_init', { branch: 'fixture-main' }, async (_r, s) => { assert.equal(await s.git(['symbolic-ref', '--short', 'HEAD']), 'fixture-main'); assert.ok((await stat(join(s.gitRoot, '.git'))).isDirectory()); });
  add('git', 'git_status', {}, matches(/untracked-fixture\.txt/), { before: (s) => put(s.gitRoot, 'untracked-fixture.txt', 'new') });
  add('git', 'git_diff', {}, (r) => { assert.match(r.output, /-base/); assert.match(r.output, /\+modified/); }, { before: (s) => put(s.gitRoot, 'tracked.txt', 'modified\n') });
  add('git', 'git_diff_staged', {}, matches(/\+staged/), { before: async (s) => { await put(s.gitRoot, 'tracked.txt', 'staged\n'); await s.git(['add', '--', 'tracked.txt']); } });
  add('git', 'git_log', { n: 2 }, matches(/fixture: initial/));
  add('git', 'git_show', { ref: 'HEAD:tracked.txt' }, exact('base'));
  add('git', 'git_blame', { path: 'tracked.txt' }, (r) => { assert.match(r.output, /Offline Fixture/); assert.match(r.output, /base/); });
  add('git', 'git_add', { paths: ['new.txt'] }, async (_r, s) => assert.equal(await s.git(['diff', '--cached', '--name-only']), 'new.txt'), { before: (s) => put(s.gitRoot, 'new.txt', 'staged') });
  add('git', 'git_commit', { message: 'fixture: tool commit', all: false }, async (_r, s) => {
    assert.equal(await s.git(['log', '-1', '--format=%s']), 'fixture: tool commit'); assert.equal(await s.git(['show', 'HEAD:new.txt']), 'committed');
  }, { before: async (s) => { await put(s.gitRoot, 'new.txt', 'committed'); await s.git(['add', '--', 'new.txt']); } });
  add('git', 'git_branch', { op: 'create', name: 'fixture-feature' }, async (_r, s) => assert.equal(await s.git(['rev-parse', 'fixture-feature']), await s.git(['rev-parse', 'HEAD'])));
  add('git', 'git_checkout', { target: 'fixture-feature', create: true }, async (_r, s) => assert.equal(await s.git(['branch', '--show-current']), 'fixture-feature'));
  add('git', 'git_tag', { name: 'fixture-v1', message: 'fixture tag' }, async (_r, s) => { assert.equal(await s.git(['cat-file', '-t', 'fixture-v1']), 'tag'); assert.match(await s.git(['tag', '-l']), /fixture-v1/); });
  add('git', 'generate_changelog', { outputFile: 'output/CHANGELOG.md', writeToFile: true }, async (r, s) => {
    const changelog = await readFile(join(s.gitRoot, 'output', 'CHANGELOG.md'), 'utf8');
    assert.match(changelog, /# Changelog/);
    assert.match(changelog, /Unreleased|v1\.0\.0/);
    assert.match(changelog, /fixture feature/);
    assert.match(r.output, /Changelog 已生成/);
  }, {
    context: { approval: 'ask', confirm: async () => true },
    before: async (s) => {
      await s.git(['tag', 'v1.0.0']);
      await put(s.gitRoot, 'tracked.txt', 'feature\n');
      await s.git(['add', '--', 'tracked.txt']);
      await s.git(['commit', '-m', 'feat(core): add fixture feature']);
    },
  });
  add('git', 'generate_release_notes', { version: '1.1.0', from: 'v1.0.0' }, (r) => {
    assert.match(r.output, /1\.1\.0/);
    assert.match(r.output, /fixture feature/);
    assert.ok(r.data && typeof r.data === 'object');
  }, {
    context: { approval: 'ask', confirm: async () => true },
    before: async (s) => {
      await s.git(['tag', 'v1.0.0']);
      await put(s.gitRoot, 'tracked.txt', 'feature\n');
      await s.git(['add', '--', 'tracked.txt']);
      await s.git(['commit', '-m', 'feat(core): add fixture feature']);
    },
  });
  add('git', 'recommend_version', { currentVersion: '1.0.0' }, (r) => {
    assert.equal(r.data.nextVersion, '1.1.0');
    assert.match(r.output, /推荐版本/);
  }, { before: async (s) => {
    await put(s.gitRoot, 'tracked.txt', 'feature\n');
    await s.git(['add', '--', 'tracked.txt']);
    await s.git(['commit', '-m', 'feat(core): add fixture feature']);
  } });
  add('git', 'version_bump', { limit: 20 }, (r) => {
    assert.equal(r.data.suggested, '1.1.0');
    assert.equal(r.data.bump, 'minor');
    assert.match(r.output, /版本建议/);
  }, { before: async (s) => {
    await put(s.gitRoot, 'package.json', JSON.stringify({ name: 'offline-fixture', version: '1.0.0' }));
    await s.git(['add', '--', 'package.json']);
    await s.git(['commit', '-m', 'chore: add package fixture']);
    await put(s.gitRoot, 'tracked.txt', 'feature\n');
    await s.git(['add', '--', 'tracked.txt']);
    await s.git(['commit', '-m', 'feat(core): add fixture feature']);
  } });
  add('git', 'suggest_reviewers', { diff: 'diff --git a/tracked.txt b/tracked.txt\n--- a/tracked.txt\n+++ b/tracked.txt\n@@ -1 +1 @@\n-base\n+changed\n', max: 3 }, (r) => {
    assert.ok(r.data.suggestions.length >= 1);
    assert.match(r.output, /推荐评审人/);
    assert.match(r.output, /Offline Fixture/);
  });
  add('git', 'git_stash', { action: 'push' }, async (_r, s) => { assert.equal(await readFile(join(s.gitRoot, 'tracked.txt'), 'utf8'), 'base\n'); assert.equal(await s.git(['show', 'stash@{0}:tracked.txt']), 'stash change'); }, { before: (s) => put(s.gitRoot, 'tracked.txt', 'stash change\n') });
  add('git', 'git_restore', { paths: ['tracked.txt'], staged: true }, async (_r, s) => {
    assert.equal(await s.git(['diff', '--cached', '--name-only']), ''); assert.equal(await readFile(join(s.gitRoot, 'tracked.txt'), 'utf8'), 'unstage\n');
  }, { before: async (s) => { await put(s.gitRoot, 'tracked.txt', 'unstage\n'); await s.git(['add', '--', 'tracked.txt']); } });
  add('git', 'git_merge', { ref: 'fixture-merge', noFf: true }, async (_r, s) => {
    assert.equal(await readFile(join(s.gitRoot, 'merged.txt'), 'utf8'), 'merged\n');
    assert.match(await s.git(['log', '-1', '--format=%s']), /Merge|fixture merge/);
  }, { before: async (s) => {
    await s.git(['checkout', '-b', 'fixture-merge']);
    await put(s.gitRoot, 'merged.txt', 'merged\n');
    await s.git(['add', '--', 'merged.txt']);
    await s.git(['commit', '-m', 'fixture merge']);
    await s.git(['checkout', 'main']);
  } });
  add('git', 'git_fetch', { remote: 'origin', ref: 'main' }, async (_r, s) => {
    assert.equal(await s.git(['rev-parse', 'origin/main']), s.remoteSha);
  }, { before: async (s) => {
    const remote = join(s.gitRoot, 'remote.git');
    await git(s.gitRoot, ['init', '--bare', remote]);
    await s.git(['remote', 'add', 'origin', remote]);
    await s.git(['push', '-u', 'origin', 'main']);
    await s.git(['checkout', '-b', 'fixture-remote-update']);
    await put(s.gitRoot, 'fetch.txt', 'fetched\n');
    await s.git(['add', '--', 'fetch.txt']);
    await s.git(['commit', '-m', 'fixture remote fetch']);
    await s.git(['push', 'origin', 'fixture-remote-update:main']);
    s.remoteSha = await s.git(['rev-parse', 'HEAD']);
    await s.git(['checkout', 'main']);
  } });
  add('git', 'git_pull', { remote: 'origin', branch: 'main' }, async (_r, s) => {
    assert.equal(await readFile(join(s.gitRoot, 'pull.txt'), 'utf8'), 'pulled\n');
    assert.match(await s.git(['log', '-1', '--format=%s']), /fixture remote pull/);
  }, { before: async (s) => {
    const remote = join(s.gitRoot, 'remote.git');
    await git(s.gitRoot, ['init', '--bare', remote]);
    await s.git(['remote', 'add', 'origin', remote]);
    await s.git(['push', '-u', 'origin', 'main']);
    await s.git(['checkout', '-b', 'fixture-remote-pull']);
    await put(s.gitRoot, 'pull.txt', 'pulled\n');
    await s.git(['add', '--', 'pull.txt']);
    await s.git(['commit', '-m', 'fixture remote pull']);
    await s.git(['push', 'origin', 'fixture-remote-pull:main']);
    await s.git(['checkout', 'main']);
  } });
  add('git', 'git_cherry_pick', (s) => ({ commits: [s.cherryPickSha] }), async (_r, s) => {
    assert.equal(await readFile(join(s.gitRoot, 'picked.txt'), 'utf8'), 'picked\n');
    assert.match(await s.git(['log', '-1', '--format=%s']), /fixture cherry-pick/);
  }, { before: async (s) => {
    await s.git(['checkout', '-b', 'fixture-cherry-pick']);
    await put(s.gitRoot, 'picked.txt', 'picked\n');
    await s.git(['add', '--', 'picked.txt']);
    await s.git(['commit', '-m', 'fixture cherry-pick']);
    s.cherryPickSha = await s.git(['rev-parse', 'HEAD']);
    await s.git(['checkout', 'main']);
  } });
  add('git', 'git_reset', { ref: 'HEAD~1', mode: 'mixed' }, async (_r, s) => {
    assert.equal(await s.git(['log', '-1', '--format=%s']), 'fixture: initial');
    assert.equal(await readFile(join(s.gitRoot, 'reset.txt'), 'utf8'), 'after reset\n');
    assert.equal(await s.git(['diff', '--cached', '--name-only']), '');
  }, { before: async (s) => {
    await put(s.gitRoot, 'reset.txt', 'after reset\n');
    await s.git(['add', '--', 'reset.txt']);
    await s.git(['commit', '-m', 'fixture reset target']);
  } });

  add('command', 'env_get', { name: 'TOOL_RELIABILITY_FIXTURE' }, exact('TOOL_RELIABILITY_FIXTURE=fixture-value'));
  add('command', 'which_command', { command: 'node' }, async (r) => { assert.ok((await stat(r.data.path)).isFile()); assert.match(r.data.path, /node(?:\.exe)?$/i); });
  add('command', 'run_command', { command: `"${process.execPath}" probe.cjs`, timeoutMs: 3000 }, async (r, s) => {
    assert.match(r.output, /COMMAND_FIXTURE_OK/); assert.equal(await readFile(join(s.root, 'command-effect.txt'), 'utf8'), 'command-ok');
  }, { context: { approval: 'ask', confirm: async () => true } });
  add('command', 'run_script', { name: 'fixture-run', timeoutMs: 10000 }, matches(/RUN_SCRIPT_OK/), { context: { approval: 'ask', confirm: async () => true } });
  add('command', 'typecheck', { timeoutMs: 10000 }, matches(/TYPECHECK_OK/), { context: { approval: 'ask', confirm: async () => true } });
  add('command', 'run_tests', { timeoutMs: 10000 }, matches(/RUN_TESTS_OK/), { context: { approval: 'ask', confirm: async () => true } });
  add('command', 'lint', { fix: false, timeoutMs: 10000 }, matches(/LINT_OK/), { context: { approval: 'ask', confirm: async () => true } });
  add('command', 'poll_command', (s) => ({ jobId: s.jobId, waitMs: 1000 }), (r) => {
    assert.equal(r.data.status, 'completed');
    assert.match(r.output, /POLL_OK/);
  });

  add('testing', 'test_generate', { file: 'src/auth.ts', outputPath: 'output/auth.test.ts', framework: 'node:test' }, (r) => {
    assert.equal(r.data.entities.functions >= 1, true);
    assert.match(r.output, /Generated test skeleton/);
  }, { context: { approval: 'ask', confirm: async () => true } });
  add('testing', 'generate_tests', { file: 'src/auth.ts', framework: 'node-test', writeToFile: false }, (r) => {
    assert.ok(Array.isArray(r.data.functions));
    assert.ok(r.data.functions.some((fn) => fn.name === 'normalizeId'));
    assert.ok(r.data.functions.some((fn) => fn.name === 'loadUser'));
    assert.match(r.data.testCode, /describe\('normalizeId'/);
    assert.match(r.data.testCode, /node:test/);
    assert.match(r.output, /生成的测试代码/);
  }, { context: { approval: 'ask', confirm: async () => true } });
  add('testing', 'test_fix', {
    output: '✖ normalizeId handles null (2ms)\nAssertionError: Expected 1 but received 2\n    at test.js:1:1',
    testFile: 'src/auth.test.ts',
  }, (r) => {
    assert.equal(r.data.failures, 1);
    assert.match(r.output, /Found 1 test failure/);
  });

  const reject = (group, tool, input, verify, extra = {}) => rows.push({ id: `${group}/${tool}/${extra.label ?? 'reject'}`, group, tool, input, verify, kind: extra.kind ?? 'expected_rejection', ...extra });
  const invalid = (r, _s, timing) => { assert.equal(r.ok, false); assert.equal(r.outcome, 'invalid_input'); assert.equal(timing.implementationReached, false); };
  reject('protocol', '__reliability_missing_tool__', {}, (r, _s, t) => { assert.equal(r.ok, false); assert.match(r.output, /unknown tool/i); assert.equal(t.implementationReached, false); }, { kind: 'protocol' });
  reject('protocol', 'write_file', {}, invalid, { kind: 'protocol', label: 'missing-fields' });
  reject('protocol', 'number_sum', { numbers: 'wrong-type' }, invalid, { kind: 'protocol', label: 'wrong-type' });
  reject('protocol', 'read_file', { path: 'fixtures/lines.txt' }, (r, _s, t) => { assert.equal(r.outcome, 'cancelled'); assert.equal(r.ok, false); assert.equal(t.implementationReached, false); }, { kind: 'protocol', cancelled: true });
  reject('rejection', 'write_file', { path: 'denied.txt', content: 'denied' }, async (r, s, t) => { assert.equal(r.ok, false); assert.equal(r.outcome, 'blocked'); assert.equal(t.implementationReached, false); await absent(join(s.root, 'denied.txt')); }, { context: { approval: 'deny' } });
  reject('rejection', 'calculate', { expression: 'process.exit(1)' }, (r) => { assert.equal(r.ok, false); assert.match(r.output, /unsupported characters/); });
  reject('rejection', 'rename_file', { from: 'fixtures/lines.txt', to: 'fixtures/other.txt' }, async (r, s) => {
    assert.equal(r.ok, false); assert.match(r.output, /already exists/); assert.equal(await readFile(join(s.root, 'fixtures/lines.txt'), 'utf8'), 'alpha\nbeta\ngamma'); assert.equal(await readFile(join(s.root, 'fixtures/other.txt'), 'utf8'), 'alpha\nCHANGED\ngamma');
  });
  for (const tool of ['fetch_url', 'download_file', 'http_post']) reject('network', tool, (s) => ({ url: s.url, ...(tool === 'download_file' ? { to: 'forbidden-download.txt' } : {}), ...(tool === 'http_post' ? { body: 'fixture', contentType: 'text/plain' } : {}) }), async (r, s, t) => {
    assert.equal(r.ok, false); assert.equal(r.outcome, 'blocked'); assert.match(r.output, /loopback|private|SSRF/i);
    assert.equal(t.implementationReached, false); assert.equal(s.requests(), 0); await absent(join(s.root, 'forbidden-download.txt'));
  });
  return rows;
}

async function fixtureFiles(root) {
  const out = [];
  for (const entry of await readdir(root, { withFileTypes: true })) {
    const path = join(root, entry.name);
    if (entry.isDirectory()) out.push(...await fixtureFiles(path)); else if (entry.isFile()) out.push(path);
  }
  return out;
}

async function put(root, name, bytes) {
  const path = resolve(root, name);
  assert.ok(inside(root, path) && path !== root, `fixture path escaped workspace: ${name}`);
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, bytes);
}

const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');
const CSV = 'name,note\r\n"Doe, John","line1\nline2"\r\nJane,"say ""hi"""';
const CSV_ROWS = [['name', 'note'], ['Doe, John', 'line1\nline2'], ['Jane', 'say "hi"']];
const DOC_XML = '<?xml version="1.0"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:r><w:t>Fixture 世界 &amp; 42</w:t></w:r></w:p></w:body></w:document>';

async function seed(root) {
  const fixtures = {
    'fixtures/lines.txt': 'alpha\nbeta\ngamma',
    'fixtures/other.txt': 'alpha\nCHANGED\ngamma',
    'fixtures/data.json': JSON.stringify({ a: { b: [10, 20] }, active: true }),
    'fixtures/data.csv': CSV,
    'fixtures/nested/copy.txt': 'duplicate A',
    'fixtures/copy.txt': 'duplicate B',
    'fixtures/.hidden': 'hidden',
    'fixtures/settings.ini': '[server]\nport=8080',
    'fixtures/app.properties': 'app.name=fixture',
    'fixtures/config.toml': '[server]\nport = 8080',
    'fixtures/dot.png': PNG,
    'fixtures/text.pdf': [
      '%PDF-1.4',
      '1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj',
      '2 0 obj << /Type /Pages /Kids [3 0 R] /Count 1 >> endobj',
      '3 0 obj << /Type /Page /Parent 2 0 R /MediaBox [0 0 300 144] /Contents 4 0 R >> endobj',
      '4 0 obj << /Length 47 >>',
      'stream',
      'BT 12 Tf 20 100 Td (PDF Fixture) Tj ET',
      'endstream endobj',
      '%%EOF',
    ].join('\n'),
    'fixtures/archive.zip': fixtureZip([['hello.txt', 'ZIP 世界'], ['sub/data.json', '{"x":42}']]),
    'fixtures/document.docx': fixtureZip([['[Content_Types].xml', '<Types/>'], ['word/document.xml', DOC_XML]]),
    'src/auth.ts': [
      '// TODO: replace fixture parser when a real repository is available.',
      'export interface User { id: string; name: string; }',
      'export class BaseRepo {',
      '  protected normalize(id: string): string { return id.trim(); }',
      '}',
      'export class UserRepo extends BaseRepo {',
      '  getUser(id: string): User { return parseUser(this.normalize(id)); }',
      '}',
      'export function normalizeId(id: string): string { return id.trim(); }',
      'export function parseUser(id: string): User { return { id, name: "夹具用户" }; }',
      'export function loadUser(id: string): User { return parseUser(normalizeId(id)); }',
      'export const unusedExport = 42;',
      '',
    ].join('\n'),
    'src/api.ts': [
      "import { loadUser, User, normalizeId } from './auth';",
      'export function handleUser(id: string): User { return loadUser(id); }',
      '',
    ].join('\n'),
    'src/naming.ts': 'export function bad_name(value: string) { return value; }\n',
    'src/perf.ts': [
      "import { readFileSync } from 'node:fs';",
      'export function slowFixture(values: number[]): number {',
      '  const text = readFileSync("fixtures/lines.txt", "utf8");',
      '  let total = text.length;',
      '  for (const left of values) {',
      '    for (const right of values) total += left * right;',
      '  }',
      '  return total;',
      '}',
      '',
    ].join('\n'),
    'src/duplicate.ts': [
      "import { readFileSync } from 'node:fs';",
      'export function duplicateFixture(values: number[]): number {',
      '  const text = readFileSync("fixtures/lines.txt", "utf8");',
      '  let total = text.length;',
      '  for (const left of values) {',
      '    for (const right of values) total += left * right;',
      '  }',
      '  return total;',
      '}',
      '',
    ].join('\n'),
    'src/bench.mjs': [
      'export function add(left, right) { return left + right; }',
      '',
    ].join('\n'),
    'src/security.ts': [
      'export function unsafeFixture(input: string): string {',
      '  return eval(input) as string;',
      '}',
      '',
    ].join('\n'),
    'src/documented.ts': [
      '/** Return a documented greeting. */',
      'export function documentedGreeting(name: string): string {',
      '  return `Hello ${name}`;',
      '}',
      '',
    ].join('\n'),
    'src/refactor-target.ts': [
      'export function computeFixture(value: number): number {',
      '  const doubled = value * 2;',
      '  const result = doubled + 1;',
      '  return result;',
      '}',
      '',
    ].join('\n'),
    'src/rename-target.ts': [
      'export function oldName(value: string): string { return value.trim(); }',
      'export function useOld(value: string): string { return oldName(value); }',
      '',
    ].join('\n'),
    '.env.example': 'FIXTURE_API_URL=https://fixture.invalid\nFIXTURE_TOKEN=example\n',
    '.env': 'FIXTURE_API_URL=https://local.invalid\nFIXTURE_TOKEN=local\n',
    'src/env.ts': [
      'export function fixtureEndpoint(): string {',
      '  return process.env.FIXTURE_API_URL ?? "http://localhost";',
      '}',
      '',
    ].join('\n'),
    'fixtures/openapi.json': JSON.stringify({
      openapi: '3.0.0',
      info: { title: 'Fixture API', version: '1.0.0' },
      paths: {},
      components: { schemas: {
        User: { type: 'object', required: ['id'], properties: { id: { type: 'string' }, active: { type: 'boolean' } } },
        UserList: { type: 'array', items: { $ref: '#/components/schemas/User' } },
      } },
    }, null, 2),
    'src/cycle-a.ts': [
      "import { cycleB } from './cycle-b';",
      'export function cycleA(): string { return cycleB(); }',
      '',
    ].join('\n'),
    'src/cycle-b.ts': [
      "import { cycleA } from './cycle-a';",
      'export function cycleB(): string { return cycleA(); }',
      '',
    ].join('\n'),
    'package.json': JSON.stringify({
      name: 'offline-fixture',
      private: true,
      workspaces: ['packages/*'],
      scripts: {
        probe: 'node probe.cjs',
        'fixture-run': 'node -e "console.log(\'RUN_SCRIPT_OK\')"',
        typecheck: 'node -e "console.log(\'TYPECHECK_OK\')"',
        test: 'node -e "console.log(\'RUN_TESTS_OK\')"',
        lint: 'node -e "console.log(\'LINT_OK\')"',
      },
    }),
    'packages/core/package.json': JSON.stringify({ name: '@fixture/core', version: '1.0.0', main: 'src/index.ts', scripts: { probe: 'node probe.cjs' } }),
    'packages/core/src/index.ts': 'export function coreValue(): string { return "core"; }\n',
    'packages/core/probe.cjs': 'console.log("CORE_PROBE_OK");\n',
    'packages/app/package.json': JSON.stringify({ name: '@fixture/app', version: '1.0.0', private: true, main: 'src/index.ts', scripts: { probe: 'node probe.cjs' }, dependencies: { '@fixture/core': 'workspace:*' } }),
    'packages/app/src/index.ts': "import { coreValue } from '@fixture/core';\nexport function appValue(): string { return coreValue(); }\n",
    'packages/app/probe.cjs': 'console.log("APP_PROBE_OK");\n',
    'fixtures/lock-before.json': JSON.stringify({ lockfileVersion: 3, packages: { 'node_modules/fixture-a': { version: '1.0.0' }, 'node_modules/fixture-b': { version: '2.0.0' } } }),
    'fixtures/lock-after.json': JSON.stringify({ lockfileVersion: 3, packages: { 'node_modules/fixture-a': { version: '1.1.0' }, 'node_modules/fixture-c': { version: '3.0.0' } } }),
    'probe.cjs': 'const fs = require("node:fs"); fs.writeFileSync("command-effect.txt", "command-ok"); console.log("COMMAND_FIXTURE_OK");',
  };
  for (const [name, bytes] of Object.entries(fixtures)) await put(root, name, bytes);
  await mkdir(join(root, 'fixtures', 'empty'), { recursive: true });
}

async function git(root, args) {
  const started = performance.now();
  try {
    const result = await exec('git', args, { cwd: root, timeout: 5000, maxBuffer: 1024 * 1024, windowsHide: true });
    if (process.send) await emit({ type: 'fixture_command', command: 'git', args, cwd: root, stdout: result.stdout, stderr: result.stderr, exitCode: 0, elapsedMs: performance.now() - started });
    return result.stdout.trim();
  } catch (error) {
    if (process.send) await emit({ type: 'fixture_command', command: 'git', args, cwd: root, stdout: error.stdout, stderr: error.stderr, exitCode: error.code, signal: error.signal, error: errorText(error), elapsedMs: performance.now() - started });
    throw error;
  }
}

async function seedGit(root) {
  await git(root, ['init', '-b', 'main']);
  await git(root, ['config', 'user.name', 'Offline Fixture']);
  await git(root, ['config', 'user.email', 'fixture@example.invalid']);
  await git(root, ['config', 'commit.gpgsign', 'false']);
  await git(root, ['config', 'core.autocrlf', 'false']);
  await put(root, 'tracked.txt', 'base\n');
  await git(root, ['add', '--', 'tracked.txt']);
  await git(root, ['commit', '-m', 'fixture: initial']);
}

function emit(message) {
  return new Promise((resolveEmit, reject) => process.send(message, (e) => e ? reject(e) : resolveEmit()));
}

async function worker(config) {
  const { entry, root, group, repeat, timeoutMs } = config;
  const { createDefaultToolRegistry } = await import(pathToFileURL(entry).href);
  const registry = createDefaultToolRegistry();
  const tools = registry.list().map((t) => ({ name: t.name, risk: t.risk, aliases: t.aliases ?? [] }));
  await emit({ type: 'inventory', tools });
  if (group === 'inventory') return;
  await emit({ type: 'phase', phase: 'fixture_setup' });
  await seed(root);
  const rows = buildMatrix().filter((r) => r.group === group);
  if (group === 'git') {
    try { await git(root, ['--version']); }
    catch (e) {
      for (const row of rows) await emit({ type: 'record', record: { ...descriptor(row, repeat), attempted: false, status: 'unavailable', reason: errorText(e), phase: 'preflight' } });
      return;
    }
  }
  let requests = 0, server;
  const state = { root, git: (args) => git(root, args) };
  if (group === 'network') {
    server = createServer((_request, response) => { requests += 1; response.writeHead(200, { 'content-type': 'text/plain' }); response.end('LOCAL_FIXTURE'); });
    await new Promise((res, rej) => { server.once('error', rej); server.listen(0, '127.0.0.1', res); });
    state.url = `http://127.0.0.1:${server.address().port}/fixture`;
    state.requests = () => requests;
  }
  try {
    for (const row of rows) {
      const desc = descriptor(row, repeat);
      if (!registry.get(row.tool) && row.tool !== '__reliability_missing_tool__') {
        await emit({ type: 'record', record: { ...desc, attempted: false, status: 'missing_tool', reason: 'not registered in selected build' } });
        continue;
      }
      await emit({ type: 'phase', phase: 'case_setup', id: row.id });
      try {
        if (group === 'git') {
          state.gitRoot = await mkdtemp(join(root, 'repository-'));
          state.git = (args) => git(state.gitRoot, args);
          if (row.tool !== 'git_init') await seedGit(state.gitRoot);
        }
        if (row.tool === 'poll_command') {
          const { CommandJobManager } = await import(pathToFileURL(join(dirname(entry), '..', 'safety', 'commandJobs.js')).href);
          state.commandJobs = new CommandJobManager();
          const started = state.commandJobs.start({
            command: `"${process.execPath}" -e "console.log('POLL_OK')"`,
            cwd: root,
            timeoutMs: 10_000,
          });
          state.jobId = started.jobId;
        }
        await row.before?.(state);
      }
      catch (e) {
        await emit({ type: 'record', record: { ...desc, attempted: false, status: 'setup_failed', reason: errorText(e) } });
        continue;
      }
      const input = typeof row.input === 'function' ? row.input(state) : row.input;
      let implementationReached = false;
      const controller = new AbortController();
      const customContext = typeof row.context === 'function' ? row.context(state) : row.context;
      const context = {
        workspaceRoot: group === 'git' ? state.gitRoot : root, approval: 'auto', locale: 'en', signal: controller.signal,
        hooks: {
          beforeTool: async () => { implementationReached = true; await emit({ type: 'entered' }); },
          afterTool: async () => {}, onError: async () => {},
        },
        commandJobs: state.commandJobs,
        ...customContext,
      };
      if (row.cancelled) controller.abort();
      if (group === 'network') context.networkAllowlist = ['127.0.0.1'];
      await emit({ type: 'call_start', record: { ...desc, input, context: { approval: context.approval, networkAllowlist: context.networkAllowlist }, attempted: true, implementationReached: false, startedAt: new Date().toISOString() } });
      const start = performance.now(), wallStart = Date.now();
      const timer = setTimeout(() => controller.abort(), timeoutMs);
      let rawResult, reason, status = 'passed', assertionPassed = false;
      try {
        rawResult = await registry.execute(row.tool, input, context);
        await emit({ type: 'raw_result', rawResult, implementationReached });
        assert.equal(typeof rawResult?.ok, 'boolean', 'result.ok must be boolean');
        assert.equal(typeof rawResult?.output, 'string', 'result.output must be string');
        if (row.kind === 'positive') {
          assert.equal(rawResult.ok, true, rawResult.output);
          assert.equal(implementationReached, true, 'implementation was never entered');
        }
        await row.verify(rawResult, state, { wallStart, wallEnd: Date.now(), implementationReached });
        if (performance.now() - start > timeoutMs) throw new Error(`call exceeded ${timeoutMs}ms deadline`);
        assertionPassed = true;
      } catch (e) {
        reason = errorText(e);
        status = rawResult?.ok === false ? 'tool_failed' : 'assertion_failed';
        if (controller.signal.aborted && !row.cancelled) status = 'timeout';
      } finally { clearTimeout(timer); }
      await emit({ type: 'record', record: {
        ...desc, input, attempted: true, implementationReached, rawResult, assertionPassed, status,
        reason, elapsedMs: performance.now() - start, finishedAt: new Date().toISOString(),
      } });
    }
  } finally {
    if (state.commandJobs) await state.commandJobs.close();
    if (server) { server.closeAllConnections(); await new Promise((res) => server.close(res)); }
  }
}

function descriptor(row, repeat) {
  return { id: `${row.id}#${repeat}`, caseId: row.id, group: row.group, tool: row.tool, kind: row.kind, repeat,
    oracle: row.oracle ?? row.verify.oracle ?? row.verify.toString() };
}

function isolatedEnv(root) {
  const env = { ...process.env };
  for (const key of Object.keys(env)) {
    if (/proxy/i.test(key) || /^(GIT_|NODE_OPTIONS$|NODE_PATH$)/i.test(key)) delete env[key];
  }
  return { ...env, HOME: root, USERPROFILE: root, XDG_CONFIG_HOME: join(root, 'config'),
    XDG_CACHE_HOME: join(root, 'cache'), APPDATA: join(root, 'appdata'), LOCALAPPDATA: join(root, 'localappdata'),
    TMPDIR: root, TEMP: root, TMP: root, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: join(root, 'empty-gitconfig'),
    GIT_TERMINAL_PROMPT: '0', GIT_AUTHOR_DATE: '2024-01-01T00:00:00Z', GIT_COMMITTER_DATE: '2024-01-01T00:00:00Z',
    NO_PROXY: '*', no_proxy: '*', TOOL_RELIABILITY_FIXTURE: 'fixture-value', TZ: 'UTC' };
}

async function stopTree(child) {
  if (!child.pid) return;
  if (process.platform === 'win32') {
    try { await exec('taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, timeout: 5000 }); return; }
    catch { child.kill('SIGKILL'); }
  } else {
    try { process.kill(-child.pid, 'SIGKILL'); } catch { child.kill('SIGKILL'); }
  }
}

async function runGroup(config, onEvent) {
  const started = performance.now(), records = [], infrastructureErrors = [];
  let pending, pendingStarted, timer, tools, timedOut = false, phase = 'import', doneReceived = false, terminating = false;
  const child = fork(SELF, ['--worker'], { cwd: config.root, env: isolatedEnv(config.root),
    execArgv: [], stdio: ['ignore', 'pipe', 'pipe', 'ipc'], detached: process.platform !== 'win32', windowsHide: true,
    serialization: 'advanced' });
  const logs = { stdout: '', stderr: '' };
  // Complete stream bytes live in events.jsonl. Bound the embedded summary.
  const logPreviewLimit = 65536;
  for (const stream of ['stdout', 'stderr']) child[stream].on('data', (chunk) => {
    if (logs[stream].length < logPreviewLimit) logs[stream] += chunk.toString().slice(0, logPreviewLimit - logs[stream].length);
    onEvent({ type: 'process_output', stream, text: chunk.toString() });
  });
  const terminate = (reason, ms) => {
      if (terminating) return;
      terminating = true; timedOut = true;
      if (pending) {
        const record = { ...pending, status: 'timeout', assertionPassed: false, elapsedMs: performance.now() - pendingStarted, watchdogLimitMs: ms,
          reason: `${reason} during ${phase} after ${ms}ms` };
        records.push(record); onEvent({ type: 'record', record }); pending = undefined;
      }
      infrastructureErrors.push(`${reason} during ${phase}`);
      void stopTree(child);
  };
  const budgetTimer = setTimeout(() => terminate('global deadline terminated worker', config.budgetMs), config.budgetMs ?? config.maxRunMs);
  const arm = (ms) => {
    clearTimeout(timer);
    timer = setTimeout(() => terminate('parent watchdog terminated worker', ms), ms);
  };
  arm(config.setupTimeoutMs);
  child.on('message', (message) => {
    if (terminating) return;
    onEvent(message);
    if (message.type === 'inventory') tools = message.tools;
    if (message.type === 'phase') { phase = message.phase; arm(config.setupTimeoutMs); }
    if (message.type === 'call_start') { pending = message.record; pendingStarted = performance.now(); phase = 'registry.execute'; arm(config.timeoutMs); }
    if (message.type === 'entered' && pending) pending.implementationReached = true;
    if (message.type === 'raw_result' && pending) { pending.rawResult = message.rawResult; pending.implementationReached = message.implementationReached; phase = 'semantic_verification'; }
    if (message.type === 'record') { records.push(message.record); pending = undefined; phase = 'between_cases'; arm(config.setupTimeoutMs); }
    if (message.type === 'fatal') infrastructureErrors.push(message.error);
    if (message.type === 'done') { doneReceived = true; phase = 'shutdown'; arm(3000); }
  });
  child.send(config);
  const termination = await new Promise((res) => {
    child.once('error', (e) => { infrastructureErrors.push(errorText(e)); res({ code: null, signal: null }); });
    child.once('close', (code, signal) => res({ code, signal }));
  });
  clearTimeout(timer);
  clearTimeout(budgetTimer);
  if (pending) {
    const record = { ...pending, status: 'worker_crashed', assertionPassed: false, reason: `worker exited ${json(termination)}` };
    records.push(record); onEvent({ type: 'record', record });
  }
  if (!doneReceived && !timedOut) infrastructureErrors.push(`worker did not complete: ${json(termination)}`);
  return { group: config.group, repeat: config.repeat, records, tools, logs, termination,
    infrastructureErrors, timedOut, elapsedMs: performance.now() - started };
}

async function compiledManifest(root) {
  const entries = [];
  async function walk(dir) {
    for (const entry of (await readdir(dir, { withFileTypes: true })).sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0)) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) await walk(path);
      else if (entry.isFile() && entry.name.endsWith('.js')) {
        const bytes = await readFile(path), info = await stat(path);
        entries.push({ path: relative(root, path).replaceAll('\\', '/'), sha256: sha256(bytes), bytes: bytes.length, modifiedAt: info.mtime.toISOString() });
      }
    }
  }
  await walk(root);
  entries.sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
  return { root, sha256: sha256(json(entries.map(({ path, sha256: digest }) => ({ path, sha256: digest })))), files: entries };
}

async function resolveEntry(path) {
  const absolute = resolve(path);
  if ((await stat(absolute)).isFile()) return absolute;
  for (const candidate of [join(absolute, 'src', 'tools', 'index.js'), join(absolute, 'tools', 'index.js')]) if (existsSync(candidate)) return candidate;
  throw new Error(`No compiled tools/index.js in ${absolute}; build the CLI before running this script.`);
}

function uncoveredReason(tool, records) {
  const planned = records.filter((r) => r.tool === tool.name && r.kind === 'positive');
  if (planned.length) return planned.map((r) => r.reason ?? r.status).join('; ');
  if (tool.risk === 'network') return 'No external requests permitted; native HTTP tools reject loopback fixtures under SSRF policy. Rejection checks are separate.';
  if (/computer|background_|gui|excel_automate|disk_info|process_memory/.test(tool.name)) return 'Native GUI, host inspection, or external application dependency excluded from offline workspace fixture scope.';
  if (/convert_to_pdf|pdf_to_text|image_/.test(tool.name)) return 'Requires external converter/parser or native dependency; no functional fixture in this matrix.';
  if (/ai|explain|generate_tests|review_code|spawn_subagent|semantic/.test(tool.name)) return 'Requires model/runtime service or index fixture beyond this offline matrix.';
  return 'No semantic offline fixture in this matrix; untested, not a success.';
}

function parseArgs(argv) {
  const options = { dist: join(REPO, 'dist'), repeats: 2, timeoutMs: 10000, setupTimeoutMs: 20000, maxRunMs: 300000, minCalls: 200, minTools: 50 };
  const flags = { '--dist': 'dist', '--repeats': 'repeats', '--timeout-ms': 'timeoutMs', '--setup-timeout-ms': 'setupTimeoutMs', '--max-run-ms': 'maxRunMs' };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (['--help', '--self-test', '--plan'].includes(arg)) options[arg.slice(2)] = true;
    else if (flags[arg]) {
      const value = argv[++i];
      if (value === undefined) throw new Error(`Missing value for ${arg}`);
      options[flags[arg]] = arg === '--dist' ? resolve(value) : Number(value);
    } else throw new Error(`Unknown argument ${arg}`);
  }
  for (const key of ['repeats', 'timeoutMs', 'setupTimeoutMs', 'maxRunMs']) assert.ok(Number.isSafeInteger(options[key]) && options[key] > 0, `${key} must be a positive integer`);
  assert.ok(options.repeats <= 5, 'repeats capped at 5; no unbounded retries');
  assert.ok(options.timeoutMs <= 60000 && options.setupTimeoutMs <= 60000 && options.maxRunMs <= 900000, 'deadline exceeds bounded limits');
  return options;
}

export function runSelfTests() {
  const pass = { kind: 'positive', tool: 'alpha', attempted: true, status: 'passed', assertionPassed: true, implementationReached: true, rawResult: { ok: true } };
  const records = [pass, { ...pass }, { ...pass, tool: 'beta', rawResult: { ok: false }, status: 'tool_failed', assertionPassed: false },
    { ...pass, tool: 'gamma', rawResult: { ok: true }, status: 'assertion_failed', assertionPassed: false },
    { ...pass, tool: 'delta', rawResult: { ok: false }, status: 'tool_failed', implementationReached: false, assertionPassed: false },
    { ...pass, tool: 'missing', attempted: false, status: 'unavailable' },
    { ...pass, kind: 'expected_rejection', tool: 'delta', rawResult: { ok: false }, implementationReached: false },
    { ...pass, kind: 'protocol', tool: '__missing__', rawResult: { ok: false }, implementationReached: false }];
  const metrics = summarizeResults(records, ['alpha', 'beta', 'gamma', 'delta', 'missing', 'untested']);
  assert.equal(metrics.registryToolCount, 6); assert.equal(metrics.coveredToolCount, 4);
  assert.equal(metrics.positive.numerator, 2); assert.equal(metrics.positive.denominator, 5);
  assert.equal(metrics.positive.repeatCalls, 1); assert.equal(metrics.positive.notRun, 1);
  assert.equal(metrics.expected_rejection.numerator, 1); assert.equal(metrics.protocol.numerator, 1);
  assert.equal(metrics.verifiedToolCount, 1); assert.equal(metrics.actualRegistryCalls, 7);
  assert.equal(assessRun(metrics).exitCode, 1);
  assert.equal(summarizeResults([], []).positive.successRate, null);
  const zip = fixtureZip([['hello.txt', '世界'], ['sub/a', '42']]);
  assert.equal(inspectZip(zip).get('hello.txt').toString(), '世界');
  const corrupt = Buffer.from(zip); corrupt[39] ^= 1;
  assert.throws(() => inspectZip(corrupt), /CRC/);
  assert.equal(inside(REPO, join(REPO, 'scripts')), true); assert.equal(inside(REPO, resolve(REPO, '..')), false);
  const matrix = buildMatrix();
  assert.ok(matrix.filter((r) => r.kind === 'positive').length * 2 >= 200);
  assert.ok(new Set(matrix.filter((r) => r.kind === 'positive').map((r) => r.tool)).size >= 50);
  assert.equal(new Set(matrix.map((r) => r.id)).size, matrix.length, 'duplicate case IDs');
  for (const row of matrix) assert.equal(typeof row.verify, 'function', `${row.id} lacks a semantic oracle`);
  assert.throws(() => exact('expected')({ ok: true, output: 'wrong' }));
  return { status: 'passed', scope: 'runner metrics, ZIP integrity oracle, matrix structure only; no registry calls', positiveFixtures: matrix.filter((r) => r.kind === 'positive').length, uniquePositiveTools: new Set(matrix.filter((r) => r.kind === 'positive').map((r) => r.tool)).size };
}

export async function main(argv = process.argv.slice(2)) {
  const options = parseArgs(argv);
  if (options.help) { console.log('node scripts/tool-reliability.mjs [--dist dist | compiled/tools/index.js] [--repeats 2] [--timeout-ms 10000] [--setup-timeout-ms 20000] [--max-run-ms 300000]\n--self-test: runner-only assertions, no build/import/tool calls\n--plan: list fixtures without executing\nReports and raw JSONL: out/autonomy-reliability-review/<unique-run>/\nExit 0 requires >=200 positive calls, >=50 tools, all semantic/protocol assertions passing, no omissions or infrastructure failures.'); return 0; }
  if (options['self-test']) { console.log(JSON.stringify(runSelfTests(), null, 2)); return 0; }
  const matrix = buildMatrix();
  if (options.plan) { console.log(JSON.stringify({ measured: false, repeats: options.repeats, positiveCalls: matrix.filter((r) => r.kind === 'positive').length * options.repeats, uniquePositiveTools: new Set(matrix.filter((r) => r.kind === 'positive').map((r) => r.tool)).size, cases: matrix.map((r) => descriptor(r, 1)) }, null, 2)); return 0; }
  await mkdir(REPORT_ROOT, { recursive: true });
  const reportDir = await mkdtemp(join(REPORT_ROOT, `${new Date().toISOString().replace(/[:.]/g, '-')}-`));
  const scratch = await mkdtemp(join(tmpdir(), 'zcode-tool-reliability-'));
  const logPath = join(reportDir, 'events.jsonl'), records = [], workers = [], infrastructureErrors = [];
  const startedAt = new Date().toISOString(), start = performance.now();
  const event = (e) => appendFileSync(logPath, `${json({ at: new Date().toISOString(), ...e })}\n`);
  let entry, before, after, inventory = [];
  const groups = [...new Set(matrix.map((r) => r.group))], quarantined = new Set();
  try {
    entry = await resolveEntry(options.dist);
    before = await compiledManifest(resolve(dirname(entry), '..'));
    const invRoot = join(scratch, 'inventory'); await mkdir(invRoot);
    const inv = await runGroup({ ...options, budgetMs: Math.max(1, options.maxRunMs - (performance.now() - start)), entry, root: invRoot, group: 'inventory', repeat: 0 }, event);
    workers.push(inv); infrastructureErrors.push(...inv.infrastructureErrors);
    inventory = inv.tools ?? [];
    if (!inventory.length) throw new Error('compiled registry inventory unavailable');
    event({ type: 'plan', options, entry, scratch, cases: matrix.map((r) => descriptor(r, 1)) });
    for (let repeat = 1; repeat <= options.repeats; repeat += 1) {
      for (const group of groups) {
        const planned = matrix.filter((r) => r.group === group);
        if (quarantined.has(group) || performance.now() - start >= options.maxRunMs) {
          for (const row of planned) records.push({ ...descriptor(row, repeat), attempted: false, status: 'not_run', reason: quarantined.has(group) ? 'group quarantined after hard timeout; no retry' : 'global deadline exhausted' });
          continue;
        }
        const root = join(scratch, `${repeat}-${group}`); assert.ok(inside(scratch, root)); await mkdir(root);
        const remaining = options.maxRunMs - (performance.now() - start);
        const result = await runGroup({ ...options, budgetMs: Math.max(1, remaining), setupTimeoutMs: Math.min(options.setupTimeoutMs, Math.max(1, remaining)), entry, root, group, repeat }, event);
        workers.push(result); records.push(...result.records); infrastructureErrors.push(...result.infrastructureErrors.map((e) => `${group}#${repeat}: ${e}`));
        if (result.timedOut) quarantined.add(group);
        const seen = new Set(result.records.map((r) => r.caseId));
        for (const row of planned) if (!seen.has(row.id)) records.push({ ...descriptor(row, repeat), attempted: false, status: 'not_run', reason: 'worker exited before this fixture' });
        console.log(`${group}#${repeat}: ${result.records.filter((r) => r.status === 'passed').length}/${planned.length} passed`);
      }
    }
    after = await compiledManifest(resolve(dirname(entry), '..'));
  } catch (e) { infrastructureErrors.push(errorText(e)); event({ type: 'runner_error', error: errorText(e) }); }
  const seenIds = new Set(records.map((r) => r.id));
  for (let repeat = 1; repeat <= options.repeats; repeat += 1) for (const row of matrix) {
    const d = descriptor(row, repeat);
    if (!seenIds.has(d.id)) records.push({ ...d, attempted: false, status: 'not_run', reason: 'run did not reach this fixture' });
  }
  const metrics = summarizeResults(records, inventory.map((t) => t.name));
  const buildChanged = Boolean(before && after && before.sha256 !== after.sha256);
  const verdict = assessRun(metrics, { infrastructureErrors, buildChanged });
  const readMetadata = async (path) => { try { return sha256(await readFile(path)); } catch (e) { return { error: errorText(e) }; } };
  const packageInfo = JSON.parse(await readFile(join(REPO, 'package.json'), 'utf8'));
  const gitRead = async (args) => { try { return await git(REPO, args); } catch (e) { return { error: errorText(e) }; } };
  const report = {
    schemaVersion: 1, measurement: 'actual registry.execute offline fixture calls', startedAt, finishedAt: new Date().toISOString(),
    elapsedMs: performance.now() - start, options, verdict, metrics,
    policy: { functionSuccess: 'positive + implementation entered + ok:true + semantic assertion passed',
      denominator: 'all attempted positive registry.execute calls, including policy/env errors and timeouts; no adaptive retries',
      coverage: 'coveredToolCount counts distinct positive attempts; verifiedToolCount requires at least one semantically verified positive. repeatCalls is repetitions by tool; repeatFixtureCalls is repetitions of the same fixture.',
      unattempted: 'explicit notRun/uncovered; causes nonzero exit, never counted as success',
      network: 'loopback fixture refusal checks only; no external traffic, no policy mocks',
      isolation: 'each group/repeat in mkdtemp descendant; child cwd/home/temp/git config isolated',
      scope: 'tool invocation reliability, not agent autonomy, native GUI, background interaction, or Blender',
      statisticalLimit: 'fixed deterministic fixture repetitions; empirical fixture rate, not a population reliability guarantee' },
    build: { package: packageInfo.name, version: packageInfo.version, entry, node: process.version, platform: process.platform, arch: process.arch,
      commit: await gitRead(['rev-parse', 'HEAD']), dirty: await gitRead(['status', '--porcelain']),
      runnerSha256: await readMetadata(SELF), packageSha256: await readMetadata(join(REPO, 'package.json')),
      lockfileSha256: await readMetadata(join(REPO, 'package-lock.json')),
      sourceRegistrySha256: await readMetadata(join(REPO, 'src', 'tools', 'registry.ts')),
      sourceTypesSha256: await readMetadata(join(REPO, 'src', 'tools', 'types.ts')),
      sourceIndexSha256: await readMetadata(join(REPO, 'src', 'tools', 'index.ts')),
      compiledBefore: before, compiledAfter: after, buildChanged },
    registry: inventory, records,
    failures: records.filter((r) => r.attempted && r.status !== 'passed'),
    unattempted: records.filter((r) => !r.attempted),
    uncovered: inventory.filter((t) => !metrics.positive.tools.includes(t.name)).map((t) => ({ ...t, reason: uncoveredReason(t, records) })),
    infrastructureErrors, workers: workers.map(({ records: _r, tools: _t, ...other }) => other),
    artifacts: { reportDir, rawEvents: logPath, scratch, scratchPreserved: true,
      recovery: 'No original files modified. Fixtures retained under scratch for inspection; remove that exact directory manually after review.' },
  };
  const reportPath = join(reportDir, 'report.json');
  await writeFile(reportPath, JSON.stringify(report, null, 2));
  const reopened = JSON.parse(await readFile(reportPath, 'utf8'));
  assert.equal(reopened.metrics.actualRegistryCalls, metrics.actualRegistryCalls);
  console.log(JSON.stringify({ report: reportPath, positive: metrics.positive, coveredToolCount: metrics.coveredToolCount, registryToolCount: metrics.registryToolCount, verdict }, null, 2));
  return verdict.exitCode;
}

if (process.argv[2] === '--worker' && process.send) {
  process.once('message', async (config) => {
    try { await worker(config); await emit({ type: 'done' }); process.exit(0); }
    catch (e) { await emit({ type: 'fatal', error: errorText(e), stack: e?.stack }); process.exit(1); }
  });
} else if (process.argv[1] && resolve(process.argv[1]) === SELF) {
  main().then((code) => { process.exitCode = code; }, (e) => { console.error(errorText(e)); process.exitCode = 1; });
}
