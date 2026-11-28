import { createHash } from 'node:crypto';

export type PrefixSnapshot = {
  turn: number;
  hash: string;
  tokens: number;
  expectedStable: boolean;
};

export class PromptPrefixAuditor {
  private readonly history: PrefixSnapshot[] = [];
  private turn = 0;

  record(prefixText: string, tokens: number, expectedStable = true): string | null {
    const snapshot: PrefixSnapshot = {
      turn: this.turn++,
      hash: createHash('sha256').update(prefixText).digest('hex').slice(0, 12),
      tokens,
      expectedStable,
    };
    const previous = this.history.at(-1);
    this.history.push(snapshot);
    if (!expectedStable || !previous || !previous.expectedStable || previous.hash === snapshot.hash) return null;
    return `Prompt prefix drifted at step ${snapshot.turn}: ${previous.hash} -> ${snapshot.hash}. Check for a volatile value, unstable tool order, or an unintended scope change before the cacheable prompt prefix.`;
  }

  summary(): string {
    if (this.history.length < 2) return 'prompt prefix: insufficient history';
    const distinct = new Set(this.history.map((snapshot) => snapshot.hash)).size;
    return `prompt prefix: ${this.history.length} samples, ${distinct} distinct prefixes${distinct === 1 ? ' (stable)' : ' (drifting)'}`;
  }

  snapshots(): PrefixSnapshot[] {
    return [...this.history];
  }
}
