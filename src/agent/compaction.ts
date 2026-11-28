import type { AgentMessage } from '../providers/types.js';

export type MicrocompactCleared = {
  index: number;
  tool: string;
  originalContent: string;
};

export type MicrocompactResult = {
  messages: AgentMessage[];
  cleared: MicrocompactCleared[];
  freedBytes: number;
};

/**
 * Clear old, rebuildable tool output without changing the message shape. The
 * tool name and providerCallId remain, so a provider can still correlate the
 * result and the agent can re-run the tool if the detail is needed again.
 */
export function microcompactMessages(
  messages: AgentMessage[],
  options: { keepRecentToolResults?: number; minBytes?: number } = {},
): MicrocompactResult {
  const keepRecent = Math.max(0, options.keepRecentToolResults ?? 8);
  const minBytes = Math.max(0, options.minBytes ?? 4_000);
  const candidates = messages
    .map((message, index) => ({ message, index }))
    .filter(({ message }) => message.role === 'tool' && Buffer.byteLength(message.content, 'utf8') >= minBytes);
  const recent = keepRecent > 0 ? candidates.slice(-keepRecent) : [];
  const keep = new Set(recent.map(({ index }) => index));
  const cleared: MicrocompactCleared[] = [];
  let freedBytes = 0;
  const next = messages.map((message, index) => {
    if (message.role !== 'tool' || keep.has(index)) return message;
    const bytes = Buffer.byteLength(message.content, 'utf8');
    if (bytes < minBytes) return message;
    const stub = `[tool result cleared before compaction: ${message.name ?? 'unknown'}, ${bytes} bytes; re-run the tool if the detail is needed]`;
    cleared.push({ index, tool: message.name ?? 'unknown', originalContent: message.content });
    freedBytes += Math.max(0, bytes - Buffer.byteLength(stub, 'utf8'));
    return { ...message, content: stub, parts: undefined };
  });
  return { messages: next, cleared, freedBytes };
}

export function restoreMicrocompact(messages: AgentMessage[], cleared: readonly MicrocompactCleared[]): AgentMessage[] {
  const byIndex = new Map(cleared.map((entry) => [entry.index, entry.originalContent]));
  return messages.map((message, index) => {
    const original = byIndex.get(index);
    return original === undefined ? message : { ...message, content: original };
  });
}

export type SummaryValidation = { ok: true; text: string } | { ok: false; reason: 'empty' | 'leaked_analysis' | 'too_large' };

export function extractCompactionSummary(raw: string): string {
  const tagged = /<summary>([\s\S]*?)<\/summary>/i.exec(raw);
  return (tagged?.[1] ?? raw).replace(/<analysis>[\s\S]*?<\/analysis>/gi, '').trim();
}

export function validateCompactionSummary(raw: string, maxBytes = 32_768): SummaryValidation {
  if (/<analysis>/i.test(raw)) return { ok: false, reason: 'leaked_analysis' };
  const text = extractCompactionSummary(raw);
  if (!text) return { ok: false, reason: 'empty' };
  if (Buffer.byteLength(text, 'utf8') > maxBytes) return { ok: false, reason: 'too_large' };
  return { ok: true, text };
}
