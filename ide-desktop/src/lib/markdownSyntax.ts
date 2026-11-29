/** Shared fence rules for rendering, streaming and outline extraction. */
export type MarkdownFence = { marker: string; lang: string; indent: number };

export function openingFence(line: string): MarkdownFence | null {
  const match = /^( {0,3})(`{3,}|~{3,})(.*)$/.exec(line);
  if (!match || (match[2][0] === '`' && match[3].includes('`'))) return null;
  return { marker: match[2], lang: match[3].trim().split(/\s+/)[0], indent: match[1].length };
}

export function closesFence(line: string, marker: string): boolean {
  const match = /^ {0,3}(`+|~+)[\t ]*$/.exec(line);
  return !!match && match[1][0] === marker[0] && match[1].length >= marker.length;
}
