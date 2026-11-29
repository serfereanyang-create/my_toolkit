'use strict';

const assert = require('node:assert/strict');
const path = require('node:path');
const { test } = require('node:test');
const { findHistoryPresentation } = require('../electron/artifact-history.cjs');

const OWNER = { sessionId: 'sess_history', workspaceRoot: path.resolve('历史恢复工作区') };

function call(tool, input, data, extra = {}) {
  return { tool, input, ok: true, data, id: 'duplicate-id', createdAt: '2026-11-02T00:00:00Z', ...extra };
}

function record(toolCalls, extra = {}) {
  return { id: OWNER.sessionId, workspaceRoot: OWNER.workspaceRoot, toolCalls, ...extra };
}

function file(filePath, extra = {}) {
  return call('create_docx', { path: filePath }, undefined, extra);
}

function open(browserId, filePath, extra = {}) {
  return call('background_browser_open', filePath === undefined ? {} : { path: filePath },
    { browserId, ...(filePath === undefined ? { url: 'https://example.com/page' } : { path: filePath }) }, extra);
}

function close(browserId, extra = {}) {
  return call('background_browser_close', { browserId }, { browserId }, extra);
}

function accessor(value, name, observe) {
  return Object.defineProperty(value, name, { get() { observe(); throw new Error('Getter executed'); } });
}

test('exports an async structured history lookup and returns null for empty history', async () => {
  const result = findHistoryPresentation(record([]), OWNER);
  assert.equal(typeof result.then, 'function');
  assert.equal(await result, null);
});

test('the real nested app screenshot result restores a file without reading image bytes', async () => {
  const image = { mediaType: 'image/png', path: '.aicode/screenshots/app-restored.png' };
  Object.defineProperty(image, 'data', { get() { throw new Error('image bytes must not be retained by recovery'); } });
  const target = await findHistoryPresentation(record([
    call('background_app_screenshot', { appId: 'app' }, { appId: 'app', windowId: 2, computerImage: image }),
    call('background_app_close', { appId: 'app' }, {}),
  ]), OWNER);
  assert.equal(target?.path, image.path);
  assert.equal(target?.kind, 'file');
  assert.deepEqual(target.appFrame, { appId: 'app', windowId: 2 });
});

test('long histories retain the local file association when revisiting an earlier browser', async () => {
  const calls = Array.from({ length: 129 }, (_unused, index) => open(`browser-${index}`, `page-${index}.html`));
  calls.push(call('background_browser_inspect', { browserId: 'browser-0' }, { browserId: 'browser-0' }));
  const target = await findHistoryPresentation(record(calls), OWNER);
  assert.equal(target.kind, 'browser');
  assert.equal(target.browserId, 'browser-0');
  assert.equal(target.path, 'page-0.html');
});

test('replays input-only saved tool calls and returns the raw final file target', async () => {
  const target = await findHistoryPresentation(record([file('first.docx'), file('最终报告.docx')]), OWNER);
  assert.deepEqual(target, { kind: 'file', path: '最终报告.docx', ...OWNER, tool: 'create_docx', callId: 'history-1' });
});

test('structured result paths take priority and destination tools use their proper input fields', async () => {
  const cases = [
    call('create_docx', { path: 'requested.docx' }, { path: 'actual.docx' }),
    call('rename_file', { from: 'old.pdf', to: 'renamed.pdf' }),
    call('copy_file', { from: 'old.png', to: 'copied.png' }),
    call('convert_to_pdf', { path: 'source.docx', output: 'converted.pdf' }),
    call('convert_image', { path: 'source.png', output_path: 'converted.webp' }),
    call('background_browser_download', {}, { path: 'downloads/saved.pdf' }),
  ];
  const expected = ['actual.docx', 'renamed.pdf', 'copied.png', 'converted.pdf', 'converted.webp', 'downloads/saved.pdf'];
  for (const [index, savedCall] of cases.entries()) {
    const target = await findHistoryPresentation(record([savedCall]), OWNER);
    assert.equal(target.path, expected[index]);
    assert.equal(target.kind, 'file');
  }
});

test('all supported document, image, HTML and media types survive replay', async () => {
  for (const extension of ['docx', 'xlsx', 'pptx', 'pdf', 'png', 'svg', 'html', 'htm', 'mp3', 'mp4']) {
    const filePath = `results/final.${extension}`;
    const target = await findHistoryPresentation(record([call('write_file', { path: filePath })]), OWNER);
    assert.equal(target.path, filePath);
  }
});

test('saved array order wins over timestamps and duplicate or missing record IDs', async () => {
  const calls = [
    file('first.docx', { createdAt: '2099-01-01', id: 'same' }),
    file('second.docx', { createdAt: '2000-01-01', id: 'same' }),
    file('last.docx', { createdAt: null, id: undefined }),
  ];
  const target = await findHistoryPresentation(record(calls), OWNER);
  assert.equal(target.path, 'last.docx');
  assert.equal(target.callId, 'history-2');
});

test('same-path results receive unique synthesized identities despite forged persisted call IDs', async () => {
  const calls = [file('same.docx', { callId: 'forged' }), file('same.docx', { callId: 'forged' })];
  const target = await findHistoryPresentation(record(calls), OWNER);
  assert.equal(target.path, 'same.docx');
  assert.equal(target.callId, 'history-1');
});

test('only a strict record ID match authorizes history replay', async () => {
  for (const id of [undefined, null, 1, {}, '', OWNER.sessionId.toUpperCase(), `${OWNER.sessionId} `, 'other-session']) {
    assert.equal(await findHistoryPresentation(record([file('fake.docx')], { id }), OWNER), null);
  }
});

test('workspace roots compare after normalization using the current work-area convention', async () => {
  const saved = record([file('real.docx')], { workspaceRoot: path.join(OWNER.workspaceRoot.toUpperCase(), 'child', '..') + path.sep });
  const requested = { ...OWNER, workspaceRoot: path.join(OWNER.workspaceRoot, '.') + path.sep };
  const target = await findHistoryPresentation(saved, requested);
  assert.equal(target.path, 'real.docx');
  assert.equal(target.workspaceRoot, OWNER.workspaceRoot);
});

test('different workspace roots cannot authorize a record even when it forges an event owner', async () => {
  const saved = record([file('fake.docx', OWNER)], { workspaceRoot: `${OWNER.workspaceRoot}-other` });
  assert.equal(await findHistoryPresentation(saved, OWNER), null);
});

test('ownership and event types come from the verified request rather than persisted tool fields', async () => {
  const savedCall = file('owned.docx', { sessionId: 'forged', workspaceRoot: 'D:\\forged', type: 'tool_start', callId: 'forged' });
  const target = await findHistoryPresentation(record([savedCall]), OWNER);
  assert.deepEqual(target, { kind: 'file', path: 'owned.docx', ...OWNER, tool: 'create_docx', callId: 'history-0' });
});

test('malformed records and tool-call containers return null', async () => {
  for (const saved of [undefined, null, [], 42, 'record', new Date(), {},
    record(undefined), record(null), record({ 0: file('fake.docx'), length: 1 }), record('calls')]) {
    assert.equal(await findHistoryPresentation(saved, OWNER), null);
  }
});

test('malformed requests and invalid session identifiers return null', async () => {
  for (const options of [undefined, null, [], 'options', {}, { ...OWNER, sessionId: 42 }]) {
    assert.equal(await findHistoryPresentation(record([file('fake.docx')]), options), null);
  }
  for (const sessionId of ['', ' bad', 'bad\n', 'a'.repeat(513)]) {
    assert.equal(await findHistoryPresentation(record([file('fake.docx')], { id: sessionId }), { ...OWNER, sessionId }), null);
  }
});

test('invalid root syntax is rejected before path normalization can hide it', async () => {
  for (const workspaceRoot of [undefined, null, 1, {}, '', ' ', ` ${OWNER.workspaceRoot}`, `${OWNER.workspaceRoot}\n`,
    'https://example.com/project', 'file:///C:/project', 'C:relative', '//example.com/project', 'bad?root', 'a'.repeat(32769)]) {
    const saved = record([file('fake.docx')], { workspaceRoot });
    assert.equal(await findHistoryPresentation(saved, { ...OWNER, workspaceRoot }), null);
    assert.equal(await findHistoryPresentation(saved, OWNER), null);
    assert.equal(await findHistoryPresentation(record([file('fake.docx')]), { ...OWNER, workspaceRoot }), null);
  }
});

test('failed, incomplete and pending tool results preserve the earlier successful target', async () => {
  const invalid = [
    { ok: false }, { ok: undefined }, { ok: null }, { ok: 1 }, { ok: 'true' },
    { status: 'pending' }, { status: 'running' }, { pending: true },
    { data: { path: 'fake.docx', pending: true } }, { data: { path: 'fake.docx', status: 'running' } },
    { data: { path: 'fake.docx', ok: false } }, { data: { path: 'fake.docx', invalidInput: true } },
  ];
  for (const extra of invalid) {
    const target = await findHistoryPresentation(record([file('kept.docx'), file('fake.docx', extra)]), OWNER);
    assert.equal(target.path, 'kept.docx');
    assert.equal(await findHistoryPresentation(record([file('fake.docx', extra)]), OWNER), null);
  }
});

test('a later actual success is replayed after a pending result with the same saved ID', async () => {
  const target = await findHistoryPresentation(record([file('pending.docx', { pending: true }), file('ready.docx')]), OWNER);
  assert.equal(target.path, 'ready.docx');
});

test('read-only, shell, unsupported tools and plain text never become presentation targets', async () => {
  const calls = ['read_file', 'read_json', 'file_info', 'docx_to_text', 'pdf_to_text', 'run_command', 'shell',
    'make_dir', 'delete_path', 'custom_write_file'].map(tool => call(tool, { path: 'fake.pdf' }, { path: 'fake.pdf' }));
  calls.push(call('write_file', { path: 'notes.txt' }), call('write_file', { path: 'script.js' }));
  assert.equal(await findHistoryPresentation(record(calls), OWNER), null);
});

test('excel read operations cannot present a workbook but explicit writes can', async () => {
  for (const action of [undefined, 'read', 'inspect']) {
    assert.equal(await findHistoryPresentation(record([call('excel_automate', { path: 'book.xlsx', action })]), OWNER), null);
  }
  const target = await findHistoryPresentation(record([call('excel_automate', { path: 'book.xlsx', action: 'write' })]), OWNER);
  assert.equal(target.path, 'book.xlsx');
});

test('messages, assistant content, output prose and serialized input or data never supply paths', async () => {
  const calls = [
    call('create_docx', undefined, undefined, { output: 'Created fake.docx' }),
    call('create_docx', undefined, undefined, { output: '{"path":"fake.docx"}' }),
    call('create_docx', '{"path":"fake.docx"}'),
    call('create_docx', undefined, '{"path":"fake.docx"}'),
  ];
  const saved = record(calls, { messages: [{ role: 'assistant', content: 'fake.docx' }],
    assistant: { path: 'fake.docx' }, output: '{"data":{"path":"fake.docx"}}', finalAnswers: ['fake.docx'] });
  assert.equal(await findHistoryPresentation(saved, OWNER), null);
});

test('malformed inputs and data never fall back to output text or a valid input path', async () => {
  for (const value of [null, [], 42, 'fake.pdf', new Date(), { path: null }, { path: {} }, { path: [] }]) {
    assert.equal(await findHistoryPresentation(record([call('write_file', { path: 'valid.pdf' }, value, { output: 'valid.pdf' })]), OWNER), null);
    assert.equal(await findHistoryPresentation(record([call('write_file', value)]), OWNER), null);
  }
});

test('malformed and remote file paths do not overwrite the previous result', async () => {
  for (const filePath of ['', ' fake.pdf', 'fake.pdf ', 'fake.pdf\0', 'fake\n.pdf', 'fake.pdf?x=1',
    'https://example.com/fake.pdf', 'file:///C:/fake.pdf', 'C:fake.pdf', 'fake.exe', 'dir.pdf/', 'x'.repeat(32769)]) {
    const target = await findHistoryPresentation(record([file('kept.pdf'), call('write_file', { path: filePath })]), OWNER);
    assert.equal(target.path, 'kept.pdf');
  }
});

test('remote browser results remain raw targets without restoring a URL or converting their kind', async () => {
  const target = await findHistoryPresentation(record([open('remote')]), OWNER);
  assert.deepEqual(target, { kind: 'browser', browserId: 'remote', ...OWNER,
    tool: 'background_browser_open', callId: 'history-0', url: 'https://example.com/page' });
});

test('local HTML open and close preserve raw browser metadata for the caller to downgrade', async () => {
  const calls = [open('local', '页面.html')];
  assert.equal((await findHistoryPresentation(record(calls), OWNER)).kind, 'browser');
  calls.push(close('local'));
  const target = await findHistoryPresentation(record(calls), OWNER);
  assert.deepEqual(target, { kind: 'browser-close', browserId: 'local', path: '页面.html', ...OWNER,
    tool: 'background_browser_close', callId: 'history-1' });
});

test('relative browser input and normalized absolute host path identify the same local HTML', async () => {
  const hostPath = path.resolve(OWNER.workspaceRoot, '页面', 'index.html');
  const savedCall = call('background_browser_open', { path: './页面/../页面/index.html' }, { browserId: 'local', path: hostPath });
  const target = await findHistoryPresentation(record([savedCall, close('local')]), OWNER);
  assert.equal(target.kind, 'browser-close');
  assert.equal(target.path, hostPath);
  assert.equal(savedCall.input.path, './页面/../页面/index.html');
});

test('browser path equivalence follows the case-insensitive work-area convention', async () => {
  const hostPath = path.resolve(OWNER.workspaceRoot, 'Page.HTML');
  const savedCall = call('background_browser_open', { path: './page.html' }, { browserId: 'local', path: hostPath });
  const target = await findHistoryPresentation(record([savedCall]), OWNER);
  assert.equal(target.path, hostPath);
});

test('Windows slash styles and absolute input paths compare by normalized browser location', { skip: process.platform !== 'win32' }, async () => {
  const hostPath = path.resolve(OWNER.workspaceRoot, '页面', 'index.html');
  const inputPath = path.join(OWNER.workspaceRoot, '页面', '..', '页面', 'index.html').replaceAll('\\', '/');
  const savedCall = call('background_browser_open', { path: inputPath }, { browserId: 'local', path: hostPath });
  assert.equal((await findHistoryPresentation(record([savedCall]), OWNER)).path, hostPath);
});

test('conflicting browser paths are rejected and never seed HTML metadata', async () => {
  const conflict = call('background_browser_open', { path: 'requested.html' },
    { browserId: 'conflict', path: path.resolve(OWNER.workspaceRoot, 'different.html') });
  assert.equal(await findHistoryPresentation(record([conflict]), OWNER), null);
  const closed = await findHistoryPresentation(record([conflict, close('conflict')]), OWNER);
  assert.equal(closed.kind, 'browser-close');
  assert.equal(Object.hasOwn(closed, 'path'), false);
});

test('browser normalization cannot rescue malformed input or result paths', async () => {
  for (const filePath of [null, '', {}, [], 42, 'https://example.com/page.html', 'file:///C:/page.html',
    ' page.html', 'page.html ', 'page.html\n', 'page.html/', 'file.pdf', 'bad?.html']) {
    const input = call('background_browser_open', { path: filePath }, { browserId: 'local', path: 'page.html' });
    const data = call('background_browser_open', { path: 'page.html' }, { browserId: 'local', path: filePath });
    assert.equal(await findHistoryPresentation(record([input]), OWNER), null);
    assert.equal(await findHistoryPresentation(record([data]), OWNER), null);
  }
});

test('browser actions retain original HTML, ignore screenshot paths and carry the latest URL', async () => {
  const calls = [open('local', 'original.html'),
    call('background_browser_navigate', { browserId: 'local', url: 'https://example.com/next' }, { browserId: 'local' }),
    call('background_browser_screenshot', { browserId: 'local' }, { browserId: 'local', path: 'screenshot.png', computerImage: { data: 'AAAA' } }),
    close('local')];
  const target = await findHistoryPresentation(record(calls), OWNER);
  assert.equal(target.path, 'original.html');
  assert.equal(target.url, 'https://example.com/next');
  assert.equal(Object.hasOwn(target, 'computerImage'), false);
});

test('browser file URLs and output JSON never manufacture a local HTML path', async () => {
  const savedCall = call('background_browser_open', {}, { browserId: 'remote', url: 'file:///C:/fake.html' },
    { output: 'Opened {"path":"fake.html"}' });
  const target = await findHistoryPresentation(record([savedCall, close('remote')]), OWNER);
  assert.equal(Object.hasOwn(target, 'path'), false);
  assert.equal(target.url, 'file:///C:/fake.html');
});

test('mismatched browser IDs and invalid URLs do not replace a good document', async () => {
  const invalid = [
    call('background_browser_close', { browserId: 'one' }, { browserId: 'two' }),
    call('background_browser_open', {}, { browserId: '' }),
    call('background_browser_open', {}, { browserId: 'page', url: 'javascript:alert(1)' }),
    call('background_browser_open', { url: 'https://user:pass@example.com' }, { browserId: 'page' }),
  ];
  for (const savedCall of invalid) {
    assert.equal((await findHistoryPresentation(record([file('kept.docx'), savedCall]), OWNER)).path, 'kept.docx');
  }
});

test('a successful close can become latest when no previous target exists', async () => {
  const target = await findHistoryPresentation(record([close('previous-process')]), OWNER);
  assert.equal(target.kind, 'browser-close');
  assert.equal(target.browserId, 'previous-process');
});

test('closing the latest remote browser returns its closed state', async () => {
  const target = await findHistoryPresentation(record([open('remote'), close('remote')]), OWNER);
  assert.equal(target.kind, 'browser-close');
  assert.equal(target.url, 'https://example.com/page');
});

test('an old local browser close never overwrites a newer document', async () => {
  const target = await findHistoryPresentation(record([open('old', 'old.html'), file('new.docx'), close('old')]), OWNER);
  assert.equal(target.kind, 'file');
  assert.equal(target.path, 'new.docx');
});

test('an old remote browser close never overwrites a newer document', async () => {
  const target = await findHistoryPresentation(record([open('old'), file('new.docx'), close('old')]), OWNER);
  assert.equal(target.kind, 'file');
  assert.equal(target.path, 'new.docx');
});

test('opening the same HTML in A then B and closing A keeps B selected', async () => {
  const target = await findHistoryPresentation(record([open('A', 'same.html'), open('B', 'same.html'), close('A')]), OWNER);
  assert.equal(target.kind, 'browser');
  assert.equal(target.browserId, 'B');
  assert.equal(target.path, 'same.html');
});

test('closing an unrelated browser never overwrites the latest browser even for different HTML', async () => {
  const target = await findHistoryPresentation(record([open('A', 'first.html'), open('B', 'second.html'), close('A')]), OWNER);
  assert.equal(target.browserId, 'B');
  assert.equal(target.path, 'second.html');
});

test('closing B and then an older A keeps the latest B close selected', async () => {
  const target = await findHistoryPresentation(record([open('A', 'same.html'), open('B', 'same.html'), close('B'), close('A')]), OWNER);
  assert.equal(target.kind, 'browser-close');
  assert.equal(target.browserId, 'B');
  assert.equal(target.path, 'same.html');
});

test('new files and successful browser actions become latest after an earlier close', async () => {
  const calls = [open('A', 'first.html'), close('A'), file('new.docx')];
  assert.equal((await findHistoryPresentation(record(calls), OWNER)).path, 'new.docx');
  calls.push(open('B', 'second.html'), file('later.docx'), call('background_browser_inspect', { browserId: 'B' }, { browserId: 'B' }));
  const target = await findHistoryPresentation(record(calls), OWNER);
  assert.equal(target.kind, 'browser');
  assert.equal(target.browserId, 'B');
  assert.equal(target.path, 'second.html');
});

test('failed or pending browser closes leave the live target selected', async () => {
  for (const extra of [{ ok: false }, { pending: true }, { data: { browserId: 'A', status: 'pending' } }]) {
    const target = await findHistoryPresentation(record([open('A', 'page.html'), close('A', extra)]), OWNER);
    assert.equal(target.kind, 'browser');
    assert.equal(target.path, 'page.html');
  }
});

test('long histories preserve an early browser association across more than the router replay limit', async () => {
  const calls = [open('early', 'early.html')];
  for (let index = 0; index < 1300; index += 1) calls.push(call('read_file', { path: `ignored-${index}.txt` }));
  calls.push(close('early'));
  const target = await findHistoryPresentation(record(calls), OWNER);
  assert.equal(target.kind, 'browser-close');
  assert.equal(target.path, 'early.html');
  assert.equal(target.callId, 'history-1301');
});

test('long histories are scanned through the final successful result without truncation or ID coalescing', async () => {
  const calls = Array.from({ length: 1300 }, (_, index) => file(`report-${index}.docx`));
  calls.push(file('failed.docx', { ok: false }));
  const target = await findHistoryPresentation(record(calls), OWNER);
  assert.equal(target.path, 'report-1299.docx');
  assert.equal(target.callId, 'history-1299');
});

test('accessors on record and request ownership fields are rejected without executing them', async () => {
  let reads = 0;
  const observe = () => { reads += 1; };
  for (const name of ['id', 'workspaceRoot', 'toolCalls']) {
    assert.equal(await findHistoryPresentation(accessor(record([file('fake.docx')]), name, observe), OWNER), null);
  }
  for (const name of ['sessionId', 'workspaceRoot']) {
    assert.equal(await findHistoryPresentation(record([file('fake.docx')]), accessor({ ...OWNER }, name, observe)), null);
  }
  assert.equal(reads, 0);
});

test('accessor tool fields and payload fields are skipped without losing a valid earlier result', async () => {
  let reads = 0;
  const observe = () => { reads += 1; };
  const malformed = [];
  for (const name of ['tool', 'ok', 'input', 'data', 'status', 'pending']) malformed.push(accessor(file('fake.docx'), name, observe));
  malformed.push(call('write_file', accessor({}, 'path', observe)));
  for (const name of ['path', 'status', 'pending', 'ok', 'invalidInput']) {
    malformed.push(call('write_file', { path: 'fake.docx' }, accessor({}, name, observe)));
  }
  malformed.push(call('background_browser_open', accessor({}, 'path', observe), { browserId: 'fake', path: 'fake.html' }));
  malformed.push(call('background_browser_open', { path: 'fake.html' }, accessor({ browserId: 'fake' }, 'path', observe)));
  for (const savedCall of malformed) {
    assert.equal((await findHistoryPresentation(record([file('kept.docx'), savedCall]), OWNER)).path, 'kept.docx');
  }
  assert.equal(reads, 0);
});

test('unused messages, content, output, record IDs, timestamps and screenshot data are never read', async () => {
  let reads = 0;
  const observe = () => { reads += 1; };
  const savedCall = file('real.docx');
  for (const name of ['id', 'createdAt', 'callId', 'sessionId', 'workspaceRoot', 'output', 'assistant']) accessor(savedCall, name, observe);
  accessor(savedCall.input, 'content', observe);
  const saved = record([savedCall]);
  for (const name of ['messages', 'assistant', 'output', 'finalAnswers']) accessor(saved, name, observe);
  assert.equal((await findHistoryPresentation(saved, OWNER)).path, 'real.docx');
  const screenshot = call('background_browser_screenshot', { browserId: 'A' }, { browserId: 'A' });
  accessor(screenshot.data, 'computerImage', observe);
  assert.equal((await findHistoryPresentation(record([open('A', 'page.html'), screenshot]), OWNER)).path, 'page.html');
  assert.equal(reads, 0);
});

test('custom and inherited record or payload prototypes are rejected without running their getters', async () => {
  let reads = 0;
  const observe = () => { reads += 1; };
  const prototype = accessor({}, 'path', observe);
  const calls = [Object.create(file('fake.docx')), call('write_file', Object.create(prototype), { path: 'fake.docx' }),
    call('write_file', { path: 'fake.docx' }, Object.create(prototype))];
  assert.equal((await findHistoryPresentation(record([file('kept.docx'), ...calls]), OWNER)).path, 'kept.docx');
  assert.equal(await findHistoryPresentation(Object.create(record([file('fake.docx')])), OWNER), null);
  assert.equal(await findHistoryPresentation(record([file('fake.docx')]), Object.create(OWNER)), null);
  const customCalls = [file('fake.docx')];
  Object.setPrototypeOf(customCalls, prototype);
  assert.equal(await findHistoryPresentation(record(customCalls), OWNER), null);
  assert.equal(reads, 0);
});

test('array accessors, sparse holes and custom iterators are never executed', async () => {
  let reads = 0;
  const observe = () => { reads += 1; };
  const calls = [file('first.docx'), , file('last.docx')];
  accessor(calls, '1', observe);
  accessor(calls, Symbol.iterator, observe);
  const target = await findHistoryPresentation(record(calls), OWNER);
  assert.equal(target.path, 'last.docx');
  assert.equal(target.callId, 'history-2');
  assert.equal(reads, 0);
});

test('null-prototype JSON-shaped records, calls, arrays and payloads are safe to replay', async () => {
  const input = Object.assign(Object.create(null), { path: 'null-prototype.docx' });
  const savedCall = Object.assign(Object.create(null), { tool: 'write_file', ok: true, input });
  const calls = [savedCall];
  Object.setPrototypeOf(calls, null);
  const saved = Object.assign(Object.create(null), record(calls));
  const options = Object.assign(Object.create(null), OWNER);
  assert.equal((await findHistoryPresentation(saved, options)).path, 'null-prototype.docx');
});

test('proxies and revoked proxies are rejected without invoking traps', async () => {
  let traps = 0;
  const proxy = new Proxy({}, {
    get() { traps += 1; throw new Error('Proxy get'); },
    getPrototypeOf() { traps += 1; throw new Error('Proxy prototype'); },
    getOwnPropertyDescriptor() { traps += 1; throw new Error('Proxy descriptor'); },
  });
  const revoked = Proxy.revocable({}, {});
  revoked.revoke();
  for (const value of [proxy, revoked.proxy]) {
    assert.equal(await findHistoryPresentation(value, OWNER), null);
    assert.equal(await findHistoryPresentation(record([]), value), null);
    assert.equal(await findHistoryPresentation(record(value), OWNER), null);
    for (const savedCall of [value, call('write_file', value), call('write_file', { path: 'fake.docx' }, value)]) {
      assert.equal((await findHistoryPresentation(record([file('kept.docx'), savedCall]), OWNER)).path, 'kept.docx');
    }
  }
  assert.equal(traps, 0);
});

test('frozen records are unchanged and independent lookups retain no browser state', async () => {
  const savedCall = open('A', 'frozen.html');
  Object.freeze(savedCall.input);
  Object.freeze(savedCall.data);
  Object.freeze(savedCall);
  const calls = Object.freeze([savedCall]);
  const saved = Object.freeze(record(calls));
  assert.equal((await findHistoryPresentation(saved, Object.freeze({ ...OWNER }))).path, 'frozen.html');
  const closed = await findHistoryPresentation(record([close('A')]), OWNER);
  assert.equal(Object.hasOwn(closed, 'path'), false);
});
