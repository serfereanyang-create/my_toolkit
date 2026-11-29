export const TOOL_OUTPUT_PREVIEW_LINES = 5;
export const TOOL_OUTPUT_LINE_CHARS = 500;

/** Presentation only: callers keep the original text for expansion and copying. */
export function previewToolOutput(output: string) {
  const lines = output === '' ? [] : output.split(/\r\n|\n|\r/);
  // A terminal newline closes the last line; it does not add a phantom row.
  if (lines.length > 1 && lines.at(-1) === '') lines.pop();
  const omittedLines = Math.max(0, lines.length - 2 * TOOL_OUTPUT_PREVIEW_LINES);
  const visible = omittedLines > 0
    ? [...lines.slice(0, TOOL_OUTPUT_PREVIEW_LINES), `…（省略 ${omittedLines} 行）`, ...lines.slice(-TOOL_OUTPUT_PREVIEW_LINES)]
    : lines;
  let truncatedLines = 0;
  const text = visible.map((line) => {
    if (line.length <= TOOL_OUTPUT_LINE_CHARS) return line;
    const chars = Array.from(line);
    if (chars.length <= TOOL_OUTPUT_LINE_CHARS) return line;
    truncatedLines += 1;
    const half = TOOL_OUTPUT_LINE_CHARS / 2;
    return `${chars.slice(0, half).join('')}…（省略 ${chars.length - TOOL_OUTPUT_LINE_CHARS} 字符）…${chars.slice(-half).join('')}`;
  }).join('\n');
  return { text, lineCount: lines.length, omittedLines, truncatedLines, isTruncated: omittedLines > 0 || truncatedLines > 0 };
}
