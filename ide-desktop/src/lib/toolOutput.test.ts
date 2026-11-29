import { describe, expect, it } from 'vitest';
import { previewToolOutput, TOOL_OUTPUT_LINE_CHARS } from './toolOutput';

const logLines = (count: number) => Array.from({ length: count }, (_, index) => `line ${index + 1}`);

describe('tool output preview', () => {
  it('has no rows for empty output', () => {
    expect(previewToolOutput('')).toEqual({ text: '', lineCount: 0, omittedLines: 0, truncatedLines: 0, isTruncated: false });
  });

  it.each([1, 5, 10])('keeps all %i lines at and below the threshold', (count) => {
    const text = logLines(count).join('\n');
    expect(previewToolOutput(text)).toMatchObject({ text, lineCount: count, omittedLines: 0, isTruncated: false });
  });

  it.each([11, 12, 100])('keeps the first and last five of %i lines with an exact omitted count', (count) => {
    const lines = logLines(count);
    expect(previewToolOutput(lines.join('\n'))).toMatchObject({
      text: [...lines.slice(0, 5), `…（省略 ${count - 10} 行）`, ...lines.slice(-5)].join('\n'),
      lineCount: count, omittedLines: count - 10, isTruncated: true,
    });
  });

  it('does not count a final CRLF as an omitted line or lose the last log entry', () => {
    const preview = previewToolOutput(`${logLines(11).join('\r\n')}\r\n`);
    expect(preview.omittedLines).toBe(1);
    expect(preview.text.endsWith('line 11')).toBe(true);
  });

  it('counts real blank lines, including a blank line before the terminal newline', () => {
    expect(previewToolOutput('first\n\nlast\n\n')).toMatchObject({ text: 'first\n\nlast\n', lineCount: 4 });
    expect(previewToolOutput('\n')).toMatchObject({ text: '', lineCount: 1 });
    expect(previewToolOutput('\n'.repeat(12))).toMatchObject({ lineCount: 12, omittedLines: 2 });
  });

  it('recognizes LF, CRLF and bare CR without doubling CRLF rows', () => {
    expect(previewToolOutput('one\r\ntwo\rthree\nfour')).toMatchObject({ text: 'one\ntwo\nthree\nfour', lineCount: 4 });
  });

  it('bounds a huge single line while keeping its start and end on that same line', () => {
    const text = `START${'x'.repeat(100_000)}END`;
    const preview = previewToolOutput(text);
    expect(preview).toMatchObject({ lineCount: 1, omittedLines: 0, truncatedLines: 1, isTruncated: true });
    expect(preview.text.startsWith('START')).toBe(true);
    expect(preview.text.endsWith('END')).toBe(true);
    expect(preview.text).toContain(`省略 ${text.length - TOOL_OUTPUT_LINE_CHARS} 字符`);
    expect(preview.text.length).toBeLessThan(600);
    expect(preview.text).not.toContain('\n');
  });

  it('clips by complete Unicode code points and leaves an exact-limit line intact', () => {
    expect(previewToolOutput('😀'.repeat(TOOL_OUTPUT_LINE_CHARS)).isTruncated).toBe(false);
    const preview = previewToolOutput('😀'.repeat(TOOL_OUTPUT_LINE_CHARS + 1));
    expect(preview.text).toContain('省略 1 字符');
    expect(preview.text.split('…')[0]).toBe('😀'.repeat(TOOL_OUTPUT_LINE_CHARS / 2));
    expect(preview.text.endsWith('😀'.repeat(TOOL_OUTPUT_LINE_CHARS / 2))).toBe(true);
  });
});
