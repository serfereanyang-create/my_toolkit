import type { Locale } from '../i18n/locale.js';
import { displayWidth, stripAnsi, truncateToWidth } from './width.js';

type DiskRow = {
  name?: string;
  path?: string;
  usedGb?: number;
  freeGb?: number;
  totalGb?: number;
};

type ProcessRow = {
  name?: string;
  pid?: number;
  memoryMb?: number;
};

const DEFAULT_CARD_COLUMNS = 100;
/** Aligned surfaces cap at 120 columns even on very wide terminals. */
const MAX_CARD_COLUMNS = 120;
/** Generic tool output is arbitrary; keep at most this many physical lines. */
const MAX_DATA_LINES = 40;

/**
 * Width budget for a result card. Every line the card emits is clipped to this
 * many display columns, so a long CJK paragraph, an emoji run or a deep
 * workspace path can never spill past the terminal edge.
 */
export function resultCardColumns(columns?: number): number {
  // A result card is printed under TerminalUI.assistant's dim `• ` prefix
  // (two columns), so reserve that chrome when the caller does not pass an
  // explicit budget. Explicit `columns` is the card's own budget.
  const raw = columns ?? ((process.stdout.columns ?? DEFAULT_CARD_COLUMNS + 2) - 2);
  if (!Number.isFinite(raw) || raw <= 0) return DEFAULT_CARD_COLUMNS;
  return Math.max(1, Math.min(MAX_CARD_COLUMNS, Math.floor(raw)));
}

/**
 * Tool output is arbitrary text: it may carry ANSI colour sequences that are
 * never reset (the old card left the whole terminal red), tabs that move the
 * cursor unpredictably, or control bytes. Cards are plain text, so strip the
 * escapes before measuring anything.
 */
function sanitizeText(value: string): string {
  return stripAnsi(value)
    .replace(/\r\n/g, '\n')
    .replace(/\r/g, '\n')
    .replace(/\t/g, '    ')
    .replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g, '');
}

function oneLine(value: string): string {
  return sanitizeText(value).replace(/\s*\n+\s*/g, ' ').trim();
}

/** Clip every physical line to the terminal budget. */
function clampCard(lines: string[], columns: number): string {
  return lines
    .flatMap((line) => line.split('\n'))
    .map((line) => truncateToWidth(line, columns, '…'))
    .join('\n');
}

/**
 * Fit a name between a fixed prefix and suffix: the suffix stays visible and
 * only the name shrinks. A final whole-line clamp still guards the rare case
 * where the chrome itself is wider than the terminal.
 */
function fitName(name: string, prefix: string, suffix: string, columns: number): string {
  const budget = Math.max(4, columns - displayWidth(prefix) - displayWidth(suffix));
  return truncateToWidth(oneLine(name), budget, '…');
}

/**
 * Build a plain-language conclusion card from a successful diagnostic tool result.
 * Used so users see 结论 + 数据 + 下一步 instead of "Done. I translated...".
 */
export function formatResultCard(options: {
  tool: string;
  output: string;
  data?: unknown;
  locale?: Locale;
  /** Override the terminal width (tests, desktop previews). */
  columns?: number;
}): string | undefined {
  const locale = options.locale ?? 'en';
  const columns = resultCardColumns(options.columns);
  switch (options.tool) {
    case 'disk_info':
      return formatDiskCard(options.data, options.output, locale, columns);
    case 'process_memory':
      return formatProcessCard(options.data, options.output, locale, columns);
    case 'environment_info':
      return formatEnvironmentCard(options.data, options.output, locale, columns);
    case 'cache_probe':
      return formatCacheCard(options.data, options.output, locale, columns);
    default:
      return undefined;
  }
}

export function isMetaTranslatedDone(content: string) {
  return /Done\.\s*I translated the natural-language request into \d+ tool call\(s\)\./i.test(content)
    || /完成。?已把自然语言请求翻译成 \d+ 次工具调用/.test(content);
}

export function formatGenericResultCard(options: {
  tool: string;
  output: string;
  locale?: Locale;
  columns?: number;
}) {
  const locale = options.locale ?? 'en';
  const columns = resultCardColumns(options.columns);
  const raw = sanitizeText(options.output).trim();
  let dataLines = raw ? raw.split('\n') : [locale === 'zh' ? '工具没有返回文字数据。' : 'The tool returned no text data.'];
  if (dataLines.length > MAX_DATA_LINES) {
    const hidden = dataLines.length - MAX_DATA_LINES;
    dataLines = [
      ...dataLines.slice(0, MAX_DATA_LINES),
      locale === 'zh' ? `… 还有 ${hidden} 行` : `… +${hidden} more line(s)`,
    ];
  }
  if (locale === 'zh') {
    return clampCard([
      `结论：已完成 ${options.tool} 这一步。`,
      `数据：${dataLines[0] ?? ''}`,
      ...dataLines.slice(1).map((line) => `      ${line}`),
      '下一步：如果还要继续，请告诉我目标；我会先说明将要做什么，再执行下一步。',
    ], columns);
  }
  return clampCard([
    `Conclusion: ${options.tool} completed this step.`,
    `Data: ${dataLines[0] ?? ''}`,
    ...dataLines.slice(1).map((line) => `      ${line}`),
    'Next: tell me the next goal; I will explain the next action before running it.',
  ], columns);
}

export function summarizeToolLine(options: {
  tool: string;
  ok: boolean;
  duration?: string;
  output?: string;
  data?: unknown;
  locale?: Locale;
}) {
  const status = options.ok ? 'ok' : 'failed';
  const dur = options.duration ? ` ${options.duration}` : '';
  const hint = oneLineHint(options.tool, options.ok, options.output, options.data, options.locale ?? 'en');
  return hint ? `${options.tool} ${status}${dur} · ${hint}` : `${options.tool} ${status}${dur}`;
}

function formatDiskCard(data: unknown, output: string, locale: Locale, columns: number) {
  const disk = firstDisk(data) ?? parseDiskFromOutput(sanitizeText(output));
  if (!disk) return undefined;
  // Tool data is arbitrary text (a volume label, a process image name). One long
  // value used to push the whole conclusion line past the terminal edge; clip by
  // display columns, not `.length` (CJK names are twice as wide). The suffix is
  // part of the budget so it is never the thing that falls off the row.
  const free = num(disk.freeGb);
  const total = num(disk.totalGb);
  const used = num(disk.usedGb);
  const pct = total && free !== undefined ? Math.round((free / total) * 100) : undefined;
  const name = fitName(
    disk.name || disk.path || 'disk',
    locale === 'zh' ? '结论：' : 'Conclusion: ',
    locale === 'zh' ? ' 磁盘还有可用空间。' : ' still has free space.',
    columns,
  );
  if (locale === 'zh') {
    return clampCard([
      `结论：${name} 磁盘还有可用空间。`,
      `数据：可用 ${fmt(free)} GB / 总计 ${fmt(total)} GB（已用 ${fmt(used)} GB${pct !== undefined ? `，可用约 ${pct}%` : ''}）`,
      '下一步：若空间紧张，可再问“C盘最近谁变大了”或清理临时文件。',
    ], columns);
  }
  return clampCard([
    `Conclusion: ${name} still has free space.`,
    `Data: free ${fmt(free)} GB / total ${fmt(total)} GB (used ${fmt(used)} GB${pct !== undefined ? `, ~${pct}% free` : ''})`,
    'Next: if space is tight, ask what grew recently or clean temp files.',
  ], columns);
}

function formatProcessCard(data: unknown, output: string, locale: Locale, columns: number) {
  const rows = processRows(data) ?? parseProcessFromOutput(sanitizeText(output));
  if (!rows.length) return undefined;
  const top = rows.slice(0, 5);
  const lines = top.map((row, index) => {
    const prefix = `${index + 1}. `;
    const suffix = ` (pid ${row.pid ?? '?'}) ${fmt(row.memoryMb)} MB`;
    return `${prefix}${fitName(row.name ?? '?', prefix, suffix, columns)}${suffix}`;
  });
  if (locale === 'zh') {
    return clampCard([
      '结论：当前内存占用较高的进程如下。',
      '数据：',
      ...lines,
      '下一步：若某进程异常偏高，可说明进程名让我帮你判断是否可结束。',
    ], columns);
  }
  return clampCard([
    'Conclusion: top memory consumers are listed below.',
    'Data:',
    ...lines,
    'Next: if one process looks abnormal, name it and I can help assess.',
  ], columns);
}

function formatEnvironmentCard(data: unknown, output: string, locale: Locale, columns: number) {
  const info = isRecord(data) ? data : undefined;
  const platform = stringField(info, 'osPlatform') || stringField(info, 'platform') || pickLine(sanitizeText(output), /platform|os/i);
  const node = stringField(info, 'nodeVersion') || pickLine(sanitizeText(output), /node/i);
  const cwd = stringField(info, 'workspaceRoot') || stringField(info, 'cwd');
  const dataLine = environmentDataLine(platform, node, cwd, locale, columns);
  if (locale === 'zh') {
    return clampCard([
      '结论：当前运行环境正常可读。',
      dataLine,
      '下一步：可继续问磁盘、内存，或让我做 doctor 健康检查。',
    ], columns);
  }
  return clampCard([
    'Conclusion: runtime environment is readable.',
    dataLine,
    'Next: ask about disk/memory, or run a doctor health check.',
  ], columns);
}

/**
 * The environment row packs three unbounded values into one line. Give each a
 * share of the remaining budget (after labels and separators) so one long
 * workspace path cannot crowd out the OS/Node fields or overflow the row.
 */
function environmentDataLine(
  platform: string | undefined,
  node: string | undefined,
  cwd: string | undefined,
  locale: Locale,
  columns: number,
): string {
  const values = [platform ?? (locale === 'zh' ? '未知' : 'unknown'), node ?? (locale === 'zh' ? '未知' : 'unknown'), cwd ?? (locale === 'zh' ? '未知' : 'unknown')];
  const labels = locale === 'zh' ? ['系统 ', 'Node ', '工作区 '] : ['OS ', 'Node ', 'workspace '];
  const prefix = locale === 'zh' ? '数据：' : 'Data: ';
  const separator = locale === 'zh' ? '；' : '; ';
  const fixed = displayWidth(prefix)
    + labels.reduce((sum, label) => sum + displayWidth(label), 0)
    + displayWidth(separator) * (labels.length - 1);
  const each = Math.max(4, Math.floor((columns - fixed) / values.length));
  const clipped = values.map((value) => truncateToWidth(oneLine(value), each, '…'));
  return `${prefix}${labels[0]}${clipped[0]}${separator}${labels[1]}${clipped[1]}${separator}${labels[2]}${clipped[2]}`;
}

function formatCacheCard(data: unknown, output: string, locale: Locale, columns: number) {
  const report = isRecord(data) ? data : undefined;
  const rate = typeof report?.averageHitRatePercent === 'string'
    ? report.averageHitRatePercent
    : (pickLine(sanitizeText(output), /average hit rate/i)?.replace(/^.*:\s*/i, '') ?? 'n/a');
  const lookups = typeof report?.totalLookups === 'number' ? report.totalLookups : undefined;
  const hits = typeof report?.totalHits === 'number' ? report.totalHits : undefined;
  const misses = typeof report?.totalMisses === 'number' ? report.totalMisses : undefined;
  if (locale === 'zh') {
    const sample = lookups === 0 || rate.includes('n/a')
      ? '暂无命中样本（本进程还没触发 project-context / nav-index 查询）。'
      : `平均命中率 ${rate}。`;
    return clampCard([
      `结论：${sample}`,
      `数据：lookups=${lookups ?? '?'}（hits=${hits ?? '?'}，misses=${misses ?? '?'}）`,
      '下一步：同一会话里再问一次项目索引/仓库说明后执行 /cache，命中率才会上升。重启 CLI 会清零。',
    ], columns);
  }
  return clampCard([
    `Conclusion: ${lookups === 0 || String(rate).includes('n/a') ? 'no samples yet in this process.' : `average hit rate ${rate}.`}`,
    `Data: lookups=${lookups ?? '?'} (hits=${hits ?? '?'}, misses=${misses ?? '?'})`,
    'Next: repeat project-index / context turns in the same session, then /cache. Restart resets counters.',
  ], columns);
}

function oneLineHint(tool: string, ok: boolean, output: string | undefined, data: unknown, locale: Locale) {
  if (!ok) return locale === 'zh' ? '失败' : 'failed';
  if (tool === 'disk_info') {
    const disk = firstDisk(data) ?? parseDiskFromOutput(output ?? '');
    if (disk) return locale === 'zh' ? `可用 ${fmt(disk.freeGb)}GB / 共 ${fmt(disk.totalGb)}GB` : `free ${fmt(disk.freeGb)}GB / total ${fmt(disk.totalGb)}GB`;
  }
  if (tool === 'process_memory') {
    const rows = processRows(data) ?? parseProcessFromOutput(output ?? '');
    if (rows[0]) return `${truncateToWidth(oneLine(String(rows[0].name ?? '?')), 60, '…')} ${fmt(rows[0].memoryMb)}MB`;
  }
  if (tool === 'cache_probe' && isRecord(data) && typeof data.averageHitRatePercent === 'string') {
    return data.averageHitRatePercent;
  }
  const first = sanitizeText(output ?? '').split('\n').find((line) => line.trim() && !line.includes('\tpath\t') && !/^name\t/.test(line));
  if (!first) return undefined;
  // `.slice(69)` counted UTF-16 units: a 40-character CJK first line is already
  // 80 display columns and overran the one-line summary.
  return truncateToWidth(first.trim(), 72);
}

function firstDisk(data: unknown): DiskRow | undefined {
  if (!isRecord(data)) return undefined;
  const disks = data.disks;
  if (Array.isArray(disks) && disks[0] && isRecord(disks[0])) return disks[0] as DiskRow;
  return undefined;
}

function processRows(data: unknown): ProcessRow[] | undefined {
  if (!isRecord(data)) return undefined;
  const processes = data.processes;
  if (!Array.isArray(processes)) return undefined;
  return processes.filter(isRecord) as ProcessRow[];
}

function parseDiskFromOutput(output: string): DiskRow | undefined {
  const line = output.split(/\r?\n/).find((row) => /^[A-Za-z]:|^\/\t/.test(row) || /\t\d+(\.\d+)?\t\d+(\.\d+)?\t\d+(\.\d+)?$/.test(row));
  if (!line) return undefined;
  const parts = line.split('\t');
  if (parts.length < 5) return undefined;
  return {
    name: parts[0],
    path: parts[1],
    usedGb: Number(parts[2]),
    freeGb: Number(parts[3]),
    totalGb: Number(parts[4]),
  };
}

function parseProcessFromOutput(output: string): ProcessRow[] {
  const rows: ProcessRow[] = [];
  for (const line of output.split(/\r?\n/).slice(1)) {
    const parts = line.split('\t');
    if (parts.length < 3 || !parts[0]) continue;
    rows.push({ name: parts[0], pid: Number(parts[1]), memoryMb: Number(parts[2]) });
  }
  return rows;
}

function pickLine(output: string, pattern: RegExp) {
  const line = output.split(/\r?\n/).find((row) => pattern.test(row));
  return line?.trim();
}

function stringField(record: Record<string, unknown> | undefined, key: string) {
  const value = record?.[key];
  return typeof value === 'string' ? value : undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function num(value: unknown) {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

function fmt(value: number | undefined) {
  if (value === undefined || Number.isNaN(value)) return '?';
  return Number.isInteger(value) ? String(value) : String(Math.round(value * 100) / 100);
}
