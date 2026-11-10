import type { AppConfig } from '../config/types.js';
import type { Provider } from '../providers/types.js';
import { displayTokens, displayWidth, stripAnsi, takeByDisplayWidth, truncateToWidth } from './width.js';
import { composerHint } from './codexTheme.js';

const c = {
  reset: '\u001b[0m',
  dim: '\u001b[2m',
  bold: '\u001b[1m',
  blue: '\u001b[34m',
  white: '\u001b[37m',
  gray: '\u001b[90m',
};

export type HomeScreenOptions = {
  noColor?: boolean;
  version?: string;
  /**
   * When true (default for interactive Ask-card REPL), only paint the session
   * header. The single Ask input card is owned by readAskCardTurn.
   */
  logoOnly?: boolean;
};

/**
 * Codex-style startup screen. Upstream has no splash logo: the interactive TUI
 * paints the session header box (history_cell/session.rs) and the composer.
 * The old AICODE wordmark is retired — it was wider than a 40-column window and
 * scrolled the first prompt off screen.
 */
export function renderHomeScreen(
  config: AppConfig,
  provider: Provider,
  options: HomeScreenOptions = {},
): string {
  const color = (name: keyof typeof c) => (options.noColor ? '' : c[name]);
  const cols = Math.max(process.stdout.columns || 100, 1);
  const rows = Math.max(process.stdout.rows || 28, 1);
  const logoOnly = options.logoOnly !== false;

  const pad = (line: string) => {
    const plain = stripAnsi(line);
    const left = Math.max(0, Math.floor((cols - displayWidth(plain)) / 2));
    return `${' '.repeat(left)}${line}`;
  };

  const lines: string[] = [];
  // Keep the header in the upper third; leave room below for the composer.
  const topPad = Math.max(1, Math.floor(rows / 6));
  for (let i = 0; i < topPad; i += 1) lines.push('');

  // session.rs with_border_with_inner_width: top rule has `inner` dashes and
  // each row is `│ ` + content + padding + ` │`. Keep inner ≤ cols - 2 so the
  // frame fits even a 20-column terminal.
  const inner = Math.min(56, Math.max(4, cols - 2));
  const contentWidth = Math.max(1, inner - 4);
  const nameLine = `${color('dim')}>_ ${color('reset')}${color('bold')}aicode${color('reset')}${options.version ? `${color('dim')} (v${options.version})${color('reset')}` : ''}`;
  const modelRow = `${color('dim')}model: ${color('reset')}${provider.model || provider.name}`;
  const dirRow = `${color('dim')}directory: ${color('reset')}${config.workspaceRoot}`;
  const rowsToDraw = [foldMiddle(nameLine, contentWidth), '', foldMiddle(modelRow, contentWidth), foldMiddle(dirRow, contentWidth)];
  lines.push(pad(`${color('dim')}╭${'─'.repeat(inner)}╮${color('reset')}`));
  for (const row of rowsToDraw) {
    const padding = ' '.repeat(Math.max(0, inner - 2 - displayWidth(stripAnsi(row))));
    lines.push(pad(`${color('dim')}│ ${color('reset')}${row}${padding}${color('dim')} │${color('reset')}`));
  }
  lines.push(pad(`${color('dim')}╰${'─'.repeat(inner)}╯${color('reset')}`));

  if (!logoOnly) {
    // Static composer preview for tests / non-interactive previews. The live
    // REPL draws the real composer via chatPromptLabel.
    lines.push('');
    lines.push(pad(`${color('bold')}›${color('reset')} ${truncateToWidth('Ask anything...  "Fix broken tests"', Math.max(1, cols - 4), '…')}`));
  }

  lines.push('');
  const hint = composerHint(cols);
  lines.push(pad(`${color('dim')}${hint}${color('reset')}`));
  if (options.version) {
    lines.push('');
    lines.push(`${' '.repeat(Math.max(0, cols - displayWidth(options.version) - 2))}${color('dim')}${options.version}${color('reset')}`);
  }
  return lines.join('\n');
}

export function clearScreen() {
  // Visible area only — do NOT use \u001b[3J (wipes scrollback so users cannot 往前翻).
  process.stdout.write('\u001b[2J\u001b[H');
}

export function chatPromptLabel(options: { noColor?: boolean } = {}) {
  // chat_composer.rs prompt glyph: bold `›` at column 0.
  const color = (name: keyof typeof c) => (options.noColor ? '' : c[name]);
  return `${color('bold')}›${color('reset')} `;
}

/**
 * Fold a styled row to `max` display columns, keeping both ends. Used for the
 * directory row where the tail (the project name) matters more than the root.
 */
function foldMiddle(value: string, max: number): string {
  if (displayWidth(stripAnsi(value)) <= max) return value;
  const plain = stripAnsi(value);
  const ellipsis = '…';
  const budget = max - displayWidth(ellipsis);
  if (budget <= 0) return ellipsis;
  const headBudget = Math.max(2, Math.floor(budget * 0.35));
  const tailBudget = budget - headBudget;
  const head = takeByDisplayWidth(plain, headBudget);
  let tail = '';
  let width = 0;
  const chars = Array.from(plain);
  for (let index = chars.length - 1; index >= 0 && width < tailBudget; index -= 1) {
    const char = chars[index]!;
    const charWidth = displayWidth(char);
    if (width + charWidth > tailBudget) break;
    tail = char + tail;
    width += charWidth;
  }
  const leading = value.match(/^(?:\u001b\[[0-9;]*m)+/)?.[0] ?? '';
  return `${leading}${head}${ellipsis}${tail}${leading ? c.reset : ''}`;
}

export function shortenModel(model: string): string {
  if (!model) return 'model';
  const bare = model.includes('/') ? model.split('/').pop()! : model;
  return displayWidth(bare) > 18 ? `${takeLeftPlain(bare, 16)}…` : bare;
}

function takeLeftPlain(value: string, max: number) {
  let out = '';
  let width = 0;
  for (const token of displayTokens(value)) {
    if (token.ansi) { out += token.text; continue; }
    if (width + token.width > max) break;
    out += token.text;
    width += token.width;
  }
  return out;
}

export function shortHost(baseUrl: string | undefined) {
  if (!baseUrl) return '';
  try {
    const host = new URL(baseUrl).host;
    return displayWidth(host) > 22 ? `${takeLeftPlain(host, 20)}…` : host;
  } catch {
    return '';
  }
}
