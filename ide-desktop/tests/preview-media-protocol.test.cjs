'use strict';

const { describe, it, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { kindForPath } = require('../electron/preview-policy.cjs');
const { MEDIA_PREVIEW_FORMATS } = require('../electron/media-preview.cjs');
const { SCHEME, registerSchemePrivileges, handlePreviewProtocol } = require('../electron/preview-protocol.cjs');

describe('sidebar media protocol', () => {
  let temporaryRoot;
  let workspaceRoot;
  let pickedRoot;
  let handler;
  let registry;
  const largeSize = 64 * 1024 * 1024 + 17;
  const encodePath = (relativePath) => relativePath.replace(/\\/g, '/').split('/').map(encodeURIComponent).join('/');
  const entry = (relativePath, kind = 'video', extra = {}) => ({
    workspaceRoot,
    absolutePath: path.join(workspaceRoot, relativePath),
    kind,
    ...extra,
  });
  const request = (relativePath = 'clip.mp4', options = {}) => handler({
    url: `${SCHEME}://${options.token || 'media'}/${encodePath(relativePath)}`,
    method: options.method || 'GET',
    headers: new Headers(options.range === undefined ? {} : { range: options.range }),
  });

  before(async () => {
    temporaryRoot = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'sidebar-media-'));
    temporaryRoot = await fs.promises.realpath(temporaryRoot);
    workspaceRoot = path.join(temporaryRoot, 'workspace');
    pickedRoot = path.join(temporaryRoot, 'picked');
    await fs.promises.mkdir(path.join(workspaceRoot, 'site', 'assets'), { recursive: true });
    await fs.promises.mkdir(pickedRoot);
    await fs.promises.mkdir(path.join(workspaceRoot, '.git'));
    await fs.promises.writeFile(path.join(workspaceRoot, 'clip.mp4'), '0123456789');
    await fs.promises.writeFile(path.join(workspaceRoot, 'other.mp4'), 'other file');
    await fs.promises.writeFile(path.join(workspaceRoot, 'empty.mp3'), '');
    await fs.promises.writeFile(path.join(workspaceRoot, '.env'), 'secret');
    await fs.promises.writeFile(path.join(workspaceRoot, '.git', 'config'), 'secret');
    await fs.promises.writeFile(path.join(workspaceRoot, 'site', 'index.html'), '<link href="assets/theme.css">');
    await fs.promises.writeFile(path.join(workspaceRoot, 'site', 'assets', 'theme.css'), 'body { color: red; }');
    await fs.promises.writeFile(path.join(workspaceRoot, 'site', 'assets', '演示 #100%.mp4'), 'encoded media');
    await fs.promises.writeFile(path.join(pickedRoot, 'chosen.mp4'), 'picked media');
    await fs.promises.writeFile(path.join(pickedRoot, 'sibling.mp4'), 'private sibling');
    await fs.promises.writeFile(path.join(pickedRoot, 'index.html'), '<html></html>');
    await fs.promises.symlink(pickedRoot, path.join(workspaceRoot, 'escape'), 'junction');
    await fs.promises.symlink(path.join(workspaceRoot, 'site'), path.join(workspaceRoot, 'alias'), 'junction');
    const large = await fs.promises.open(path.join(workspaceRoot, 'large.mp4'), 'w');
    try {
      await large.truncate(largeSize);
      await large.write(Buffer.from('TAIL'), 0, 4, largeSize - 4);
    } finally {
      await large.close();
    }
  });

  after(async () => {
    await fs.promises.rm(temporaryRoot, { recursive: true, force: true });
  });

  beforeEach(() => {
    registry = new Map([
      ['media', entry('clip.mp4')],
      ['html', entry('site/index.html', 'html')],
      ['large', entry('large.mp4')],
      ['empty', entry('empty.mp3', 'audio')],
      ['picked', entry('chosen.mp4', 'video', {
        fileRoot: pickedRoot,
        absolutePath: path.join(pickedRoot, 'chosen.mp4'),
        userSelected: true,
      })],
    ]);
    handlePreviewProtocol({ protocol: { handle(scheme, callback) {
      assert.equal(scheme, SCHEME);
      handler = callback;
    } } }, registry);
  });

  it('registers a secure standard streaming scheme', () => {
    let registered;
    registerSchemePrivileges({ registerSchemesAsPrivileged(schemes) { registered = schemes; } });
    assert.equal(registered[0].scheme, SCHEME);
    assert.equal(registered[0].privileges.stream, true);
    assert.equal(registered[0].privileges.standard, true);
    assert.equal(registered[0].privileges.secure, true);
    assert.equal(registered[0].privileges.supportFetchAPI, true);
  });

  for (const format of MEDIA_PREVIEW_FORMATS) {
    it(`classifies and serves ${format.extension} using the shared media table`, async () => {
      const name = `format${format.extension.toUpperCase()}`;
      assert.equal(kindForPath(`C:\\clips\\${name}`), format.kind);
      await fs.promises.writeFile(path.join(workspaceRoot, name), 'format bytes');
      registry.set('format', entry(name, format.kind));
      const response = await request(name, { token: 'format' });
      assert.equal(response.status, 200);
      assert.equal(response.headers.get('content-type'), format.mediaType);
      assert.equal(await response.text(), 'format bytes');
    });
  }

  const ranges = [
    ['bytes=2-5', '2345', 'bytes 2-5/10'],
    ['bytes=4-', '456789', 'bytes 4-9/10'],
    ['bytes=-4', '6789', 'bytes 6-9/10'],
    ['bytes=7-99', '789', 'bytes 7-9/10'],
    ['bytes=-99', '0123456789', 'bytes 0-9/10'],
    ['bytes=0-0', '0', 'bytes 0-0/10'],
    ['bytes=5-999999999999999999999999', '56789', 'bytes 5-9/10'],
    ['bytes=-999999999999999999999999', '0123456789', 'bytes 0-9/10'],
  ];
  for (const [range, content, contentRange] of ranges) {
    it(`serves the exact bytes for ${range}`, async () => {
      const response = await request('clip.mp4', { range });
      assert.equal(response.status, 206);
      assert.equal(response.headers.get('content-range'), contentRange);
      assert.equal(response.headers.get('content-length'), String(content.length));
      assert.equal(response.headers.get('accept-ranges'), 'bytes');
      assert.equal(response.headers.get('cache-control'), 'no-store');
      assert.equal(response.headers.get('x-content-type-options'), 'nosniff');
      assert.equal(await response.text(), content);
    });
  }

  for (const range of ['bytes=10-', 'bytes=7-2', 'bytes=-0', 'bytes=-', 'bytes=1-2,4-5', 'bytes=one-two', 'items=0-1', 'prefix bytes=0-1', 'bytes=1-2junk', 'bytes=999999999999999999999999-', '']) {
    it(`rejects the malformed or unsatisfiable range ${JSON.stringify(range)}`, async () => {
      const response = await request('clip.mp4', { range });
      assert.equal(response.status, 416);
      assert.equal(response.headers.get('content-range'), 'bytes */10');
      assert.equal(response.headers.get('content-length'), '0');
      assert.equal(response.headers.get('accept-ranges'), 'bytes');
      assert.equal(await response.text(), '');
    });
  }

  it('returns full metadata for HEAD and ignores Range without reading bytes', async (context) => {
    const originalOpen = fs.promises.open.bind(fs.promises);
    let reads = 0;
    let opened;
    context.mock.method(fs.promises, 'open', async (...args) => {
      opened = await originalOpen(...args);
      context.mock.method(opened, 'read', async () => { reads++; throw new Error('HEAD read a body'); });
      return opened;
    });
    const response = await request('clip.mp4', { method: 'HEAD', range: 'bytes=2-3' });
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('content-length'), '10');
    assert.equal(response.headers.get('content-type'), 'video/mp4');
    assert.equal(response.headers.get('content-range'), null);
    assert.equal(response.body, null);
    assert.equal(reads, 0);
    assert.equal(opened.fd, -1);
  });

  it('omits bodies on HEAD failures and rejects unsupported methods', async () => {
    const head = await request('clip.mp4', { method: 'HEAD', token: 'missing' });
    assert.equal(head.status, 403);
    assert.equal(head.body, null);
    const post = await request('clip.mp4', { method: 'POST' });
    assert.equal(post.status, 405);
    assert.equal(post.headers.get('allow'), 'GET, HEAD');
  });

  it('supports empty files and rejects any range against an empty file', async () => {
    const empty = await request('empty.mp3', { token: 'empty' });
    assert.equal(empty.status, 200);
    assert.equal(empty.headers.get('content-length'), '0');
    assert.equal(await empty.text(), '');
    const range = await request('empty.mp3', { token: 'empty', range: 'bytes=0-' });
    assert.equal(range.status, 416);
    assert.equal(range.headers.get('content-range'), 'bytes */0');
  });

  it('seeks beyond the old 50 MB cap in a sparse media file without reading it all', async (context) => {
    context.mock.method(fs, 'readFileSync', () => { throw new Error('Read-all is forbidden'); });
    context.mock.method(fs.promises, 'readFile', async () => { throw new Error('Read-all is forbidden'); });
    const response = await request('large.mp4', { token: 'large', range: 'bytes=-4' });
    assert.equal(response.status, 206);
    assert.equal(response.headers.get('content-range'), `bytes ${largeSize - 4}-${largeSize - 1}/${largeSize}`);
    assert.equal(response.headers.get('content-length'), '4');
    assert.equal(await response.text(), 'TAIL');
  });

  it('streams a large full response with backpressure and closes its file on cancellation', async (context) => {
    const originalOpen = fs.promises.open.bind(fs.promises);
    let opened;
    let reads = 0;
    let closes = 0;
    context.mock.method(fs.promises, 'open', async (...args) => {
      opened = await originalOpen(...args);
      const originalRead = opened.read.bind(opened);
      const originalClose = opened.close.bind(opened);
      context.mock.method(opened, 'read', async (...readArgs) => { reads++; return originalRead(...readArgs); });
      context.mock.method(opened, 'close', async () => { closes++; return originalClose(); });
      return opened;
    });
    const response = await request('large.mp4', { token: 'large' });
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('content-length'), String(largeSize));
    assert.ok(response.body instanceof ReadableStream);
    assert.equal(reads, 0);
    const reader = response.body.getReader();
    const first = await reader.read();
    assert.equal(first.value.byteLength, 64 * 1024);
    assert.equal(reads, 1);
    await reader.cancel();
    assert.equal(closes, 1);
    assert.equal(opened.fd, -1);
  });

  it('closes a file when a response is cancelled before its first read', async (context) => {
    const originalOpen = fs.promises.open.bind(fs.promises);
    let opened;
    context.mock.method(fs.promises, 'open', async (...args) => {
      opened = await originalOpen(...args);
      return opened;
    });
    const response = await request();
    await response.body.cancel();
    assert.equal(opened.fd, -1);
  });

  it('rejects token reuse for a different workspace file', async () => {
    const response = await request('other.mp4');
    assert.equal(response.status, 403);
  });

  it('requires a file binding on non-HTML tokens', async () => {
    registry.set('media', { workspaceRoot, kind: 'video' });
    assert.equal((await request()).status, 403);
  });

  it('serves an explicitly picked file outside the workspace using fileRoot', async () => {
    const response = await request('chosen.mp4', { token: 'picked' });
    assert.equal(response.status, 200);
    assert.equal(await response.text(), 'picked media');
  });

  it('rejects a picked token for a sibling file even under its allowed fileRoot', async () => {
    assert.equal((await request('sibling.mp4', { token: 'picked' })).status, 403);
  });

  it('ignores fileRoot unless userSelected is strictly true', async () => {
    for (const userSelected of [undefined, false, 'true']) {
      registry.set('picked', entry('chosen.mp4', 'video', {
        absolutePath: path.join(pickedRoot, 'chosen.mp4'), fileRoot: pickedRoot, userSelected,
      }));
      assert.equal((await request('chosen.mp4', { token: 'picked' })).status, 404);
    }
  });

  it('requires the parent-provided fileRoot for explicitly picked entries', async () => {
    delete registry.get('picked').fileRoot;
    assert.equal((await request('chosen.mp4', { token: 'picked' })).status, 403);
  });

  it('keeps explicitly picked HTML tokens bound to their exact file', async () => {
    registry.set('picked-html', entry('index.html', 'html', {
      absolutePath: path.join(pickedRoot, 'index.html'), fileRoot: pickedRoot, userSelected: true,
    }));
    const document = await request('index.html', { token: 'picked-html' });
    assert.equal(document.status, 200);
    await document.text();
    assert.equal((await request('sibling.mp4', { token: 'picked-html' })).status, 403);
  });

  it('preserves relative HTML assets within the canonical workspace', async () => {
    const documentUrl = `${SCHEME}://html/site/index.html`;
    const assetUrl = new URL('assets/theme.css', documentUrl).href;
    const response = await handler({ url: assetUrl, method: 'GET', headers: new Headers() });
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('content-type'), 'text/css; charset=utf-8');
    assert.equal(await response.text(), 'body { color: red; }');
  });

  it('handles encoded Unicode, spaces, hash, percent and path separators once', async () => {
    const response = await request('site\\assets\\演示 #100%.mp4', { token: 'html' });
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('content-type'), 'video/mp4');
    assert.equal(await response.text(), 'encoded media');
    const legacy = await handler({
      url: `${SCHEME}://html/${encodeURIComponent('site/assets/演示 #100%.mp4')}`,
      headers: new Headers(),
    });
    assert.equal(legacy.status, 200);
    assert.equal(await legacy.text(), 'encoded media');
  });

  it('rejects malformed URL escapes without turning them into server errors', async () => {
    const response = await handler({ url: `${SCHEME}://media/%ZZ`, headers: new Headers() });
    assert.equal(response.status, 400);
  });

  it('blocks lexical traversal, secret files, directories and symlink escapes for HTML assets', async () => {
    for (const relativePath of ['.env', '.git/config', 'escape/chosen.mp4', 'site/assets']) {
      assert.equal((await request(relativePath, { token: 'html' })).status, 403, relativePath);
    }
    const response = await handler({
      url: `${SCHEME}://html/..%2fpicked%2fchosen.mp4`, headers: new Headers(),
    });
    assert.equal(response.status, 403);
  });

  it('compares the canonical target instead of trusting a symlink alias', async () => {
    const relativePath = 'alias/assets/演示 #100%.mp4';
    registry.set('alias', entry(relativePath));
    assert.equal((await request(relativePath, { token: 'alias' })).status, 403);
  });

  it('honors registry revocation associated with the current workspace', async () => {
    assert.equal(registry.get('picked').workspaceRoot, workspaceRoot);
    registry.clear();
    assert.equal((await request()).status, 403);
    assert.equal((await request('chosen.mp4', { token: 'picked' })).status, 403);
  });
});
