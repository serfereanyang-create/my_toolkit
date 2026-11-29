/**
 * preview-protocol.cjs
 * Registers the yoycode-preview:// custom scheme that lets the React renderer
 * safely load image and DOCX binary data without exposing file:// paths.
 *
 * URL format: yoycode-preview://<token>/<url-encoded-relative-path>
 *
 * The token is generated per descriptor in preview-policy and stored in the
 * token registry managed by preview-service. Each token is single-workspace
 * and checked on every request.
 */
'use strict';
const path = require('node:path');
const fs   = require('node:fs');
const { assertInsideRoot } = require('./preview-policy.cjs');
const { getMediaPreviewFormat } = require('./media-preview.cjs');

// Scheme must be registered in the main process BEFORE app 'ready'.
const SCHEME = 'yoycode-preview';

/** Call once from main.cjs before app.whenReady() */
function registerSchemePrivileges(protocol) {
  protocol.registerSchemesAsPrivileged([{
    scheme: SCHEME,
    privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: false, stream: true },
  }]);
}

/**
 * Register the actual request handler after app is ready.
 * tokenRegistry: Map<token, { absolutePath, workspaceRoot, kind }>
 */
function handlePreviewProtocol(session, tokenRegistry) {
  session.protocol.handle(SCHEME, async (request) => {
    const method = (request.method || 'GET').toUpperCase();
    const fail = (status, message, headers) => errorResponse(status, message, method, headers);
    let file;
    try {
      if (method !== 'GET' && method !== 'HEAD') {
        return fail(405, 'Method not allowed', { Allow: 'GET, HEAD' });
      }

      let url;
      let relativePath;
      try {
        url = new URL(request.url);
        relativePath = decodeURIComponent(url.pathname.replace(/^\//, ''));
      } catch {
        return fail(400, 'Bad Request');
      }
      if (!url.hostname || !relativePath || relativePath.includes('\0')) return fail(400, 'Bad Request');

      const entry = tokenRegistry.get(url.hostname);
      if (!entry) return fail(403, 'Invalid token');

      const root = entry.userSelected === true ? entry.fileRoot : entry.workspaceRoot;
      if (typeof root !== 'string' || !root) return fail(403, 'Invalid file root');
      const realRoot = await fs.promises.realpath(root);
      const target = path.resolve(realRoot, relativePath);
      const exactFile = entry.userSelected === true || entry.kind !== 'html';
      const matchesEntry = (candidate) => typeof entry.absolutePath === 'string'
        && path.relative(path.resolve(entry.absolutePath), candidate) === '';

      try {
        assertInsideRoot(target, realRoot);
      } catch {
        return fail(403, 'Path is not allowed');
      }

      const realTarget = await fs.promises.realpath(target);
      try {
        assertInsideRoot(realTarget, realRoot);
        if (exactFile && !matchesEntry(realTarget)) return fail(403, 'File does not match token');
      } catch {
        return fail(403, 'Path is not allowed');
      }

      file = await fs.promises.open(realTarget, 'r');
      const stat = await file.stat();
      if (!stat.isFile()) return fail(403, 'Directories not served');
      if (!getMediaPreviewFormat(realTarget) && stat.size > 50 * 1024 * 1024) {
        return fail(413, 'File too large');
      }

      const headers = {
        'Content-Type': mimeForKind(entry.kind, realTarget),
        'Content-Length': String(stat.size),
        'Accept-Ranges': 'bytes',
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
      };
      if (method === 'HEAD') return new Response(null, { status: 200, headers });

      const rangeHeader = request.headers.get('range');
      const range = rangeHeader === null ? null : parseRange(rangeHeader, stat.size);
      if (rangeHeader !== null && !range) {
        return new Response(null, {
          status: 416,
          headers: { ...headers, 'Content-Length': '0', 'Content-Range': `bytes */${stat.size}` },
        });
      }

      const start = range?.start ?? 0;
      const end = range?.end ?? stat.size - 1;
      if (range) {
        headers['Content-Range'] = `bytes ${start}-${end}/${stat.size}`;
        headers['Content-Length'] = String(end - start + 1);
      }
      if (!stat.size) return new Response(null, { status: 200, headers });

      const body = streamFile(file, start, end);
      file = null;
      return new Response(body, { status: range ? 206 : 200, headers });
    } catch (err) {
      if (err.code === 'ENOENT' || err.code === 'ENOTDIR') return fail(404, 'Not found');
      if (err.code === 'EACCES' || err.code === 'EPERM') return fail(403, 'Access denied');
      console.error('[preview-protocol] error:', err.message);
      return fail(500, 'Internal error');
    } finally {
      if (file) await file.close();
    }
  });
}

function parseRange(value, size) {
  const match = /^bytes=(\d*)-(\d*)$/i.exec(value.trim());
  if (!match || (!match[1] && !match[2]) || !size) return null;
  const total = BigInt(size);
  if (!match[1]) {
    const suffix = BigInt(match[2]);
    if (!suffix) return null;
    return { start: Number(suffix >= total ? 0n : total - suffix), end: size - 1 };
  }
  const start = BigInt(match[1]);
  const end = match[2] ? BigInt(match[2]) : total - 1n;
  if (start >= total || end < start) return null;
  return { start: Number(start), end: Number(end >= total ? total - 1n : end) };
}

function streamFile(file, start, end) {
  let position = start;
  let closed = false;
  let cancelled = false;
  const close = async () => {
    if (closed) return;
    closed = true;
    await file.close();
  };
  return new ReadableStream({
    async pull(controller) {
      if (closed) return;
      try {
        const buffer = Buffer.allocUnsafe(Math.min(64 * 1024, end - position + 1));
        const { bytesRead } = await file.read(buffer, 0, buffer.length, position);
        if (closed) return;
        if (!bytesRead) {
          await close();
          if (!cancelled) controller.error(new Error('Preview file ended before the requested range'));
          return;
        }
        position += bytesRead;
        controller.enqueue(new Uint8Array(buffer.buffer, buffer.byteOffset, bytesRead));
        if (position > end) {
          await close();
          if (!cancelled) controller.close();
        }
      } catch (error) {
        if (closed) return;
        await close();
        controller.error(error);
      }
    },
    async cancel() {
      cancelled = true;
      await close();
    },
  }, { highWaterMark: 0 });
}

function errorResponse(status, text, method = 'GET', headers = {}) {
  return new Response(method === 'HEAD' ? null : text, {
    status,
    headers: {
      'Content-Type': 'text/plain; charset=utf-8',
      'Content-Length': String(Buffer.byteLength(text)),
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      ...headers,
    },
  });
}

function mimeForKind(kind, filePath) {
  const media = getMediaPreviewFormat(filePath);
  if (media) return media.mediaType;
  const ext = path.extname(filePath).toLowerCase();
  const map = {
    '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg',
    '.gif': 'image/gif', '.webp': 'image/webp', '.avif': 'image/avif',
    '.bmp': 'image/bmp', '.ico': 'image/x-icon', '.svg': 'image/svg+xml',
    '.html': 'text/html; charset=utf-8', '.htm': 'text/html; charset=utf-8',
    '.css': 'text/css; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.json': 'application/json',
    '.woff': 'font/woff', '.woff2': 'font/woff2',
    '.pdf': 'application/pdf',
    '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  };
  return map[ext] || 'application/octet-stream';
}

module.exports = { SCHEME, registerSchemePrivileges, handlePreviewProtocol };
