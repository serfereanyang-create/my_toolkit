import { memoryFreshness } from './freshness.js';
import { scanMemorySecrets } from './secrets.js';
import type { ProjectMemoryEntry } from './types.js';

export type MemoryAuditFinding = {
  kind: 'duplicate_id' | 'duplicate_summary' | 'stale' | 'missing_keywords' | 'possible_secret';
  id: string;
  detail: string;
};

export function auditMemoryEntries(
  entries: ProjectMemoryEntry[],
  options: { staleDays?: number; now?: number } = {},
): MemoryAuditFinding[] {
  const staleDays = options.staleDays ?? 90;
  const now = options.now ?? Date.now();
  const findings: MemoryAuditFinding[] = [];
  const ids = new Map<string, string>();
  const summaries = new Map<string, string>();
  for (const entry of entries) {
    const previousId = ids.get(entry.id);
    if (previousId) findings.push({ kind: 'duplicate_id', id: entry.id, detail: `duplicate id also appears in ${previousId}` });
    ids.set(entry.id, entry.id);
    const normalized = entry.summary.toLowerCase().replace(/\s+/g, ' ').trim();
    const previousSummary = summaries.get(normalized);
    if (entry.active && previousSummary) findings.push({ kind: 'duplicate_summary', id: entry.id, detail: `same active summary as ${previousSummary}` });
    if (entry.active) summaries.set(normalized, entry.id);
    if (entry.active && entry.keywords.length === 0) findings.push({ kind: 'missing_keywords', id: entry.id, detail: 'active memory has no retrieval keywords' });
    const freshness = memoryFreshness(entry.updatedAt, now);
    if (entry.active && freshness.ageDays > staleDays) findings.push({ kind: 'stale', id: entry.id, detail: `${freshness.ageDays} days since update` });
    if (scanMemorySecrets(entry.summary).length > 0) findings.push({ kind: 'possible_secret', id: entry.id, detail: 'summary contains a secret-like pattern' });
  }
  return findings;
}
