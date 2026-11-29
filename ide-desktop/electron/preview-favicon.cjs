// CommonJS, preview-favicon.cjs, Electron 32 main process (also testable in Node).
'use strict';

const MAX_BYTES = 16 * 1024;
const MAX_DIMENSION = 512;
const MAX_URL_BYTES = 8192;
const MAX_DATA_URL_BYTES = Math.ceil(MAX_BYTES * 4 / 3) + 64;
const TIMEOUT_MS = 5000;
const MAX_REDIRECTS = 3;
const PNG_SIGNATURE = Buffer.from('89504e470d0a1a0a', 'hex');
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const MIME_TYPES = new Map([
  ['image/png', 'image/png'], ['image/jpeg', 'image/jpeg'],
  ['image/gif', 'image/gif'], ['image/webp', 'image/webp'],
  ['image/bmp', 'image/bmp'], ['image/x-icon', 'image/x-icon'],
  ['image/vnd.microsoft.icon', 'image/x-icon'],
]);

function valid_dimensions(width, height) {
  return Number.isInteger(width) && Number.isInteger(height)
    && width > 0 && height > 0 && width <= MAX_DIMENSION && height <= MAX_DIMENSION;
}

function png_dimensions(bytes) {
  if (bytes.length < 33 || !bytes.subarray(0, 8).equals(PNG_SIGNATURE)
    || bytes.readUInt32BE(8) !== 13 || bytes.toString('ascii', 12, 16) !== 'IHDR') return null;
  return [bytes.readUInt32BE(16), bytes.readUInt32BE(20)];
}

function jpeg_dimensions(bytes) {
  if (bytes.length < 4 || bytes[0] !== 0xff || bytes[1] !== 0xd8) return null;
  let offset = 2;
  while (offset < bytes.length) {
    if (bytes[offset++] !== 0xff) return null;
    while (bytes[offset] === 0xff) offset += 1;
    const marker = bytes[offset++];
    if (marker === undefined || marker === 0 || marker === 0xd8
      || marker === 0xd9 || marker === 0xda) return null;
    if (marker === 1 || (marker >= 0xd0 && marker <= 0xd7)) continue;
    if (offset + 2 > bytes.length) return null;
    const length = bytes.readUInt16BE(offset);
    if (length < 2 || offset + length > bytes.length) return null;
    if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) {
      if (length < 11 || bytes[offset + 7] === 0 || length !== 8 + bytes[offset + 7] * 3) return null;
      return [bytes.readUInt16BE(offset + 5), bytes.readUInt16BE(offset + 3)];
    }
    offset += length;
  }
  return null;
}

function skip_gif_blocks(bytes, offset) {
  while (offset < bytes.length) {
    const length = bytes[offset++];
    if (length === 0) return offset;
    offset += length;
  }
  return -1;
}

function gif_dimensions(bytes) {
  if (bytes.length < 13 || !['GIF87a', 'GIF89a'].includes(bytes.toString('ascii', 0, 6))) return null;
  const width = bytes.readUInt16LE(6);
  const height = bytes.readUInt16LE(8);
  if (!valid_dimensions(width, height)) return null;
  let offset = 13 + ((bytes[10] & 0x80) ? 3 * (2 ** ((bytes[10] & 7) + 1)) : 0);
  let has_frame = false;
  while (offset >= 0 && offset < bytes.length) {
    const tag = bytes[offset++];
    if (tag === 0x3b) return has_frame ? [width, height] : null;
    if (tag === 0x21) {
      if (offset >= bytes.length) return null;
      offset = skip_gif_blocks(bytes, offset + 1);
    } else if (tag === 0x2c) {
      if (offset + 9 > bytes.length) return null;
      const left = bytes.readUInt16LE(offset);
      const top = bytes.readUInt16LE(offset + 2);
      const frame_width = bytes.readUInt16LE(offset + 4);
      const frame_height = bytes.readUInt16LE(offset + 6);
      if (!valid_dimensions(frame_width, frame_height)
        || left + frame_width > width || top + frame_height > height) return null;
      const packed = bytes[offset + 8];
      offset += 9 + ((packed & 0x80) ? 3 * (2 ** ((packed & 7) + 1)) : 0);
      if (offset >= bytes.length || bytes[offset] < 2 || bytes[offset] > 8) return null;
      offset = skip_gif_blocks(bytes, offset + 1);
      has_frame = true;
    } else return null;
  }
  return null;
}

function webp_frame_dimensions(bytes, type) {
  if (type === 'VP8 ' && bytes.length >= 10 && (bytes[0] & 1) === 0
    && bytes[3] === 0x9d && bytes[4] === 1 && bytes[5] === 0x2a) {
    return [bytes.readUInt16LE(6) & 0x3fff, bytes.readUInt16LE(8) & 0x3fff];
  }
  if (type === 'VP8L' && bytes.length >= 5 && bytes[0] === 0x2f) {
    const bits = bytes.readUInt32LE(1);
    if ((bits >>> 29) !== 0) return null;
    return [(bits & 0x3fff) + 1, ((bits >>> 14) & 0x3fff) + 1];
  }
  return null;
}

function webp_chunks_dimensions(bytes, start, end, nested = false) {
  let canvas = null;
  let image = null;
  let offset = start;
  while (offset + 8 <= end) {
    const type = bytes.toString('ascii', offset, offset + 4);
    const length = bytes.readUInt32LE(offset + 4);
    const payload_start = offset + 8;
    const next = payload_start + length + (length & 1);
    if (next > end) return null;
    const payload = bytes.subarray(payload_start, payload_start + length);
    let dimensions = null;
    if (type === 'VP8X') {
      if (nested || offset !== start || length !== 10) return null;
      canvas = [payload.readUIntLE(4, 3) + 1, payload.readUIntLE(7, 3) + 1];
      if (!valid_dimensions(...canvas)) return null;
    } else if (type === 'VP8 ' || type === 'VP8L') {
      dimensions = webp_frame_dimensions(payload, type);
      if (!dimensions) return null;
    } else if (type === 'ANMF') {
      if (nested || !canvas || length < 16) return null;
      const left = payload.readUIntLE(0, 3) * 2;
      const top = payload.readUIntLE(3, 3) * 2;
      const frame = [payload.readUIntLE(6, 3) + 1, payload.readUIntLE(9, 3) + 1];
      if (!valid_dimensions(...frame) || left + frame[0] > canvas[0]
        || top + frame[1] > canvas[1]) return null;
      dimensions = webp_chunks_dimensions(bytes, payload_start + 16, payload_start + length, true);
      if (!dimensions || dimensions[0] !== frame[0] || dimensions[1] !== frame[1]) return null;
    }
    if (dimensions) {
      if (!valid_dimensions(...dimensions) || (canvas
        && (dimensions[0] > canvas[0] || dimensions[1] > canvas[1]))) return null;
      image = [Math.max(image?.[0] || 0, dimensions[0]), Math.max(image?.[1] || 0, dimensions[1])];
    }
    offset = next;
  }
  return offset === end && image ? (canvas || image) : null;
}

function webp_dimensions(bytes) {
  if (bytes.length < 20 || bytes.toString('ascii', 0, 4) !== 'RIFF'
    || bytes.toString('ascii', 8, 12) !== 'WEBP' || bytes.readUInt32LE(4) + 8 !== bytes.length) return null;
  return webp_chunks_dimensions(bytes, 12, bytes.length);
}

function dib_dimensions(bytes, icon = false) {
  if (bytes.length < 12) return null;
  const header_size = bytes.readUInt32LE(0);
  let width;
  let height;
  if (header_size === 12) {
    width = bytes.readUInt16LE(4);
    height = bytes.readUInt16LE(6);
    if (bytes.readUInt16LE(8) !== 1) return null;
  } else if ([40, 52, 56, 108, 124].includes(header_size) && bytes.length >= header_size) {
    width = bytes.readInt32LE(4);
    height = Math.abs(bytes.readInt32LE(8));
    // Embedded JPEG/PNG compression could hide a second, larger image header.
    if (bytes.readUInt16LE(12) !== 1 || ![0, 1, 2, 3, 6].includes(bytes.readUInt32LE(16))) return null;
  } else return null;
  if (icon) {
    if (height % 2 !== 0) return null;
    height /= 2; // ICO DIB height includes both XOR pixels and the AND mask.
  }
  return [width, height];
}

function bmp_dimensions(bytes) {
  if (bytes.length < 26 || bytes.toString('ascii', 0, 2) !== 'BM') return null;
  const header_size = bytes.readUInt32LE(14);
  const pixels_offset = bytes.readUInt32LE(10);
  if (bytes.readUInt32LE(2) !== bytes.length || pixels_offset < 14 + header_size
    || pixels_offset >= bytes.length) return null;
  return dib_dimensions(bytes.subarray(14));
}

function ico_dimensions(bytes) {
  if (bytes.length < 6 || bytes.readUInt16LE(0) !== 0 || bytes.readUInt16LE(2) !== 1) return null;
  const count = bytes.readUInt16LE(4);
  const directory_end = 6 + count * 16;
  if (count === 0 || directory_end > bytes.length) return null;
  let width = 0;
  let height = 0;
  for (let offset = 6; offset < directory_end; offset += 16) {
    const entry_width = bytes[offset] || 256;
    const entry_height = bytes[offset + 1] || 256;
    const length = bytes.readUInt32LE(offset + 8);
    const start = bytes.readUInt32LE(offset + 12);
    if (bytes[offset + 3] !== 0 || length === 0 || start < directory_end || start + length > bytes.length) return null;
    const payload = bytes.subarray(start, start + length);
    const dimensions = payload.subarray(0, 8).equals(PNG_SIGNATURE)
      ? png_dimensions(payload) : dib_dimensions(payload, true);
    if (!dimensions || !valid_dimensions(...dimensions)
      || dimensions[0] !== entry_width || dimensions[1] !== entry_height) return null;
    width = Math.max(width, entry_width);
    height = Math.max(height, entry_height);
  }
  return [width, height];
}

const DIMENSION_PARSERS = {
  'image/png': png_dimensions, 'image/jpeg': jpeg_dimensions, 'image/gif': gif_dimensions,
  'image/webp': webp_dimensions, 'image/bmp': bmp_dimensions, 'image/x-icon': ico_dimensions,
};

function validated_data_url(bytes, mime_type) {
  if (bytes.length === 0 || bytes.length > MAX_BYTES) return null;
  const canonical_type = MIME_TYPES.get(mime_type);
  if (!canonical_type) return null;
  const dimensions = DIMENSION_PARSERS[canonical_type](bytes);
  return dimensions && valid_dimensions(...dimensions)
    ? `data:${canonical_type};base64,${bytes.toString('base64')}` : null;
}

function restricted_data_url(value) {
  if (Buffer.byteLength(value) > MAX_DATA_URL_BYTES) return null;
  const match = /^data:([^;,]+);base64,([a-z0-9+/]*={0,2})$/i.exec(value);
  if (!match || !MIME_TYPES.has(match[1].toLowerCase())) return null;
  const payload = match[2];
  if (!payload || payload.length % 4 !== 0 || payload.length / 4 * 3 - (payload.endsWith('==') ? 2 : payload.endsWith('=') ? 1 : 0) > MAX_BYTES) return null;
  const bytes = Buffer.from(payload, 'base64');
  if (bytes.toString('base64') !== payload) return null;
  return validated_data_url(bytes, match[1].toLowerCase());
}

function http_url(value, base) {
  if (typeof value !== 'string' || !value || Buffer.byteLength(value) > MAX_URL_BYTES
    || /[\u0000-\u0020\u007f]/.test(value)) return null;
  try {
    const url = new URL(value, base);
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password
      || Buffer.byteLength(url.href) > MAX_URL_BYTES) return null;
    url.hash = '';
    return url;
  } catch { return null; }
}

function quiet_cancel(body) {
  try { Promise.resolve(body?.cancel()).catch(() => {}); } catch { /* Already closed/locked. */ }
}

async function fetch_step(session, url, page, budget) {
  const controller = new AbortController();
  const abort_request = () => controller.abort();
  budget.signal.addEventListener('abort', abort_request, { once: true });
  let response;
  let reader;
  let finished = false;
  try {
    budget.check();
    const pending = Promise.resolve(session.fetch(url.href, {
      method: 'GET', redirect: 'manual', signal: controller.signal,
      credentials: 'omit', referrerPolicy: 'no-referrer', bypassCustomProtocolHandlers: true,
    }));
    // A session double/handler can resolve after cancellation; discard its body too.
    pending.then((late_response) => {
      if (controller.signal.aborted) quiet_cancel(late_response?.body);
    }, () => {});
    response = await budget.wait(pending);
    budget.check();
    if (!response || response.redirected) return null;
    // Electron 32 leaves Response.url empty. Check it when a session does provide it.
    if (response.url) {
      const actual = http_url(response.url);
      if (!actual || actual.origin !== page.origin || actual.href !== url.href) return null;
    }
    if (REDIRECT_STATUSES.has(response.status)) {
      const location = http_url(response.headers.get('location'), url.href);
      return location && location.origin === page.origin ? { redirect: location } : null;
    }
    if (response.status < 200 || response.status >= 300) return null;
    const mime_type = (response.headers.get('content-type') || '').split(';', 1)[0].trim().toLowerCase();
    if (!MIME_TYPES.has(mime_type)) return null;
    const content_length = response.headers.get('content-length');
    if (content_length !== null && (!/^\d+$/.test(content_length) || Number(content_length) > MAX_BYTES)) return null;
    if (!response.body || typeof response.body.getReader !== 'function') return null;
    reader = response.body.getReader();
    let size = 0;
    const chunks = [];
    while (true) {
      budget.check();
      const { done, value } = await budget.wait(reader.read());
      budget.check();
      if (done) { finished = true; break; }
      if (!(value instanceof Uint8Array) || value.byteLength > MAX_BYTES - size) return null;
      size += value.byteLength;
      chunks.push(Buffer.from(value));
    }
    return { data_url: validated_data_url(Buffer.concat(chunks, size), mime_type) };
  } finally {
    if (reader) {
      if (!finished) quiet_cancel(reader);
      try { reader.releaseLock(); } catch { /* A cancelled read can still be settling. */ }
    } else quiet_cancel(response?.body);
    controller.abort();
    budget.signal.removeEventListener('abort', abort_request);
  }
}

/**
 * Return a header-validated, canonical raster data URL, or null. No Electron import,
 * DNS lookup, Node fetch, native image decoder, or fallback network session is used.
 * pageUrl is the trusted current page; it is the sole origin authority, including
 * localhost/LAN development origins. Candidate/redirect URLs never expand it.
 * Electron 32 manual redirects reject instead of exposing 30x: fail closed on that
 * exception. If a session exposes manual responses, follow at most three hops.
 * The single five-second budget includes all candidates, hops and body reads.
 *
 * @param {{fetch: Function}} session Electron Session, used with its original receiver.
 * @param {string[]} candidateUrls Page-provided candidates; relative URLs are allowed.
 * @param {string} pageUrl Absolute HTTP(S) current page URL, without credentials.
 * @param {{signal?: AbortSignal}} options Optional caller cancellation.
 * @returns {Promise<string|null>}
 */
async function loadPreviewFavicon(session, candidateUrls, pageUrl, options = {}) {
  let timer;
  let signal;
  let on_abort;
  const controller = new AbortController();
  try {
    const page = http_url(pageUrl);
    if (!page || !Array.isArray(candidateUrls)) return null;
    signal = options.signal;
    on_abort = () => controller.abort();
    if (signal) {
      if (signal.aborted) return null;
      signal.addEventListener('abort', on_abort, { once: true });
    }
    const deadline = performance.now() + TIMEOUT_MS;
    timer = setTimeout(on_abort, TIMEOUT_MS);
    const aborted = new Promise((_, reject) => {
      controller.signal.addEventListener('abort', () => reject(new Error('Favicon load aborted')), { once: true });
    });
    aborted.catch(() => {});
    const budget = {
      signal: controller.signal,
      check() {
        if (controller.signal.aborted || performance.now() >= deadline) throw new Error('Favicon deadline exceeded');
      },
      wait(promise) { return Promise.race([promise, aborted]); },
    };
    const seen = new Set();
    // The only implicit request is the conventional favicon on the original origin.
    for (let index = 0; index <= candidateUrls.length; index += 1) {
      budget.check();
      const candidate = index < candidateUrls.length ? candidateUrls[index] : new URL('/favicon.ico', page).href;
      if (typeof candidate !== 'string') continue;
      if (/^data:/i.test(candidate)) {
        const result = restricted_data_url(candidate);
        budget.check();
        if (result) return result;
        continue;
      }
      let url = http_url(candidate, page.href);
      if (!url || url.origin !== page.origin || seen.has(url.href)) continue;
      if (!session || typeof session.fetch !== 'function') return null;
      for (let redirects = 0; redirects <= MAX_REDIRECTS; redirects += 1) {
        budget.check();
        if (seen.has(url.href)) break;
        seen.add(url.href);
        const result = await fetch_step(session, url, page, budget);
        budget.check();
        if (result?.data_url) return result.data_url;
        if (!result?.redirect || redirects === MAX_REDIRECTS) break;
        url = result.redirect;
      }
    }
  } catch { return null; }
  finally {
    clearTimeout(timer);
    controller.abort();
    try { signal?.removeEventListener('abort', on_abort); } catch { /* Invalid options are failures too. */ }
  }
  return null;
}

module.exports = { loadPreviewFavicon };
