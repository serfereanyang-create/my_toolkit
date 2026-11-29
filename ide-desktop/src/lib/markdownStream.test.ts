import { describe, expect, it } from 'vitest';
import { MarkdownStreamBuffer } from './markdownStream';

describe('complete source streaming', () => {
  it('does not leak a long held table header through partial-line catch-up', () => {
    const stream = new MarkdownStreamBuffer();
    const header = '| ' + '长表头'.repeat(100) + ' | 值 |\n';
    stream.update(header + '| ---', 1);
    stream.update(header + '| --- |', 33);
    expect(stream.drain(33, true)).toBe('');
    stream.update(header + '| --- | --- |\n| a | b |\n', 65);
    expect(stream.drain(65, true)).toBe(header + '| --- | --- |\n| a | b |\n');
  });

  it('continues showing a long code line without waiting for its newline', () => {
    const stream = new MarkdownStreamBuffer();
    const prefix = '~~~html\n';
    stream.update(prefix + 'x'.repeat(300), 1);
    stream.update(prefix + 'x'.repeat(400), 33);
    expect(stream.drain(33, true)).toBe(prefix + 'x'.repeat(400));
  });
  it('keeps code pipes visible after a shorter or suffixed closing candidate', () => {
    const source = '````md\n```\nleft | right\n````still code\nnext | value\n````\n';
    const stream = new MarkdownStreamBuffer(); stream.update(source, 0);
    expect(stream.drain(0, true)).toBe(source);
  });
  it('withholds partial lines and flushes the exact trailing source', () => {
    const stream = new MarkdownStreamBuffer();
    stream.update('# 标题\n半行 **内', 0);
    expect(stream.drain(0)).toBe('# 标题\n');
    stream.update('# 标题\n半行 **内容**\n末尾', 32);
    expect(stream.drain(32)).toBe('# 标题\n半行 **内容**\n');
    expect(stream.finalize()).toBe('# 标题\n半行 **内容**\n末尾');
  });
  it('does not paint a table header as a paragraph before its delimiter arrives', () => {
    const stream = new MarkdownStreamBuffer();
    stream.update('| 名称 | 值 |\n| ---', 0);
    expect(stream.drain(0)).toBe('');
    stream.update('| 名称 | 值 |\n| --- | --- |\n| a | 1 |\n', 32);
    expect(stream.drain(32)).toBe('| 名称 | 值 |\n| --- | --- |\n');
    expect(stream.drain(64)).toContain('| a | 1 |\n');
  });
  it('preserves pipes in code and original CRLF source', () => {
    const source = '```sh\r\na | b\r\n```\r\n';
    const stream = new MarkdownStreamBuffer(); stream.update(source, 0);
    expect(stream.drain(0, true)).toBe(source);
  });
  it('resets queued lines when a response is replaced', () => {
    const stream = new MarkdownStreamBuffer(); stream.update('old\nnext\n', 0); stream.drain(0);
    stream.update('replacement\n', 32);
    expect(stream.drain(32)).toBe('replacement\n');
  });
  it('catches up on bursts and uses hysteresis before returning to smooth', () => {
    const stream = new MarkdownStreamBuffer(); stream.update('x\n'.repeat(8), 0);
    expect(stream.drain(0)).toBe('x\n'.repeat(8)); expect(stream.mode).toBe('catch_up');
    stream.drain(249); expect(stream.mode).toBe('catch_up');
    stream.drain(250); expect(stream.mode).toBe('smooth');
    stream.update('x\n'.repeat(16), 251); stream.drain(251);
    expect(stream.mode).toBe('smooth'); expect(stream.pendingLines).toBe(7);
    stream.drain(600); expect(stream.mode).toBe('catch_up'); expect(stream.pendingLines).toBe(0);
  });
  it('flushes an incomplete table candidate unchanged on completion', () => {
    const stream = new MarkdownStreamBuffer(); stream.update('a | b\nlast', 0);
    expect(stream.finalize()).toBe('a | b\nlast');
  });
});
