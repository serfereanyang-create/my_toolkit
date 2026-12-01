/** UTF-8 aware byte helpers used at process/output boundaries. */

/** Return the largest valid UTF-8 prefix that fits in maxBytes. */
export function utf8Prefix(text: string, maxBytes: number): string {
  return utf8PrefixBuffer(Buffer.from(text, 'utf8'), maxBytes).toString('utf8');
}

/** Return the largest valid UTF-8 prefix of a Buffer that fits in maxBytes. */
export function utf8PrefixBuffer(buffer: Buffer, maxBytes: number): Buffer {
  let end = Math.min(Math.max(0, Math.floor(maxBytes)), buffer.length);
  // A UTF-8 continuation byte can never begin a character. Move the boundary
  // left until it lands between code points, so truncation never emits U+FFFD.
  while (end > 0 && end < buffer.length && (buffer[end]! & 0xc0) === 0x80) end -= 1;
  return buffer.subarray(0, end);
}

/** Truncate a string by UTF-8 bytes while preserving complete code points. */
export function truncateUtf8(text: string, maxBytes: number): string {
  if (Buffer.byteLength(text, 'utf8') <= maxBytes) return text;
  return utf8Prefix(text, maxBytes);
}
