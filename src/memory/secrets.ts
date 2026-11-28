export type MemorySecretHit = { label: string; index: number };

const PATTERNS: Array<{ label: string; pattern: RegExp }> = [
  { label: 'openai-key', pattern: /\bsk-[A-Za-z0-9]{20,}\b/g },
  { label: 'anthropic-key', pattern: /\bsk-ant-[A-Za-z0-9_-]{20,}/g },
  { label: 'aws-access-key', pattern: /\bAKIA[0-9A-Z]{16}\b/g },
  { label: 'github-token', pattern: /\bgh[pousr]_[A-Za-z0-9]{20,}\b/g },
  { label: 'google-api-key', pattern: /\bAIza[0-9A-Za-z_-]{35}\b/g },
  { label: 'private-key-block', pattern: /-----BEGIN [A-Z ]*PRIVATE KEY-----/g },
  { label: 'jwt', pattern: /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g },
  { label: 'secret-assignment', pattern: /\b(?:password|passwd|secret|token|api[_-]?key|access[_-]?key)\s*[:=]\s*["']?[^\s"']{8,}/gi },
];

export function scanMemorySecrets(text: string): MemorySecretHit[] {
  const hits: MemorySecretHit[] = [];
  for (const item of PATTERNS) {
    item.pattern.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = item.pattern.exec(text)) !== null) {
      hits.push({ label: item.label, index: match.index });
      if (hits.length >= 64) return hits;
    }
  }
  return hits;
}
