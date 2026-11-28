import { createHash, randomUUID } from 'node:crypto';
import { readFile, stat } from 'node:fs/promises';
import { resolve } from 'node:path';
import { renameWithRetry, serializeWrites as serialize, writeFileAtomic } from '../utils/atomic.js';
import { withFileLock, type LockOptions } from '../utils/lockfile.js';
import type { NewMemoryInput, ProjectMemoryEntry, ProjectMemoryFile } from './types.js';
import { memoryTokens } from './tokens.js';

const MAX_SUMMARY = 240;

/**
 * 只在测试里替换：「读不了」和「挪不开」在 Windows 上依赖文件被另一个进程
 * 占着，没法按需制造。生产路径永远走真实实现。
 */
export type ProjectMemoryStoreDeps = {
  readFile?: (path: string, encoding: BufferEncoding) => Promise<string>;
  rename?: (from: string, to: string) => Promise<void>;
  /** 锁的等待/抢占参数，测试里会调小。 */
  lock?: LockOptions;
};

export class ProjectMemoryStore {
  private readonly filePath: string;
  private readonly lockPath: string;
  private readonly lockOptions: LockOptions;
  private readonly readFileImpl: (path: string, encoding: BufferEncoding) => Promise<string>;
  private readonly renameFile: (from: string, to: string) => Promise<void>;
  /** The unreadable file is moved aside at most once per store. */
  private quarantined = false;
  /**
   * 读不了又挪不开时置上：这份文件的内容我们既没读到、也没备份，写下去就是
   * 拿空库覆盖它。宁可这次记忆操作报错，也不能悄悄抹掉能手工救回来的数据。
   */
  private blockedReason: string | null = null;

  constructor(workspaceRoot: string, deps: ProjectMemoryStoreDeps = {}) {
    this.filePath = resolve(workspaceRoot, '.aicode', 'memory', 'entries.json');
    // 锁文件放在同一目录：`open(…, 'wx')` 的原子性只对被锁的那个文件系统成立，
    // 换个盘就只是「大多数时候能用」。
    this.lockPath = `${this.filePath}.lock`;
    this.lockOptions = deps.lock ?? {};
    this.readFileImpl = deps.readFile ?? ((path, encoding) => readFile(path, encoding));
    this.renameFile = deps.rename ?? renameWithRetry;
  }

  async load(): Promise<ProjectMemoryFile> {
    let raw: string;
    try {
      raw = await this.readFileImpl(this.filePath, 'utf8');
    } catch (error) {
      // 只有 ENOENT 才是「还没有记忆库」。EACCES/EPERM/EBUSY/EISDIR 是读不了，
      // 把它当成空库，下一笔写入就会拿着空信封覆盖掉原文件。
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return emptyFile(new Date().toISOString());
      await this.protectUnreadable(error);
      return emptyFile(new Date().toISOString());
    }
    try {
      const parsed = JSON.parse(raw) as ProjectMemoryFile;
      if (parsed && parsed.version === 1 && Array.isArray(parsed.entries)) {
        // Same rule as the reflection store: an entry a reader cannot use must
        // not reach it. `list()` sorts by `updatedAt.localeCompare` and
        // `rankMemories` does `entry.keywords.reduce` and `memoryTokens(entry.summary)`;
        // one number, null or missing keyword array from a hand-edited file
        // throws inside every reader, and every caller treats that as "memory is
        // empty" — the store goes silent with no error anywhere.
        const entries = parsed.entries
          .map(normalizeStoredEntry)
          .filter((entry): entry is ProjectMemoryEntry => entry !== undefined);
        // The whole file was unusable (truncated objects, a foreign format):
        // keep a copy before the next write replaces it.
        if (parsed.entries.length > 0 && entries.length === 0) {
          await this.protectUnreadable();
          return emptyFile(new Date().toISOString());
        }
        return { ...parsed, entries };
      }
    } catch {
      // fall through: the file is corrupt
    }
    // Returning an empty store is the right answer for a read, but the next
    // write would then replace the file and take the history with it. Move the
    // unreadable copy aside first so it can still be recovered by hand.
    await this.protectUnreadable();
    return emptyFile(new Date().toISOString());
  }

  /** 挪开读不了/解析不了的文件；挪不动就把本实例设成不可写。 */
  private async protectUnreadable(cause?: unknown) {
    if (await this.quarantine()) {
      // 上一次挪不动、这一次挪开了：解锁，别让一次临时占用永久禁写。
      this.blockedReason = null;
      return;
    }
    const code = (cause as NodeJS.ErrnoException | undefined)?.code ?? 'unreadable';
    this.blockedReason = `记忆库文件既读不出也挪不开（${code}）：为免覆盖原文件，本次未写入 ${this.filePath}`;
  }

  /** 成功挪开才置位；置位在尝试之前会把「暂时被占用」变成「永久放弃」。 */
  private async quarantine(): Promise<boolean> {
    if (this.quarantined) return true;
    try {
      // 空文件或已经不在了：没有内容可救，也算处理完毕。
      if ((await stat(this.filePath)).size === 0) {
        this.quarantined = true;
        return true;
      }
    } catch {
      this.quarantined = true;
      return true;
    }
    const target = `${this.filePath}.corrupt-${new Date().toISOString().replace(/[-:.TZ]/g, '')}.json`;
    try {
      await this.renameFile(this.filePath, target);
      this.quarantined = true;
      return true;
    } catch {
      // 不置位：下一次 load 还会再试；挪不开时由 protectUnreadable 封掉写入。
      return false;
    }
  }

  async save(file: ProjectMemoryFile) {
    await serialize(this.filePath, () => this.withLock(() => this.write(file)));
  }

  /**
   * 进程内排队 + 跨进程文件锁，两把都要。
   *
   * 队列挡的是同一进程里的并发工具调用（快、不落盘）；文件锁挡的是「另一个
   * 会话/定时任务也开着同一个工作区」——那种丢更新光加队列看不见，对方的写
   * 发生在我们的 `load()` 和 `write()` 之间，最后落盘的那份就是它以为的最新
   * 版本，中间我们加的条目直接没了。
   */
  private withLock<Result>(task: () => Promise<Result>): Promise<Result> {
    return withFileLock(this.lockPath, task, this.lockOptions);
  }

  async list(options?: { includeInactive?: boolean }) {
    const file = await this.load();
    const entries = options?.includeInactive ? file.entries : file.entries.filter((entry) => entry.active);
    return entries.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  }

  async add(input: NewMemoryInput): Promise<ProjectMemoryEntry> {
    const nowIso = input.nowIso ?? new Date().toISOString();
    const summary = truncateSummary(input.summary);
    if (!summary) throw new Error('Memory summary is required');
    const entry: ProjectMemoryEntry = {
      id: `mem_${nowIso.replace(/[-:.TZ]/g, '').slice(0, 14)}_${randomUUID().slice(0, 8)}`,
      kind: input.kind,
      summary,
      keywords: uniqueKeywords(input.keywords ?? deriveKeywords(summary)),
      source: input.source,
      createdAt: nowIso,
      updatedAt: nowIso,
      active: true,
    };
    await this.mutate((current) => {
      current.entries = [entry, ...current.entries];
      return true;
    }, nowIso);
    return entry;
  }

  /**
   * Optimistic memory write used by the agent-facing memory tool. The existing
   * store lock still serializes the read-modify-write; the version token adds a
   * second guard so a model cannot overwrite a memory it read before another
   * session changed it.
   */
  async writeMemory(input: {
    id?: string;
    kind: NewMemoryInput['kind'];
    summary: string;
    keywords?: string[];
    source?: NewMemoryInput['source'];
    ifVersion: string;
    nowIso?: string;
  }): Promise<{
    outcome: 'ok' | 'conflict' | 'missing' | 'refused';
    entry?: ProjectMemoryEntry;
    current?: ProjectMemoryEntry;
    version?: string;
    message: string;
  }> {
    const summary = truncateSummary(input.summary);
    if (!summary) return { outcome: 'refused', message: 'Memory summary is required.' };
    const token = input.ifVersion.trim().toLowerCase();
    const nowIso = input.nowIso ?? new Date().toISOString();
    type MemoryWriteOutcome = {
      outcome: 'ok' | 'conflict' | 'missing' | 'refused';
      entry?: ProjectMemoryEntry;
      current?: ProjectMemoryEntry;
      version?: string;
      message: string;
    };
    return this.update<MemoryWriteOutcome>(async (file) => {
      const current = input.id ? file.entries.find((entry) => entry.id === input.id) : undefined;
      if (input.id && !current) {
        return { changed: false, value: { outcome: 'missing' as const, message: `Memory ${input.id} does not exist. Use ifVersion=new to create a new entry.` } };
      }
      if (!input.id) {
        if (token !== 'new') {
          return { changed: false, value: { outcome: 'conflict' as const, message: 'Creating a memory requires ifVersion=new.' } };
        }
        const entry: ProjectMemoryEntry = {
          id: `mem_${nowIso.replace(/[-:.TZ]/g, '').slice(0, 14)}_${randomUUID().slice(0, 8)}`,
          kind: input.kind,
          summary,
          keywords: uniqueKeywords(input.keywords ?? deriveKeywords(summary)),
          source: input.source ?? { type: 'user' },
          createdAt: nowIso,
          updatedAt: nowIso,
          active: true,
        };
        file.entries = [entry, ...file.entries];
        return { changed: true, value: { outcome: 'ok' as const, entry, version: memoryVersion(entry), message: `Memory ${entry.id} created.` } };
      }
      const currentVersion = memoryVersion(current!);
      if (token !== currentVersion) {
        return {
          changed: false,
          value: {
            outcome: 'conflict' as const,
            current: current!,
            version: currentVersion,
            message: `Memory ${input.id} changed since it was read. Merge the current content and retry with ifVersion=${currentVersion}.`,
          },
        };
      }
      const next: ProjectMemoryEntry = {
        ...current!,
        kind: input.kind,
        summary,
        keywords: uniqueKeywords(input.keywords ?? deriveKeywords(summary)),
        updatedAt: nowIso,
        active: true,
      };
      const index = file.entries.findIndex((entry) => entry.id === input.id);
      file.entries[index] = next;
      return { changed: true, value: { outcome: 'ok' as const, entry: next, version: memoryVersion(next), message: `Memory ${next.id} updated.` } };
    }, nowIso);
  }

  async forget(idOrQuery: string): Promise<ProjectMemoryEntry | undefined> {
    const needle = idOrQuery.trim().toLowerCase();
    const nowIso = new Date().toISOString();
    let forgotten: ProjectMemoryEntry | undefined;
    await this.mutate((file) => {
      const index = file.entries.findIndex((entry) => {
        if (!entry.active) return false;
        if (entry.id === idOrQuery) return true;
        return entry.summary.toLowerCase().includes(needle) || entry.keywords.some((keyword) => keyword.includes(needle));
      });
      if (index < 0) return false;
      forgotten = file.entries[index] = { ...file.entries[index], active: false, updatedAt: nowIso };
      return true;
    }, nowIso);
    return forgotten;
  }

  /**
   * 整个「读—改—写」在同一个队列步骤里完成，并把结果带出来。
   *
   * 这是给 `memory_digest` 这类**算完再写**的调用方用的：它们在队列外面先
   * `load()` 一份快照、算完计划再 `save()`，中间别的会话写进来的条目就丢了。
   * 编辑函数拿到的一定是队列里最新的那一份。
   */
  async update<T>(
    edit: (file: ProjectMemoryFile) => Promise<{ changed: boolean; value: T }> | { changed: boolean; value: T },
    nowIso: string = new Date().toISOString(),
  ): Promise<T> {
    return serialize(this.filePath, () => this.withLock(async () => {
      const file = await this.load();
      const { changed, value } = await edit(file);
      if (!changed) return value;
      file.updatedAt = nowIso;
      await this.write(file);
      return value;
    }));
  }

  /**
   * Read, edit and rewrite the file as one queued step. Editing a copy read
   * outside the queue would drop an entry a concurrent session added in
   * between. The edit reports whether it changed anything; an unchanged file is
   * not rewritten.
   */
  private async mutate(edit: (file: ProjectMemoryFile) => boolean, nowIso?: string) {
    await this.update((file) => ({ changed: edit(file), value: undefined }), nowIso);
  }

  private async write(file: ProjectMemoryFile) {
    if (this.blockedReason) throw new Error(this.blockedReason);
    await writeFileAtomic(this.filePath, `${JSON.stringify(file, null, 2)}\n`);
  }
}

export function memoryVersion(entry: ProjectMemoryEntry): string {
  const body = JSON.stringify({
    id: entry.id,
    kind: entry.kind,
    summary: entry.summary,
    keywords: entry.keywords,
    createdAt: entry.createdAt,
    updatedAt: entry.updatedAt,
    active: entry.active,
  });
  return createHash('sha256').update(body).digest('hex').slice(0, 12);
}

export function truncateSummary(value: string) {
  return value.replace(/\s+/g, ' ').trim().slice(0, MAX_SUMMARY);
}

export function deriveKeywords(summary: string) {
  // Memory tokens, not a punctuation split: Chinese has no spaces, so the old
  // split kept a whole sentence as one keyword that nothing could ever match.
  return uniqueKeywords(memoryTokens(summary));
}

export function uniqueKeywords(values: string[]) {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const value of values) {
    const normalized = value.toLowerCase().trim();
    if (!normalized || seen.has(normalized)) continue;
    seen.add(normalized);
    out.push(normalized);
    if (out.length >= 12) break;
  }
  return out;
}

function emptyFile(nowIso: string): ProjectMemoryFile {
  return { version: 1, updatedAt: nowIso, entries: [] };
}

const MEMORY_KINDS = new Set(['convention', 'decision', 'pitfall', 'note']);
const MEMORY_SOURCES = new Set(['task', 'user', 'system']);

/**
 * Coerce one stored entry into something every reader can use, or drop it.
 *
 * Mirrors `reflection/store.ts#normalizeStoredEntry`: unknown fields are
 * ignored, a missing id/keywords/date is repaired, and an entry with no usable
 * summary is not an entry.
 */
function normalizeStoredEntry(value: unknown): ProjectMemoryEntry | undefined {
  if (!isRecord(value)) return undefined;
  if (typeof value.summary !== 'string' || !value.summary.trim()) return undefined;
  const updatedAt = typeof value.updatedAt === 'string' && !Number.isNaN(Date.parse(value.updatedAt))
    ? value.updatedAt
    : new Date(0).toISOString();
  const createdAt = typeof value.createdAt === 'string' && !Number.isNaN(Date.parse(value.createdAt))
    ? value.createdAt
    : updatedAt;
  const source = isRecord(value.source) && typeof value.source.type === 'string' && MEMORY_SOURCES.has(value.source.type)
    ? value.source as ProjectMemoryEntry['source']
    : { type: 'system' as const };
  return {
    id: typeof value.id === 'string' && value.id ? value.id : `mem_${randomUUID()}`,
    kind: MEMORY_KINDS.has(value.kind as string) ? value.kind as ProjectMemoryEntry['kind'] : 'note',
    summary: value.summary,
    keywords: Array.isArray(value.keywords)
      ? value.keywords.filter((keyword): keyword is string => typeof keyword === 'string')
      : [],
    source: source as ProjectMemoryEntry['source'],
    createdAt,
    updatedAt,
    active: value.active !== false,
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
