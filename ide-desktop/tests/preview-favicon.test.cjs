// CommonJS, preview-favicon.test.cjs, Node's built-in test runner; no Electron required.
'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { deflateSync } = require('node:zlib');
const { setImmediate: next_turn } = require('node:timers/promises');
const { loadPreviewFavicon } = require('../electron/preview-favicon.cjs');

const PAGE = 'https://preview.example.test/project/index.html';
const ICON = 'https://preview.example.test/favicon.ico';
const LIMIT = 16384;

function crc32(bytes) {
  let crc = 0xffffffff;
  for (const byte of bytes) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit += 1) crc = (crc >>> 1) ^ ((crc & 1) ? 0xedb88320 : 0);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function png_chunk(type, payload) {
  const bytes = Buffer.alloc(payload.length + 12);
  bytes.writeUInt32BE(payload.length, 0);
  bytes.write(type, 4, 'latin1');
  payload.copy(bytes, 8);
  bytes.writeUInt32BE(crc32(bytes.subarray(4, bytes.length - 4)), bytes.length - 4);
  return bytes;
}

function png(width = 1, height = 1, exact_size) {
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header[8] = 8;
  header[9] = 6;
  const chunks = [
    Buffer.from('89504e470d0a1a0a', 'hex'), png_chunk('IHDR', header),
    png_chunk('IDAT', deflateSync(Buffer.alloc((width * 4 + 1) * height))),
  ];
  const end = png_chunk('IEND', Buffer.alloc(0));
  if (exact_size !== undefined) {
    const padding = exact_size - chunks.reduce((size, chunk) => size + chunk.length, 0) - end.length - 12;
    assert.ok(padding >= 2);
    const text = Buffer.alloc(padding, 65);
    text[0] = 107;
    text[1] = 0;
    chunks.push(png_chunk('tEXt', text));
  }
  return Buffer.concat([...chunks, end]);
}

const JPEG = Buffer.from('/9j/2wBDAAYEBQYFBAYGBQYHBwYIChAKCgkJChQODwwQFxQYGBcUFhYaHSUfGhsjHBYWICwgIyYnKSopGR8tMC0oMCUoKSj/2wBDAQcHBwoIChMKChMoGhYaKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCj/wAARCAABAAEDASIAAhEBAxEB/8QAFQABAQAAAAAAAAAAAAAAAAAAAAf/xAAUEAEAAAAAAAAAAAAAAAAAAAAA/8QAFAEBAAAAAAAAAAAAAAAAAAAABP/EABQRAQAAAAAAAAAAAAAAAAAAAAD/2gAMAwEAAhEDEQA/AIIAeC//2Q==', 'base64');
const GIF = Buffer.from('R0lGODlhAQABAIAAAExpcRQoPCH5BAUAAAAALAAAAAABAAEAAAICTAEAOw==', 'base64');
const WEBP = Buffer.from('UklGRjAAAABXRUJQVlA4ICQAAABQAQCdASoBAAEAAUAmJQBOgCgAAP76id+R2EN2HLri5shvAAA=', 'base64');
const WEBP_LOSSLESS = Buffer.from('UklGRh4AAABXRUJQVlA4TBEAAAAvAAAAAAdQlFKUp/+BiOh/AAA=', 'base64');

function bmp(width = 1, signed_height = 1) {
  const bytes = Buffer.alloc(54 + Math.ceil(width * 3 / 4) * 4 * Math.abs(signed_height));
  bytes.write('BM');
  bytes.writeUInt32LE(bytes.length, 2);
  bytes.writeUInt32LE(54, 10);
  bytes.writeUInt32LE(40, 14);
  bytes.writeInt32LE(width, 18);
  bytes.writeInt32LE(signed_height, 22);
  bytes.writeUInt16LE(1, 26);
  bytes.writeUInt16LE(24, 28);
  return bytes;
}

function icon_dib(width = 1, height = 1) {
  const bytes = Buffer.alloc(40 + width * height * 4 + Math.ceil(width / 32) * 4 * height);
  bytes.writeUInt32LE(40, 0);
  bytes.writeInt32LE(width, 4);
  bytes.writeInt32LE(height * 2, 8);
  bytes.writeUInt16LE(1, 12);
  bytes.writeUInt16LE(32, 14);
  return bytes;
}

function ico(entries = [{ bytes: png(), width: 1, height: 1 }]) {
  const directory = Buffer.alloc(6 + entries.length * 16);
  directory.writeUInt16LE(1, 2);
  directory.writeUInt16LE(entries.length, 4);
  let start = directory.length;
  entries.forEach((entry, index) => {
    const offset = 6 + index * 16;
    directory[offset] = entry.width === 256 ? 0 : entry.width;
    directory[offset + 1] = entry.height === 256 ? 0 : entry.height;
    directory.writeUInt16LE(1, offset + 4);
    directory.writeUInt16LE(32, offset + 6);
    directory.writeUInt32LE(entry.bytes.length, offset + 8);
    directory.writeUInt32LE(start, offset + 12);
    start += entry.bytes.length;
  });
  return Buffer.concat([directory, ...entries.map((entry) => entry.bytes)]);
}

function webp_chunk(type, payload) {
  const bytes = Buffer.alloc(8 + payload.length + (payload.length & 1));
  bytes.write(type, 0, 'latin1');
  bytes.writeUInt32LE(payload.length, 4);
  payload.copy(bytes, 8);
  return bytes;
}

function webp_container(chunks) {
  const payload = Buffer.concat([Buffer.from('WEBP'), ...chunks]);
  const header = Buffer.alloc(8);
  header.write('RIFF');
  header.writeUInt32LE(payload.length, 4);
  return Buffer.concat([header, payload]);
}

function extended_webp(width = 1, height = 1, frame_header) {
  const header = Buffer.alloc(10);
  header.writeUIntLE(width - 1, 4, 3);
  header.writeUIntLE(height - 1, 7, 3);
  if (frame_header) {
    header[0] = 2;
    return webp_container([
      webp_chunk('VP8X', header), webp_chunk('ANIM', Buffer.alloc(6)),
      webp_chunk('ANMF', Buffer.concat([frame_header, WEBP.subarray(12)])),
    ]);
  }
  return webp_container([webp_chunk('VP8X', header), WEBP.subarray(12)]);
}

function data_url(bytes, mime = 'image/png') {
  return `data:${mime};base64,${bytes.toString('base64')}`;
}

function response(bytes = png(), mime = 'image/png', headers = {}) {
  return new Response(bytes, { headers: { 'content-type': mime, ...headers } });
}

function fake_session(handler = () => new Response(null, { status: 404 })) {
  const calls = [];
  const session = {
    calls,
    fetch(url, init) {
      assert.equal(this, session);
      calls.push({ url, init });
      return handler(url, init, calls.length);
    },
  };
  return session;
}

function load_bytes(bytes, mime = 'image/png', headers = {}) {
  const session = fake_session(() => response(bytes, mime, headers));
  return loadPreviewFavicon(session, ['/favicon.ico'], PAGE);
}

function redirect(location, status = 302) {
  return new Response(null, { status, headers: { location } });
}

test('format whitelist validates headers and restricted inline data without fetching', async () => {
  for (const [mime, bytes] of [
    ['image/png', png()], ['image/jpeg', JPEG], ['image/gif', GIF],
    ['image/webp', WEBP], ['image/webp', WEBP_LOSSLESS], ['image/webp', extended_webp()],
    ['image/bmp', bmp()], ['image/x-icon', ico()], ['image/vnd.microsoft.icon', ico()],
  ]) {
    const canonical = mime === 'image/vnd.microsoft.icon' ? 'image/x-icon' : mime;
    assert.equal(await load_bytes(bytes, mime), data_url(bytes, canonical), mime);
    const session = fake_session(() => { throw new Error('Inline icon must not fetch'); });
    assert.equal(await loadPreviewFavicon(session, [data_url(bytes, mime)], PAGE), data_url(bytes, canonical));
    assert.equal(session.calls.length, 0);
    assert.equal(await load_bytes(bytes.subarray(0, 10), mime), null);
  }
  for (const mime of ['image/svg+xml', 'text/html', 'application/octet-stream', 'image/avif']) {
    assert.equal(await load_bytes(png(), mime), null);
  }
  assert.equal(await load_bytes(Buffer.from('<svg onload="alert(1)"/>')), null);
  assert.equal(await load_bytes(JPEG, 'image/png'), null);
  for (const value of ['data:image/png,not-base64', 'data:image/svg+xml;base64,PHN2Zy8+', `${data_url(png())}!`, 'data:image/png;base64,AB==', 'data:image/png;base64,' + 'A'.repeat(22000)]) {
    assert.equal(await loadPreviewFavicon(null, [value], PAGE), null);
  }
});

test('16 KiB cap checks inline bytes, declared length and cumulative streamed bytes', async () => {
  const exact = png(1, 1, LIMIT);
  assert.equal(await load_bytes(exact), data_url(exact));
  assert.equal(await loadPreviewFavicon(null, [data_url(exact)], PAGE), data_url(exact));
  const oversized = png(1, 1, LIMIT + 1);
  assert.equal(await load_bytes(oversized), null);
  assert.equal(await loadPreviewFavicon(null, [data_url(oversized)], PAGE), null);
  let reads = 0;
  let cancelled = false;
  const declared = new ReadableStream({ pull() { reads += 1; }, cancel() { cancelled = true; } }, { highWaterMark: 0 });
  const session = fake_session(() => new Response(declared, { headers: { 'content-type': 'image/png', 'content-length': String(LIMIT + 1) } }));
  assert.equal(await loadPreviewFavicon(session, ['/favicon.ico'], PAGE), null);
  assert.equal(reads, 0);
  assert.equal(cancelled, true);
  for (const length of [undefined, '1']) {
    reads = 0;
    cancelled = false;
    const body = new ReadableStream({
      pull(controller) { reads += 1; controller.enqueue(reads === 1 ? exact : Buffer.from([0])); },
      cancel() { cancelled = true; },
    }, { highWaterMark: 0 });
    const headers = { 'content-type': 'image/png' };
    if (length) headers['content-length'] = length;
    const streaming = fake_session(() => new Response(body, { headers }));
    assert.equal(await loadPreviewFavicon(streaming, ['/favicon.ico'], PAGE), null);
    assert.equal(reads, 2);
    assert.equal(cancelled, true);
    assert.equal(streaming.calls[0].init.signal.aborted, true);
  }
});

test('pixel cap accepts 512 and rejects 513, zero and hidden GIF/ICO dimensions', async () => {
  assert.equal(await load_bytes(png(512, 512)), data_url(png(512, 512)));
  for (const [width, height] of [[513, 1], [1, 513], [0, 1]]) {
    const bytes = Buffer.from(png());
    bytes.writeUInt32BE(width, 16);
    bytes.writeUInt32BE(height, 20);
    bytes.writeUInt32BE(crc32(bytes.subarray(12, 29)), 29);
    assert.equal(await load_bytes(bytes), null);
  }
  const jpeg = Buffer.from(JPEG);
  jpeg.writeUInt16BE(513, jpeg.indexOf(Buffer.from([0xff, 0xc0])) + 7);
  assert.equal(await load_bytes(jpeg, 'image/jpeg'), null);
  const gif = Buffer.from(GIF);
  gif.writeUInt16LE(513, gif.indexOf(0x2c) + 5);
  assert.equal(await load_bytes(gif, 'image/gif'), null);
  const webp = Buffer.from(WEBP);
  webp.writeUInt16LE(513, 26);
  assert.equal(await load_bytes(webp, 'image/webp'), null);
  const bitmap = bmp();
  bitmap.writeInt32LE(-513, 22);
  assert.equal(await load_bytes(bitmap, 'image/bmp'), null);
  assert.equal(await load_bytes(ico([{ bytes: png(513, 1), width: 1, height: 1 }]), 'image/x-icon'), null);
});

test('same-origin filtering rejects private/cross-origin sources and never forwards capability headers', async () => {
  const session = fake_session();
  assert.equal(await loadPreviewFavicon(session, [
    'https://third.test/a', '//third.test/a', 'https://sub.preview.example.test/a',
    'http://preview.example.test/a', 'https://preview.example.test:444/a',
    'http://localhost:3000/a', 'http://127.0.0.1/a', 'http://10.0.0.1/a',
    'http://169.254.169.254/a', 'http://2130706433/a', 'http://[::1]/a',
    'https://name:secret@preview.example.test/a', 'file:///C:/private/icon.png',
    'blob:https://preview.example.test/id', 'https://preview.example.test/' + 'x'.repeat(8192),
  ], PAGE), null);
  assert.deepEqual(session.calls.map((call) => call.url), [ICON]);
  for (const page of ['file:///C:/index.html', 'zcode-preview://capability/index.html', 'data:text/html,test', 'about:blank']) {
    const blocked = fake_session();
    assert.equal(await loadPreviewFavicon(blocked, [ICON, data_url(png())], page), null);
    assert.equal(blocked.calls.length, 0);
  }
  const allowed = fake_session(() => response());
  assert.equal(await loadPreviewFavicon(allowed, ['./icon.png#fragment'], PAGE, {
    headers: { 'x-preview-capability': 'must-not-leak', authorization: 'must-not-leak' },
    redirect: 'follow', credentials: 'include',
  }), data_url(png()));
  assert.equal(allowed.calls[0].url, 'https://preview.example.test/project/icon.png');
  const init = allowed.calls[0].init;
  assert.equal(init.headers, undefined);
  assert.equal(init.redirect, 'manual');
  assert.ok(init.signal instanceof AbortSignal);
  assert.equal(init.credentials, 'omit');
  assert.equal(init.referrerPolicy, 'no-referrer');
  assert.equal(init.bypassCustomProtocolHandlers, true);
});

test('localhost development accepts the exact origin but rejects another port or hostname', async () => {
  for (const page of ['http://localhost:5173/app', 'http://127.0.0.1:5173/app', 'http://[::1]:5173/app']) {
    const session = fake_session(() => response());
    assert.equal(await loadPreviewFavicon(session, ['/favicon.ico'], page), data_url(png()));
    assert.equal(session.calls[0].url, new URL('/favicon.ico', page).href);
  }
  const blocked = fake_session();
  assert.equal(await loadPreviewFavicon(blocked, ['http://localhost:3000/a', 'http://127.0.0.1:5173/a'], 'http://localhost:5173/'), null);
  assert.deepEqual(blocked.calls.map((call) => call.url), ['http://localhost:5173/favicon.ico']);
});

test('manual redirects allow three hops, check each origin, and fail closed on exceptions', async () => {
  const three = fake_session((url, init, count) => count <= 3 ? redirect(`/hop-${count}`) : response());
  assert.equal(await loadPreviewFavicon(three, ['/favicon.ico'], PAGE), data_url(png()));
  assert.equal(three.calls.length, 4);
  const four = fake_session((url, init, count) => redirect(`/hop-${count}`));
  assert.equal(await loadPreviewFavicon(four, ['/favicon.ico'], PAGE), null);
  assert.equal(four.calls.length, 4);
  assert.ok(!four.calls.some((call) => call.url.endsWith('/hop-4')));
  for (const location of ['https://third.test/a', 'http://127.0.0.1/a', 'https://preview.example.test:444/a', 'file:///C:/secret', data_url(png())]) {
    const blocked = fake_session((url, init, count) => redirect(count === 1 ? '/allowed-hop' : location));
    assert.equal(await loadPreviewFavicon(blocked, ['/favicon.ico'], PAGE), null);
    assert.deepEqual(blocked.calls.map((call) => call.url), [ICON, 'https://preview.example.test/allowed-hop']);
  }
  const loop = fake_session(() => redirect('/favicon.ico'));
  assert.equal(await loadPreviewFavicon(loop, ['/favicon.ico'], PAGE), null);
  assert.equal(loop.calls.length, 1);
  const rejected = fake_session(() => Promise.reject(new Error('Redirect was cancelled')));
  assert.equal(await loadPreviewFavicon(rejected, ['/favicon.ico', '/other'], PAGE), null);
  assert.equal(rejected.calls.length, 1);
});

test('cancellation before/during fetch or body reading returns null and releases the request', async () => {
  const already = new AbortController();
  already.abort();
  const unused = fake_session();
  assert.equal(await loadPreviewFavicon(unused, [data_url(png()), ICON], PAGE, { signal: already.signal }), null);
  assert.equal(unused.calls.length, 0);
  const caller = new AbortController();
  const stalled = fake_session(() => new Promise(() => {}));
  const pending = loadPreviewFavicon(stalled, ['/favicon.ico', '/other'], PAGE, { signal: caller.signal });
  caller.abort();
  assert.equal(await pending, null);
  assert.equal(stalled.calls.length, 1);
  assert.equal(stalled.calls[0].init.signal.aborted, true);
  const reading = new AbortController();
  let cancelled = false;
  const streaming = fake_session(() => new Response(new ReadableStream({
    start(controller) { controller.enqueue(png().subarray(0, 8)); },
    cancel() { cancelled = true; },
  }), { headers: { 'content-type': 'image/png' } }));
  const body_pending = loadPreviewFavicon(streaming, ['/favicon.ico'], PAGE, { signal: reading.signal });
  await next_turn();
  reading.abort();
  assert.equal(await body_pending, null);
  assert.equal(cancelled, true);
  assert.equal(streaming.calls[0].init.signal.aborted, true);
});

test('five-second total budget includes candidates, redirects and a stalled body', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let resolve_first;
  let resolve_second;
  let cancelled = false;
  const session = fake_session((url, init, count) => {
    if (count === 1) return new Promise((resolve) => { resolve_first = resolve; });
    if (count === 2) return new Promise((resolve) => { resolve_second = resolve; });
    return new Response(new ReadableStream({ cancel() { cancelled = true; } }), { headers: { 'content-type': 'image/png' } });
  });
  let settled = false;
  const pending = loadPreviewFavicon(session, ['/missing', '/favicon.ico'], PAGE).then((value) => { settled = true; return value; });
  t.mock.timers.tick(2000);
  resolve_first(new Response(null, { status: 404 }));
  await next_turn();
  assert.equal(session.calls.length, 2);
  t.mock.timers.tick(2000);
  resolve_second(redirect('/final.png'));
  await next_turn();
  assert.equal(session.calls.length, 3);
  t.mock.timers.tick(999);
  await next_turn();
  assert.equal(settled, false);
  t.mock.timers.tick(1);
  assert.equal(await pending, null);
  assert.equal(cancelled, true);
  assert.ok(session.calls.every((call) => call.init.signal.aborted));
});
