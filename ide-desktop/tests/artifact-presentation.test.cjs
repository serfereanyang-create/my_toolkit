'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const { createArtifactPresentationRouter } = require('../electron/artifact-presentation.cjs');

const OWNER = { sessionId: 'session-a', workspaceRoot: 'C:\\工作区\\项目' };
const OTHER_ROOT = 'D:\\另一个工作区';

function event(type, tool, fields = {}) {
  return { ...OWNER, type, tool, ...fields };
}

function fixture() {
  const targets = [];
  const router = createArtifactPresentationRouter({ onTarget: target => targets.push(target) });
  return { router, targets };
}

async function run(router, tool, callId, input, data, owner = {}) {
  await router.observe(event('tool_start', tool, { callId, input, ...owner }));
  return router.observe(event('tool_result', tool, { callId, ok: true, data, ...owner }));
}

test('structured results route allowlisted file writers using supported preview extensions', async () => {
  const { router, targets } = fixture();
  const cases = [
    ['create_docx', '报告.docx'], ['create_docx_table', '表格.docx'], ['insert_docx_image', '图片.docx'],
    ['create_xlsx', '数据.xlsx'], ['create_pptx', '演示.pptx'], ['write_file', 'page.html'],
    ['edit_file', 'image.png'], ['apply_patch', 'image.svg'], ['append_file', 'page.htm'],
    ['edit_lines', 'page.HTML'], ['write_json', 'diagram.svg'], ['write_csv', 'table.xlsx'],
    ['convert_to_pdf', '报告.pdf'], ['pdf_convert', '报告.PDF'], ['convert_image', 'picture.webp'],
    ['image_convert', 'picture.jpg'], ['convert_to_image', 'picture.avif'],
    ['download_file', 'music.mp3'], ['background_browser_download', 'movie.mp4'],
  ];
  for (const [tool, path] of cases) {
    const callId = `result-${tool}`;
    const target = await router.observe(event('tool_result', tool, { callId, ok: true, data: { path } }));
    assert.deepEqual(target, { kind: 'file', path, ...OWNER, tool, callId });
  }
  assert.equal(targets.length, cases.length);
});

test('a successful hidden Electron app screenshot becomes a file result without reading base64 pixels', async () => {
  const { router, targets } = fixture();
  const data = { appId: 'app-id', windowId: 1, computerImage: { path: '.aicode/screenshots/app-shot.png', mediaType: 'image/png' } };
  Object.defineProperty(data.computerImage, 'data', { get() { throw new Error('screenshot bytes must stay in the tool result'); } });
  await router.observe(event('tool_result', 'background_app_screenshot', { callId: 'app-shot', input: {}, ok: true, data }));
  assert.deepEqual(targets, [{ kind: 'file', path: '.aicode/screenshots/app-shot.png', ...OWNER, tool: 'background_app_screenshot', callId: 'app-shot', appFrame: { appId: 'app-id', windowId: 1 } }]);
});

for (const tool of ['background_native_window_screenshot','computer_window_shot','computer_screenshot']) test(`${tool} presents its structured PNG without guessing a file from prose`, async () => {
  const { router, targets } = fixture();
  const image = { path: '.aicode/computer/native.png', mediaType: 'image/png' };
  Object.defineProperty(image, 'data', { get() { throw new Error('Must not read image bytes for presentation'); } });
  await run(router, tool, 'native-shot', { window: '42' }, { computerImage: image });
  assert.deepEqual(targets, [{ kind:'file', path:image.path, ...OWNER, tool, callId:'native-shot' }]);
});
test('native screenshots require successful PNG metadata and do not broaden unrelated tool presentation', async () => {
  const { router, targets } = fixture();
  for (const [index, data] of [{ computerImage:{mediaType:'image/jpeg',path:'wrong.png'} },{computerImage:{mediaType:'image/png',path:'wrong.txt'}},{computerImage:{mediaType:'image/png',path:'https://example.test/private.png'}},{}].entries()) {
    await router.observe(event('tool_result','background_native_window_screenshot',{callId:`bad-${index}`,ok:true,data}));
  }
  await router.observe(event('tool_result','background_native_window_screenshot',{callId:'failed',ok:false,data:{computerImage:{mediaType:'image/png',path:'bad.png'}}}));
  await router.observe(event('tool_result','read_file',{callId:'unsolicited',ok:true,data:{computerImage:{mediaType:'image/png',path:'unrelated.png'}}}));
  assert.equal(targets.length,0);
});

test('app screenshot identity must match the tool owner and cannot contain an invalid window', async () => {
  const { router, targets } = fixture();
  const image = { mediaType: 'image/png', path: 'real.png' };
  await run(router, 'background_app_screenshot', 'wrong-app', { appId: 'original' }, { appId: 'other', windowId: 1, computerImage: image });
  await run(router, 'background_app_screenshot', 'wrong-window', { appId: 'original' }, { appId: 'original', windowId: -1, computerImage: image });
  assert.equal(targets.length, 0);
  await run(router, 'background_app_screenshot', 'right-app', { appId: 'original' }, { appId: 'original', windowId: 2, computerImage: image });
  assert.deepEqual(targets[0].appFrame, { appId: 'original', windowId: 2 });
});

test('successful app inputs present their automatic frames while missing or failed frames stay ignored', async () => {
  const { router, targets } = fixture();
  for (const operation of ['click', 'fill', 'type', 'key']) {
    const tool = `background_app_${operation}`;
    const image = { mediaType: 'image/png', path: '.aicode/screenshots/app-view-app-2.png' };
    await run(router, tool, `frame-${operation}`, { appId: 'original' }, { appId: 'original', windowId: 2, computerImage: image });
    await run(router, tool, `missing-${operation}`, { appId: 'original' }, { appId: 'original', screenshotError: 'capture failed' });
    await router.observe(event('tool_result', tool, { callId: `failed-${operation}`, ok: false, data: { appId: 'original', computerImage: image } }));
  }
  assert.equal(targets.length, 4);
  assert.ok(targets.every(target => target.appFrame.appId === 'original' && target.appFrame.windowId === 2));
});

test('app screenshot paths come only from a successful structured PNG image result', async () => {
  const { router, targets } = fixture();
  const invalid = [
    { path: 'invented.png' },
    { computerImage: { mediaType: 'image/jpeg', path: 'wrong.png' } },
    { computerImage: { mediaType: 'image/png', path: 'wrong.docx' } },
    { computerImage: '{"mediaType":"image/png","path":"invented.png"}' },
    { computerImage: { mediaType: 'image/png', path: 'https://example.com/private.png' } },
    { computerImage: Object.create({ mediaType: 'image/png', path: 'inherited.png' }) },
  ];
  for (const [index, data] of invalid.entries()) {
    await router.observe(event('tool_result', 'background_app_screenshot', { callId: `bad-shot-${index}`, ok: true, data }));
  }
  const valid = { path: 'unrelated.png', computerImage: { mediaType: 'image/png', path: 'real.png' } };
  await router.observe(event('tool_result', 'background_app_screenshot', { callId: 'failed-shot', ok: false, data: valid }));
  await router.observe(event('tool_result', 'background_app_screenshot', { callId: 'pending-shot', ok: true, pending: true, data: valid }));
  assert.equal(targets.length, 0);
  await router.observe(event('tool_result', 'background_app_screenshot', { callId: 'valid-shot', ok: true, data: valid }));
  assert.equal(targets.length, 1);
  assert.equal(targets[0].path, 'real.png');
});

test('tool_start and tool_call track the actual flat input object by callId', async () => {
  const { router, targets } = fixture();
  await router.observe(event('tool_start', 'create_docx', { callId: 'doc', input: { path: '报告.docx', body: 'text' }, index: 1, status: 'running' }));
  await router.observe(event('tool_call', 'edit_file', { callId: 'html', input: { path: '页面.html', oldText: 'old', newText: 'new' } }));
  assert.equal(targets.length, 0);
  await router.observe(event('tool_result', 'edit_file', { callId: 'html', ok: true, data: { added: 1, removed: 1 } }));
  await router.observe(event('tool_result', 'create_docx', { callId: 'doc', ok: true, output: 'Created Word document', durationMs: 5 }));
  assert.deepEqual(targets.map(target => [target.callId, target.path]), [['html', '页面.html'], ['doc', '报告.docx']]);
});

test('native toolCallId events reveal a generated HTML file without a result path', async () => {
  const { router, targets } = fixture();
  await router.observe(event('tool_start', 'write_file', {
    toolCallId: 'native-html', input: { path: 'page.html' },
  }));
  const target = await router.observe(event('tool_result', 'write_file', {
    toolCallId: 'native-html', ok: true, data: {},
  }));
  assert.deepEqual(target, { kind: 'file', path: 'page.html', ...OWNER, tool: 'write_file', callId: 'native-html' });
  assert.equal(targets.length, 1);
});

test('streamed tool updates replace the initial empty input before HTML presentation', async () => {
  const { router, targets } = fixture();
  await router.observe(event('tool_start', 'write_file', {
    toolCallId: 'streamed-html', input: {},
  }));
  await router.observe(event('tool_update', 'write_file', {
    toolCallId: 'streamed-html', input: { path: 'streamed.html' },
  }));
  const target = await router.observe(event('tool_result', 'write_file', {
    toolCallId: 'streamed-html', ok: true, data: {},
  }));
  assert.deepEqual(target, { kind: 'file', path: 'streamed.html', ...OWNER, tool: 'write_file', callId: 'streamed-html' });
  assert.equal(targets.length, 1);
});

test('conflicting call identifiers are rejected instead of crossing tool presentations', async () => {
  const { router, targets } = fixture();
  await router.observe(event('tool_start', 'write_file', {
    callId: 'call-a', toolCallId: 'call-b', input: { path: 'wrong.html' },
  }));
  await router.observe(event('tool_result', 'write_file', {
    callId: 'call-a', toolCallId: 'call-b', ok: true, data: { path: 'wrong.html' },
  }));
  assert.deepEqual(targets, []);
});

test('current CLI index-only starts and index-free results match only scoped legacy input', async () => {
  const { router, targets } = fixture();
  await router.observe(event('tool_start', 'write_file', { index: 1, tool: 'write_file', input: { path: 'index.html', content: '<html>new</html>' }, status: 'running' }));
  await router.observe(event('tool_result', 'write_file', { ok: true, durationMs: 2, output: 'Wrote index.html', data: { added: 1, removed: 0 } }));
  assert.deepEqual(targets, [{ kind: 'file', path: 'index.html', ...OWNER, tool: 'write_file', callId: null }]);
});

test('unmatched callId, wrong tool, and provider function argument strings never supply fallback paths', async () => {
  const { router, targets } = fixture();
  await router.observe(event('tool_start', 'create_docx', { callId: 'original', input: { path: 'original.docx' } }));
  await router.observe(event('tool_result', 'create_docx', { callId: 'different', ok: true }));
  await router.observe(event('tool_result', 'write_file', { callId: 'original', ok: true }));
  await router.observe(event('tool_call', 'write_file', { callId: 'provider', function: { name: 'write_file', arguments: '{"path":"injected.pdf"}' } }));
  await router.observe(event('tool_result', 'write_file', { callId: 'provider', ok: true }));
  assert.equal(targets.length, 0);
  await router.observe(event('tool_result', 'create_docx', { callId: 'original', ok: true }));
  assert.equal(targets[0].path, 'original.docx');
});

test('structured result path takes priority and preserves exact Unicode Windows and UNC paths', async () => {
  const { router, targets } = fixture();
  const paths = ['C:\\Users\\叶大爷\\研究 #1.DOCX', 'D:/输出/演示 文稿.pptx', '\\\\server\\share\\截图.png', '/tmp/报告.pdf', '资料\\表格.xlsx'];
  for (const [index, path] of paths.entries()) {
    await run(router, 'write_file', `unicode-${index}`, { path: 'unselected.html' }, { path });
  }
  assert.deepEqual(targets.map(target => target.path), paths);
});

test('rename_file and copy_file route only exact destination fields', async () => {
  const { router, targets } = fixture();
  await run(router, 'rename_file', 'rename', { from: 'old.docx', to: 'requested.docx' }, { from: 'old.docx', to: 'renamed.docx', path: 'renamed.docx' });
  await run(router, 'copy_file', 'copy', { from: 'old.pdf', to: 'copied.pdf' }, { from: 'old.pdf', to: 'copied.pdf' });
  await run(router, 'rename_file', 'fallback', { from: 'old.docx', to: 'final.docx' });
  await run(router, 'rename_file', 'source-only', { from: 'old.docx' }, { from: 'old.docx' });
  assert.deepEqual(targets.map(target => target.path), ['renamed.docx', 'copied.pdf', 'final.docx']);
});

test('conversion fallbacks use explicit output fields and never infer output from a source path', async () => {
  const { router, targets } = fixture();
  await run(router, 'convert_to_pdf', 'pdf', { source: 'source.docx', output: 'final.pdf' });
  await run(router, 'convert_image', 'image', { path: 'source.png', output_path: 'final.webp' });
  await run(router, 'image_convert', 'camel', { source: 'source.png', outputPath: 'final.jpg' });
  await router.observe(event('tool_result', 'image_convert', { callId: 'structured-image', ok: true, data: { output_path: 'structured.png' } }));
  await run(router, 'convert_to_pdf', 'no-output', { source: 'source.docx' });
  await run(router, 'image_convert', 'no-image-output', { path: 'source.png' });
  assert.deepEqual(targets.map(target => target.path), ['final.pdf', 'final.webp', 'final.jpg', 'structured.png']);
});

test('read-only tools, directory mutations, shell tools and unknown writers cannot present files', async () => {
  const { router, targets } = fixture();
  for (const tool of ['read_file', 'read_json', 'file_info', 'docx_to_text', 'pdf_to_text', 'image_info', 'markdown_to_html', 'make_dir', 'delete_path', 'run_command', 'shell', 'custom_write_file', 'create_unknown']) {
    await run(router, tool, tool, { path: 'fake.pdf' }, { path: 'fake.pdf' });
  }
  await router.observe(event('assistant_message', 'write_file', { text: '{"path":"fake.pdf"}', ok: true, data: { path: 'fake.pdf' } }));
  assert.deepEqual(targets, []);
});

test('failures, missing success and pending results never route, but a later actual success can route', async () => {
  const { router, targets } = fixture();
  for (const [index, fields] of [{ ok: false }, {}, { ok: 'true' }, { ok: 1 }, { ok: true, status: 'running' }, { ok: true, status: 'pending' }, { ok: true, pending: true }, { ok: true, data: { path: 'fake.pdf', pending: true } }, { ok: true, data: { path: 'fake.pdf', status: 'pending' } }, { ok: true, data: { path: 'fake.pdf', ok: false } }].entries()) {
    await router.observe(event('tool_result', 'create_docx', { callId: `bad-${index}`, data: { path: 'fake.pdf' }, ...fields }));
  }
  await run(router, 'write_file', 'failed', { path: 'failed.pdf' }, { path: 'failed.pdf', invalidInput: true });
  await router.observe(event('tool_start', 'write_file', { callId: 'pending', input: { path: 'ready.pdf' } }));
  await router.observe(event('tool_result', 'write_file', { callId: 'pending', ok: true, status: 'pending' }));
  assert.equal(targets.length, 0);
  await router.observe(event('tool_result', 'write_file', { callId: 'pending', ok: true, status: 'done' }));
  assert.equal(targets[0].path, 'ready.pdf');
  await router.observe(event('tool_result', 'create_docx', { callId: 'bad-0', ok: true, data: { path: 'resurrected.docx' } }));
  assert.equal(targets.length, 1);
});

test('output prose and JSON output are never parsed, and malformed structured data fails closed', async () => {
  const { router, targets } = fixture();
  for (const [index, output] of ['Created fake.pdf', '{"path":"fake.pdf"}', 'Done\n{"data":{"path":"fake.pdf"}}', '```json\n{"path":"fake.pdf"}\n```'].entries()) {
    await router.observe(event('tool_result', 'create_docx', { callId: `output-${index}`, ok: true, output }));
  }
  for (const [index, data] of ['{"path":"fake.pdf"}', ['fake.pdf'], null, 42, { path: null }, { path: { value: 'fake.pdf' } }].entries()) {
    await run(router, 'write_file', `malformed-${index}`, { path: 'fallback.pdf' }, data);
  }
  await router.observe(event('tool_start', 'write_file', { callId: 'raw-input', input: '{"path":"fake.pdf"}' }));
  await router.observe(event('tool_result', 'write_file', { callId: 'raw-input', ok: true }));
  assert.deepEqual(targets, []);
});

test('external URLs, malformed paths and unsupported extensions cannot become file targets', async () => {
  const { router, targets } = fixture();
  const paths = ['https://example.com/file.pdf', 'http://example.com/image.png', 'file:///C:/fake.pdf', 'data:image/png;base64,AAAA.png', 'ftp://example.com/fake.pdf', '//example.com/fake.pdf', 'C:fake.pdf', 'fake.pdf\0', 'fake\n.pdf', ' fake.pdf', 'fake.pdf ', 'fake.pdf?download=1', 'fake.exe', 'fake.doc', 'fake.txt', 'fake', '', [], {}, 'a'.repeat(32769) + '.pdf'];
  for (const [index, path] of paths.entries()) {
    await run(router, 'write_file', `path-${index}`, { path: 'valid.pdf' }, { path });
  }
  assert.deepEqual(targets, []);
});

test('malformed ownership, identifiers, inherited fields and accessor payloads are ignored safely', async () => {
  const { router, targets } = fixture();
  for (const fields of [{ sessionId: '' }, { sessionId: 2 }, { workspaceRoot: null }, { workspaceRoot: 'https://example.com' }, { callId: '' }, { callId: {} }, { callId: 'a'.repeat(513) }]) {
    assert.equal(await router.observe(event('tool_result', 'create_docx', { ok: true, data: { path: 'fake.docx' }, ...fields })), null);
  }
  await router.observe(Object.create(event('tool_result', 'create_docx', { ok: true, data: { path: 'fake.docx' } })));
  await router.observe(event('tool_result', 'create_docx', { ok: true, data: Object.defineProperty({}, 'path', { get() { throw new Error('accessor'); } }) }));
  for (const malformed of [null, undefined, [], 'event', new Date()]) assert.equal(await router.observe(malformed), null);
  assert.deepEqual(targets, []);
});

test('pending state snapshots only narrow fields and never retains bodies, base64 or output payloads', async () => {
  const { router, targets } = fixture();
  const input = { path: 'original.docx', body: 'data:image/png;base64,' + 'A'.repeat(100000) };
  Object.defineProperty(input, 'content', { get() { throw new Error('body must not be read'); } });
  await router.observe(event('tool_start', 'create_docx', { callId: 'snapshot', input }));
  input.path = 'mutated.docx';
  const result = event('tool_result', 'create_docx', { callId: 'snapshot', ok: true });
  Object.defineProperty(result, 'output', { get() { throw new Error('output must not be read'); } });
  await router.observe(result);
  assert.deepEqual(targets, [{ kind: 'file', path: 'original.docx', ...OWNER, tool: 'create_docx', callId: 'snapshot' }]);
});

test('exact callId replay coalesces while an async callback is outstanding', async () => {
  let release;
  const delivered = [];
  const gate = new Promise(resolve => { release = resolve; });
  const router = createArtifactPresentationRouter({ onTarget: async target => { delivered.push(target); await gate; } });
  const result = event('tool_result', 'create_docx', { callId: 'replay', ok: true, data: { path: 'report.docx' } });
  const first = router.observe(result);
  assert.equal(await router.observe(result), null);
  await router.observe(event('tool_start', 'create_docx', { callId: 'replay', input: { path: 'report.docx' } }));
  assert.equal(await router.observe(result), null);
  assert.equal(delivered.length, 1);
  release();
  assert.equal((await first).path, 'report.docx');
});

test('same-path body updates with distinct call IDs each present a new result', async () => {
  const { router, targets } = fixture();
  await run(router, 'write_file', 'body-one', { path: 'index.html', content: '<body>one</body>' });
  await run(router, 'write_file', 'body-two', { path: 'index.html', content: '<body>two</body>' });
  await run(router, 'create_docx', 'doc-one', { path: 'report.docx', body: 'first' });
  await run(router, 'create_docx', 'doc-two', { path: 'report.docx', body: 'updated' });
  assert.deepEqual(targets.map(target => target.callId), ['body-one', 'body-two', 'doc-one', 'doc-two']);
});

test('pending and replay identity includes both sessionId and workspaceRoot', async () => {
  const { router, targets } = fixture();
  const owners = [{}, { sessionId: 'session-b' }, { workspaceRoot: OTHER_ROOT }, { sessionId: 'x|y', workspaceRoot: 'C:\\z' }, { sessionId: 'x', workspaceRoot: 'C:\\y\\z' }];
  for (const [index, owner] of owners.entries()) await router.observe(event('tool_start', 'write_file', { callId: 'same', input: { path: `${index}.pdf` }, ...owner }));
  for (const owner of owners) await router.observe(event('tool_result', 'write_file', { callId: 'same', ok: true, ...owner }));
  assert.deepEqual(targets.map(target => target.path), ['0.pdf', '1.pdf', '2.pdf', '3.pdf', '4.pdf']);
  assert.deepEqual(targets.map(target => [target.sessionId, target.workspaceRoot]), owners.map(owner => [owner.sessionId ?? OWNER.sessionId, owner.workspaceRoot ?? OWNER.workspaceRoot]));
});

test('successful browser open can route from data.browserId without a start event', async () => {
  const { router, targets } = fixture();
  await router.observe(event('tool_result', 'background_browser_open', { callId: 'open', ok: true, data: { browserId: 'browser-a', url: 'https://example.com/' } }));
  assert.deepEqual(targets, [{ kind: 'browser', browserId: 'browser-a', ...OWNER, tool: 'background_browser_open', callId: 'open', url: 'https://example.com/' }]);
});

test('browser open without a start accepts validated data.path and preserves it through actions and close', async () => {
  const { router, targets } = fixture();
  const path = '页面\\最终 #1.html';
  const url = 'file:///C:/workspace/page/final%20%231.html';
  const opened = await router.observe(event('tool_result', 'background_browser_open', {
    callId: 'validated-open', ok: true, data: { browserId: 'local-page', url, path },
  }));
  assert.deepEqual(opened, { kind: 'browser', browserId: 'local-page', ...OWNER, tool: 'background_browser_open', callId: 'validated-open', path, url });
  for (const action of ['inspect', 'click', 'fill', 'key', 'screenshot', 'navigate', 'close']) {
    await router.observe(event('tool_result', `background_browser_${action}`, {
      callId: `validated-${action}`, ok: true, data: { browserId: 'local-page' },
    }));
  }
  assert.equal(targets.length, 8);
  assert.equal(targets.every(target => target.path === path && target.url === url), true);
  assert.deepEqual(targets.at(-1), { kind: 'browser-close', browserId: 'local-page', ...OWNER,
    tool: 'background_browser_close', callId: 'validated-close', path, url });
});

test('validated browser data.path survives index-only start and callId-only result emission', async () => {
  const { router, targets } = fixture();
  await router.observe(event('tool_start', 'background_browser_open', { index: 1, status: 'running', input: { path: 'final.htm' } }));
  await router.observe(event('tool_result', 'background_browser_open', {
    callId: 'host-open', ok: true, data: { browserId: 'local-page', path: 'final.htm', url: 'file:///C:/workspace/final.htm' },
  }));
  await router.observe(event('tool_result', 'background_browser_close', { callId: 'host-close', ok: true, data: { browserId: 'local-page' } }));
  assert.deepEqual(targets.map(target => [target.kind, target.path]), [['browser', 'final.htm'], ['browser-close', 'final.htm']]);
});

test('browser open refuses conflicting start and returned paths without seeding page metadata', async () => {
  const { router, targets } = fixture();
  await run(router, 'background_browser_open', 'matching', { path: 'same.html' }, { browserId: 'matching-page', path: 'same.html' });
  assert.equal(targets[0].path, 'same.html');
  for (const [index, path] of ['different.html', './same.html', 'SAME.html'].entries()) {
    const target = await run(router, 'background_browser_open', `conflict-${index}`, { path: 'same.html' }, { browserId: `conflicting-${index}`, path });
    assert.equal(target, null);
  }
  assert.equal(targets.length, 1);
  await router.observe(event('tool_result', 'background_browser_close', { callId: 'unseeded-close', ok: true, data: { browserId: 'conflicting-0' } }));
  assert.equal(Object.hasOwn(targets.at(-1), 'path'), false);
});

test('malformed and unsupported browser data.path fail closed despite a valid input fallback', async () => {
  const { router, targets } = fixture();
  const paths = [null, '', [], {}, 42, 'https://example.com/page.html', 'file:///C:/page.html',
    'data:text/html;base64,AAAA.html', 'page.html\0', ' page.html', 'page.pdf', 'page.png', 'page.txt'];
  for (const [index, path] of paths.entries()) {
    await router.observe(event('tool_result', 'background_browser_open', {
      callId: `bad-return-${index}`, ok: true, data: { browserId: `bad-page-${index}`, path },
    }));
    await run(router, 'background_browser_open', `bad-fallback-${index}`, { path: 'valid.html' }, { browserId: `fallback-${index}`, path });
  }
  assert.deepEqual(targets, []);
});

test('browser paths are never recovered from file URIs or output JSON prose', async () => {
  const { router, targets } = fixture();
  await router.observe(event('tool_result', 'background_browser_open', {
    callId: 'uri-only', ok: true, data: { browserId: 'uri-page', url: 'file:///C:/workspace/hidden.html' },
    output: 'Opened {"path":"injected.html"}',
  }));
  await router.observe(event('tool_result', 'background_browser_close', { callId: 'uri-close', ok: true, data: { browserId: 'uri-page' } }));
  assert.equal(targets.length, 2);
  assert.equal(targets.every(target => !Object.hasOwn(target, 'path')), true);
});

test('all successful browser actions preserve the owner page path and latest URL through close', async () => {
  const { router, targets } = fixture();
  await run(router, 'background_browser_open', 'open', { path: '页面\\index.html' }, { browserId: 'browser-a', url: 'file:///C:/workspace/index.html' });
  const tools = ['navigate', 'click', 'fill', 'key', 'inspect', 'screenshot', 'close'];
  for (const action of tools) {
    const input = { browserId: 'browser-a', ...(action === 'navigate' ? { url: 'https://example.com/updated' } : {}) };
    const data = action === 'close' ? {} : { browserId: 'browser-a', url: 'https://example.com/updated' };
    if (action === 'screenshot') Object.defineProperty(data, 'computerImage', { get() { throw new Error('base64 must not be read'); } });
    await run(router, `background_browser_${action}`, action, input, data);
  }
  assert.equal(targets.length, 8);
  assert.equal(targets.every(target => target.browserId === 'browser-a' && target.path === '页面\\index.html'), true);
  assert.equal(targets.slice(1).every(target => target.url === 'https://example.com/updated'), true);
  assert.equal(targets.at(-1).kind, 'browser-close');
});

test('browser actions without tool_start accept structured browserId or their own exact input.browserId', async () => {
  const { router, targets } = fixture();
  await router.observe(event('tool_result', 'background_browser_inspect', { callId: 'returned', ok: true, data: { browserId: 'returned-browser', text: 'body update' } }));
  await router.observe(event('tool_result', 'background_browser_fill', { callId: 'input', ok: true, input: { browserId: 'input-browser', selector: 'textarea', value: 'updated body' } }));
  assert.deepEqual(targets.map(target => target.browserId), ['returned-browser', 'input-browser']);
  assert.equal(targets.every(target => !Object.hasOwn(target, 'path')), true);
});

test('armed browser downloads are not file artifacts and screenshots never replace the original HTML path', async () => {
  const { router, targets } = fixture();
  await run(router, 'background_browser_open', 'open', { path: 'page.html' }, { browserId: 'page' });
  await run(router, 'background_browser_download', 'armed', { browserId: 'page', name: 'future.pdf' }, { browserId: 'page', armed: true });
  assert.equal(targets.length, 1);
  await run(router, 'background_browser_screenshot', 'screenshot', { browserId: 'page' }, { browserId: 'page', path: 'capture.png', computerImage: { data: 'AAAA', path: 'capture.png' } });
  assert.equal(targets[1].kind, 'browser');
  assert.equal(targets[1].path, 'page.html');
  assert.equal(Object.hasOwn(targets[1], 'computerImage'), false);
  await run(router, 'background_browser_download', 'saved', { browserId: 'page' }, { browserId: 'page', path: 'downloads/actual.pdf' });
  assert.equal(targets[2].kind, 'file');
  assert.equal(targets[2].path, 'downloads/actual.pdf');
});

test('browser metadata belongs to the exact session, root and page even when browser IDs repeat', async () => {
  const { router, targets } = fixture();
  await run(router, 'background_browser_open', 'open-a', { path: 'a.html' }, { browserId: 'same' });
  await run(router, 'background_browser_open', 'open-b', { path: 'b.html' }, { browserId: 'same' }, { sessionId: 'session-b' });
  await run(router, 'background_browser_open', 'open-c', { path: 'c.html' }, { browserId: 'same' }, { workspaceRoot: OTHER_ROOT });
  await run(router, 'background_browser_open', 'open-other-page', { path: 'other.html' }, { browserId: 'other' });
  for (const owner of [{}, { sessionId: 'session-b' }, { workspaceRoot: OTHER_ROOT }]) await run(router, 'background_browser_inspect', 'inspect', { browserId: 'same' }, {}, owner);
  await run(router, 'background_browser_inspect', 'other-page', { browserId: 'other' }, {});
  await run(router, 'background_browser_inspect', 'foreign', { browserId: 'same' }, {}, { sessionId: 'unknown' });
  assert.deepEqual(targets.slice(4).map(target => target.path), ['a.html', 'b.html', 'c.html', 'other.html', undefined]);
});

test('failed, pending, malformed, mismatched and unknown browser operations cannot route', async () => {
  const { router, targets } = fixture();
  await router.observe(event('tool_result', 'background_browser_open', { callId: 'no-id', ok: true, output: '{"browserId":"fake"}' }));
  await router.observe(event('tool_result', 'background_browser_open', { callId: 'failed', ok: false, data: { browserId: 'fake' } }));
  await router.observe(event('tool_result', 'background_browser_open', { callId: 'pending', ok: true, status: 'pending', data: { browserId: 'fake' } }));
  await run(router, 'background_browser_click', 'mismatch', { browserId: 'one' }, { browserId: 'two' });
  await run(router, 'background_browser_open', 'bad-path', { path: 'https://example.com/page.html' }, { browserId: 'one' });
  await run(router, 'background_browser_open', 'bad-url', { url: 'javascript:alert(1)' }, { browserId: 'one' });
  await run(router, 'background_browser_eval', 'unknown', { browserId: 'one' }, { browserId: 'one' });
  await router.observe(event('tool_result', 'background_browser_open', { callId: 'bad-id', ok: true, data: { browserId: ['one'] } }));
  assert.deepEqual(targets, []);
});

test('successful close delivers saved HTML metadata once and then removes that page association', async () => {
  const { router, targets } = fixture();
  await run(router, 'background_browser_open', 'open', { path: 'final.html' }, { browserId: 'page', url: 'file:///C:/workspace/final.html' });
  await router.observe(event('tool_result', 'background_browser_close', { callId: 'failed-close', ok: false, data: { browserId: 'page' } }));
  const closed = event('tool_result', 'background_browser_close', { callId: 'close', ok: true, data: { browserId: 'page' } });
  await router.observe(closed);
  await router.observe(closed);
  await run(router, 'background_browser_inspect', 'after-close', { browserId: 'page' }, {});
  assert.equal(targets.length, 3);
  assert.deepEqual(targets[1], { kind: 'browser-close', browserId: 'page', ...OWNER, tool: 'background_browser_close', callId: 'close', path: 'final.html', url: 'file:///C:/workspace/final.html' });
  assert.equal(Object.hasOwn(targets[2], 'path'), false);
  assert.equal(Object.hasOwn(targets[2], 'url'), false);
});

test('excel_automate presents only a proven write action, never its read action', async () => {
  const { router, targets } = fixture();
  await run(router, 'excel_automate', 'read', { action: 'read', path: 'book.xlsx' }, { path: 'book.xlsx' });
  await router.observe(event('tool_result', 'excel_automate', { callId: 'unknown-action', ok: true, data: { path: 'book.xlsx' } }));
  await run(router, 'excel_automate', 'write', { action: 'write', path: 'book.xlsx', value: 'new cell' });
  assert.deepEqual(targets.map(target => target.callId), ['write']);
});

test('pending state is globally bounded and evicts only old fallback metadata', async () => {
  const { router, targets } = fixture();
  for (let index = 0; index <= 256; index += 1) await router.observe(event('tool_start', 'write_file', { callId: `pending-${index}`, input: { path: `${index}.pdf` } }));
  await router.observe(event('tool_result', 'write_file', { callId: 'pending-0', ok: true }));
  await router.observe(event('tool_result', 'write_file', { callId: 'pending-256', ok: true }));
  assert.deepEqual(targets.map(target => target.path), ['256.pdf']);
});

test('completed replay memory is bounded to the latest 1024 call IDs', async () => {
  const { router, targets } = fixture();
  for (let index = 0; index <= 1024; index += 1) await router.observe(event('tool_result', 'write_file', { callId: `done-${index}`, ok: true, data: { path: `${index}.pdf` } }));
  await router.observe(event('tool_result', 'write_file', { callId: 'done-1024', ok: true, data: { path: '1024.pdf' } }));
  assert.equal(targets.length, 1025);
  await router.observe(event('tool_result', 'write_file', { callId: 'done-0', ok: true, data: { path: '0.pdf' } }));
  assert.equal(targets.length, 1026);
});

test('browser ownership metadata is bounded to 128 pages', async () => {
  const { router, targets } = fixture();
  for (let index = 0; index <= 128; index += 1) await run(router, 'background_browser_open', `page-${index}`, { path: `${index}.html` }, { browserId: `browser-${index}` });
  await run(router, 'background_browser_inspect', 'old-page', { browserId: 'browser-0' }, {});
  await run(router, 'background_browser_inspect', 'new-page', { browserId: 'browser-128' }, {});
  assert.equal(targets.at(-2).path, undefined);
  assert.equal(targets.at(-1).path, '128.html');
});

test('clearWorkspace(root) clears pending, completed and browser data only for that root', async () => {
  const { router, targets } = fixture();
  for (const owner of [{}, { workspaceRoot: OTHER_ROOT }]) {
    await router.observe(event('tool_start', 'write_file', { callId: 'pending', input: { path: 'pending.pdf' }, ...owner }));
    await run(router, 'background_browser_open', 'open', { path: 'final.html' }, { browserId: 'page' }, owner);
  }
  router.clearWorkspace(OWNER.workspaceRoot);
  for (const owner of [{}, { workspaceRoot: OTHER_ROOT }]) {
    await router.observe(event('tool_result', 'write_file', { callId: 'pending', ok: true, ...owner }));
    await run(router, 'background_browser_inspect', 'inspect', { browserId: 'page' }, {}, owner);
  }
  assert.deepEqual(targets.slice(2).map(target => [target.kind, target.path]), [['browser', undefined], ['file', 'pending.pdf'], ['browser', 'final.html']]);
  const replay = event('tool_result', 'background_browser_open', { callId: 'open', ok: true, data: { browserId: 'page' } });
  assert.equal((await router.observe(replay)).kind, 'browser');
  assert.equal(await router.observe({ ...replay, workspaceRoot: OTHER_ROOT }), null);
});

test('clearWorkspace() resets all owners and permits completed IDs to be observed again', async () => {
  const { router, targets } = fixture();
  const result = event('tool_result', 'create_docx', { callId: 'repeat', ok: true, data: { path: 'report.docx' } });
  await router.observe(result);
  await router.observe({ ...result, sessionId: 'session-b', workspaceRoot: OTHER_ROOT });
  router.clearWorkspace();
  await router.observe(result);
  await router.observe({ ...result, sessionId: 'session-b', workspaceRoot: OTHER_ROOT });
  assert.equal(targets.length, 4);
});

test('clearSession optionally scopes cleanup to a root and otherwise clears that session across roots', async () => {
  const { router, targets } = fixture();
  const owners = [{}, { workspaceRoot: OTHER_ROOT }, { sessionId: 'session-b' }];
  for (const owner of owners) await run(router, 'background_browser_open', 'open', { path: 'final.html' }, { browserId: 'page' }, owner);
  router.clearSession(OWNER.sessionId, OWNER.workspaceRoot);
  for (const owner of owners) await run(router, 'background_browser_inspect', 'first', { browserId: 'page' }, {}, owner);
  assert.deepEqual(targets.slice(3).map(target => target.path), [undefined, 'final.html', 'final.html']);
  router.clearSession(OWNER.sessionId);
  for (const owner of owners) await run(router, 'background_browser_inspect', 'second', { browserId: 'page' }, {}, owner);
  assert.deepEqual(targets.slice(6).map(target => target.path), [undefined, undefined, 'final.html']);
});

test('turn and bridge lifecycle boundaries drop stale input without borrowing another owner input', async () => {
  const { router, targets } = fixture();
  for (const type of ['turn_start', 'turn_done', 'agent_offline']) {
    await router.observe(event('tool_start', 'write_file', { callId: type, input: { path: 'stale.pdf' } }));
    await router.observe(event(type, undefined));
    await router.observe(event('tool_result', 'write_file', { callId: type, ok: true }));
  }
  await router.observe(event('tool_start', 'write_file', { callId: 'owned', input: { path: 'owned.pdf' } }));
  await router.observe(event('tool_result', 'write_file', { callId: 'owned', ok: true, sessionId: 'other' }));
  assert.deepEqual(targets, []);
  await router.observe(event('tool_result', 'write_file', { callId: 'owned', ok: true }));
  assert.equal(targets[0].path, 'owned.pdf');
});

test('ambiguous same-tool legacy starts never guess a path, while structured results remain usable', async () => {
  const { router, targets } = fixture();
  for (const index of [1, 2]) await router.observe(event('tool_start', 'write_file', { index, input: { path: `${index}.html` } }));
  await router.observe(event('tool_result', 'write_file', { ok: true }));
  assert.equal(targets.length, 0);
  await router.observe(event('tool_result', 'write_file', { ok: true, data: { path: 'actual.html' } }));
  assert.equal(targets[0].path, 'actual.html');
});

test('observe always returns a safe promise and absorbs synchronous and asynchronous callback failures', async () => {
  let attempts = 0;
  const router = createArtifactPresentationRouter({ onTarget: target => {
    attempts += 1;
    if (target.callId === 'sync') throw new Error('sync callback');
    if (target.callId.startsWith('async')) return Promise.reject(new Error('async callback'));
  } });
  for (const callId of ['sync', 'async']) {
    const promise = router.observe(event('tool_result', 'write_file', { callId, ok: true, data: { path: 'report.pdf' } }));
    assert.equal(typeof promise.then, 'function');
    assert.equal(await promise, null);
  }
  void router.observe(event('tool_result', 'write_file', { callId: 'async-fire', ok: true, data: { path: 'report.pdf' } }));
  await new Promise(resolve => setImmediate(resolve));
  assert.equal((await router.observe(event('tool_result', 'write_file', { callId: 'next', ok: true, data: { path: 'report.pdf' } }))).kind, 'file');
  assert.equal(attempts, 4);
});

test('factory requires an onTarget callback and workspace drive roots are valid ownership tags', async () => {
  assert.throws(() => createArtifactPresentationRouter(), /onTarget/);
  const { router, targets } = fixture();
  await router.observe(event('tool_result', 'write_file', { workspaceRoot: 'C:\\', callId: 'drive', ok: true, data: { path: 'report.pdf' } }));
  assert.equal(targets[0].workspaceRoot, 'C:\\');
});
