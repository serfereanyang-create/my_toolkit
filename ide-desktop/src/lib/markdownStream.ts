import { closesFence, openingFence } from './markdownSyntax';

type QueuedLine = { end: number; at: number };

/** Commit source boundaries; browser layout, rather than cached wrapped text,
 * handles resizing. No characters or whitespace are inserted into the source. */
export class MarkdownStreamBuffer {
  private source = '';
  private scanned = 0;
  private emitted = 0;
  private queue: QueuedLine[] = [];
  private heldHeader: QueuedLine | null = null;
  private inTable = false;
  private fence: string | null = null;
  private gear: 'smooth' | 'catch_up' = 'smooth';
  private enteredAt = 0;
  private exitedAt: number | null = null;
  private partialQueuedEnd = 0;
  private lastPartialAt = 0;

  get visible() { return this.source.slice(0, this.emitted); }
  get pendingLines() { return this.queue.length; }
  get mode() { return this.gear; }

  update(source: string, now: number) {
    if (!source.startsWith(this.source)) this.reset();
    this.source = source;
    let end: number;
    while ((end = source.indexOf('\n', this.scanned)) !== -1) {
      const line = source.slice(this.scanned, end).replace(/\r$/, '');
      const boundary = { end: end + 1, at: now };
      this.scanned = end + 1;
      if (this.heldHeader) {
        const delimiter = /^\s*\|?\s*:?-{3,}:?\s*(?:\|\s*:?-{3,}:?\s*)*\|?\s*$/.test(line);
        if (delimiter) {
          this.queue.push({ ...boundary, at: this.heldHeader.at });
          this.heldHeader = null;
          this.inTable = true;
          continue;
        }
        this.queue.push(this.heldHeader);
        this.heldHeader = null;
      }
      const wasInFence = this.fence !== null;
      const fence = openingFence(line);
      if (this.fence) {
        if (closesFence(line, this.fence)) this.fence = null;
      } else if (fence) this.fence = fence.marker;
      if (!this.fence && !fence && !wasInFence) {
        if (!line.trim() || !line.includes('|')) this.inTable = false;
        if (line.includes('|') && !this.inTable) { this.heldHeader = boundary; continue; }
      }
      this.queue.push(boundary);
    }
    // A provider can stream a long line for a while (HTML attributes, CSS
    // selectors, minified fragments). Waiting for a newline forever makes the
    // live bubble look frozen. Release a partial tail at a low cadence so the
    // UI stays responsive without rebuilding Markdown for every delta.
    if (!this.heldHeader && source.length > this.emitted && source.length !== this.partialQueuedEnd) {
      if (this.lastPartialAt === 0) this.lastPartialAt = now;
      else if (source.length - this.emitted >= 256 || now - this.lastPartialAt >= 120) {
        this.queue.push({ end: source.length, at: now });
        this.partialQueuedEnd = source.length;
        this.lastPartialAt = now;
      }
    }
  }

  drain(now: number, all = false) {
    const age = this.queue.length ? Math.max(0, now - this.queue[0].at) : 0;
    const severe = this.queue.length >= 64 || age >= 300;
    if (this.gear === 'smooth' && (this.queue.length >= 8 || age >= 120)
      && (severe || this.exitedAt === null || now - this.exitedAt >= 250)) {
      this.gear = 'catch_up'; this.enteredAt = now;
    } else if (this.gear === 'catch_up' && this.queue.length <= 2 && age <= 40 && now - this.enteredAt >= 250) {
      this.gear = 'smooth'; this.exitedAt = now;
    }
    const count = all || this.gear === 'catch_up' ? this.queue.length : Math.min(1, this.queue.length);
    if (count) { this.emitted = this.queue[count - 1].end; this.queue.splice(0, count); }
    return this.visible;
  }

  finalize(source = this.source) {
    this.source = source;
    this.emitted = source.length;
    this.scanned = source.length;
    this.queue = [];
    this.heldHeader = null;
    this.partialQueuedEnd = 0;
    this.lastPartialAt = 0;
    return source;
  }

  private reset() {
    this.source = ''; this.scanned = 0; this.emitted = 0; this.queue = [];
    this.heldHeader = null; this.inTable = false; this.fence = null;
    this.gear = 'smooth'; this.enteredAt = 0; this.exitedAt = null;
    this.partialQueuedEnd = 0; this.lastPartialAt = 0;
  }
}
