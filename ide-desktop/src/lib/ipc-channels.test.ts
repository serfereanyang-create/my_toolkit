import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { describe, expect, it } from 'vitest';

/*
 * Static audit of the renderer ⇄ main-process IPC surface.
 *
 * The renderer only ever reaches the main process through `src/lib/ipc.ts`,
 * which re-exports `window.zcodeDesktop` from the preload bridge. That makes
 * the wiring statically checkable in three layers:
 *
 *   electron/ipc.cjs        ipcMain.handle('channel', …)   ← the handler
 *   electron/preload.cjs    ipcRenderer.invoke('channel')  ← the bridge leaf
 *   src/**                  desktop.<ns>.<method>(…)       ← the caller
 *
 * The tests below pin the invariants that hold today and *record* the gaps
 * that do not (unreferenced bridge leaves, bridge-path/tchannel name drift) as
 * exact lists, so any future drift turns red instead of being discovered at
 * click time. They are deliberately read-only: nothing here imports the
 * Electron runtime or changes a source file.
 *
 * Known blind spots (also listed in audit-notes/ui/ipc-channel-audit.md):
 *   - handler registration is required to use a literal channel string; a
 *     computed handler name is counted and fails the "literal registrations"
 *     test rather than being silently skipped;
 *   - calls reached through an alias of the bridge object are invisible to the
 *     usage scan; the one such alias today (`editor: desktop.editor` handed to
 *     `useEditorSave`) is pinned by the aliasing test, and every other alias
 *     would turn that test red;
 *   - direct `ipcRenderer` use from `src/` is impossible under sandbox, but a
 *     new preload leaf added without a matching scan line would be caught by
 *     the "every invoke call is a parsed leaf" count test.
 */

const ROOT = process.cwd();
const ELECTRON = join(ROOT, 'electron');
const SRC = join(ROOT, 'src');

function walk(dir: string, accept: (name: string) => boolean, out: string[] = []): string[] {
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) {
      if (entry === 'node_modules') continue;
      walk(full, accept, out);
    } else if (accept(entry)) {
      out.push(full);
    }
  }
  return out;
}

function rel(file: string): string {
  return relative(ROOT, file).replace(/\\/g, '/');
}

function lineAt(text: string, index: number): number {
  return text.slice(0, index).split('\n').length;
}

// ── main process ────────────────────────────────────────────────────────────

type Site = { file: string; line: number };

/** Every `ipcMain.handle/handleOnce/on('<literal>'` plus any non-literal registration. */
function mainRegistrations(): { literal: Map<string, Site>; dynamic: Site[] } {
  const literal = new Map<string, Site>();
  const dynamic: Site[] = [];
  const callRe = /ipcMain\.(handle|handleOnce|on)\s*\(/g;
  const literalRe = /^ipcMain\.(handle|handleOnce|on)\s*\(\s*'([^']+)'/;

  for (const file of walk(ELECTRON, (name) => name.endsWith('.cjs'))) {
    const text = readFileSync(file, 'utf8');
    let match: RegExpExecArray | null;
    while ((match = callRe.exec(text)) !== null) {
      const line = lineAt(text, match.index);
      const rest = text.slice(match.index, match.index + 400);
      const firstLine = rest.split('\n')[0];
      const parsed = literalRe.exec(firstLine);
      if (!parsed) {
        dynamic.push({ file: rel(file), line });
        continue;
      }
      const site = { file: rel(file), line };
      const previous = literal.get(parsed[2]);
      if (previous) {
        throw new Error(
          `channel ${parsed[2]} is registered twice: ${previous.file}:${previous.line} and ${site.file}:${site.line}`,
        );
      }
      literal.set(parsed[2], site);
    }
  }
  return { literal, dynamic };
}

/** Channels the main process pushes to the renderer via `webContents.send('<literal>'`. */
function mainSenders(): Set<string> {
  const channels = new Set<string>();
  const re = /\.send\(\s*'([^']+)'/g;
  for (const file of walk(ELECTRON, (name) => name.endsWith('.cjs'))) {
    const text = readFileSync(file, 'utf8');
    let match: RegExpExecArray | null;
    while ((match = re.exec(text)) !== null) channels.add(match[1]);
  }
  return channels;
}

// ── preload bridge ──────────────────────────────────────────────────────────

type Leaf = { path: string; channel: string; kind: 'invoke' | 'sendSync' | 'on'; line: number };

/**
 * Parse the object literal handed to `contextBridge.exposeInMainWorld`:
 * namespaces may be nested, and a leaf may be either a one-line
 * `invoke('<channel>')`, `sendSync('<channel>')`, or an event callback whose
 * body calls `ipcRenderer.on('<channel>', …)` on a later line. The parser
 * follows object indentation and keeps the current leaf while its callback
 * body is read, so nested bridge groups cannot collapse several calls into one
 * leaf.
 */
function bridgeLeaves(): Leaf[] {
  const file = join(ELECTRON, 'preload.cjs');
  const text = readFileSync(file, 'utf8');
  const leaves: Leaf[] = [];
  const namespaceStack: Array<{ indent: number; path: string }> = [];
  let current: Leaf | null = null;

  text.split('\n').forEach((line, index) => {
    const indent = line.match(/^ */)?.[0].length ?? 0;
    const ns = /^\s*([A-Za-z_$][\w$]*)\s*:\s*\{\s*$/.exec(line);
    if (ns) {
      while (namespaceStack.at(-1) && namespaceStack.at(-1)!.indent >= indent) namespaceStack.pop();
      const parent = namespaceStack.at(-1)?.path;
      namespaceStack.push({ indent, path: parent ? `${parent}.${ns[1]}` : ns[1] });
      current = null;
      return;
    }
    // `bootAppearance` is the one root-level synchronous bridge leaf. Other
    // root properties such as `version` are metadata, not IPC calls.
    const rootCall = !namespaceStack.length
      ? /^\s{2}([A-Za-z_$][\w$]*)\s*:.*ipcRenderer\.(invoke|sendSync|on)\(\s*'([^']+)'/.exec(line)
      : null;
    if (rootCall) {
      current = { path: rootCall[1], channel: rootCall[3], kind: rootCall[2] as Leaf['kind'], line: index + 1 };
      leaves.push(current);
    }
    const leafKey = namespaceStack.length ? /^\s+([A-Za-z_$][\w$]*)\s*:/.exec(line) : null;
    if (leafKey) {
      while (namespaceStack.at(-1) && namespaceStack.at(-1)!.indent >= indent) namespaceStack.pop();
      const namespace = namespaceStack.at(-1)?.path;
      if (!namespace) return;
      current = { path: `${namespace}.${leafKey[1]}`, channel: '', kind: 'invoke', line: index + 1 };
      leaves.push(current);
    }
    const call = /ipcRenderer\.(invoke|on)\(\s*'([^']+)'/.exec(line);
    if (call && current) {
      current.kind = call[1] as 'invoke' | 'on';
      current.channel = call[2];
    }
  });

  const unparsed = leaves.filter((leaf) => !leaf.channel).map((leaf) => leaf.path);
  if (unparsed.length) throw new Error(`preload.cjs leaves with no ipcRenderer call: ${unparsed.join(', ')}`);

  const invokeCalls = (text.match(/ipcRenderer\.invoke\(/g) ?? []).length;
  const syncCalls = (text.match(/ipcRenderer\.sendSync\(/g) ?? []).length;
  const onCalls = (text.match(/ipcRenderer\.on\(/g) ?? []).length;
  if (leaves.filter((leaf) => leaf.kind === 'invoke').length !== invokeCalls) {
    throw new Error('every ipcRenderer.invoke(...) in preload.cjs must be a parsed bridge leaf');
  }
  if (leaves.filter((leaf) => leaf.kind === 'sendSync').length !== syncCalls) {
    throw new Error('every ipcRenderer.sendSync(...) in preload.cjs must be a parsed bridge leaf');
  }
  if (leaves.filter((leaf) => leaf.kind === 'on').length !== onCalls) {
    throw new Error('every ipcRenderer.on(...) in preload.cjs must be a parsed bridge leaf');
  }
  return leaves;
}

// ── renderer ────────────────────────────────────────────────────────────────

const CALL_RE = /\b(?:desktop|zcodeDesktop|window\s*\.\s*zcodeDesktop)\s*\??\.\s*((?:[A-Za-z_$][\w$]*\s*\??\.)*[A-Za-z_$][\w$]*)\s*\??\s*\(/g;

function rendererFiles(): string[] {
  return walk(SRC, (name) => /\.(ts|tsx)$/.test(name) && !/\.(test|spec)\.(ts|tsx)$/.test(name));
}

/** `<ns>.<method>` tokens the renderer mentions, with file:line for the report. */
function rendererUsage(): Map<string, string[]> {
  const usage = new Map<string, string[]>();
  for (const file of rendererFiles()) {
    readFileSync(file, 'utf8').split('\n').forEach((line, index) => {
      const trimmed = line.trim();
      if (trimmed.startsWith('//') || trimmed.startsWith('*') || trimmed.startsWith('/*')) return;
      let match: RegExpExecArray | null;
      CALL_RE.lastIndex = 0;
      while ((match = CALL_RE.exec(line)) !== null) {
        const key = match[1].replace(/\s+/g, '');
        const sites = usage.get(key) ?? [];
        sites.push(`${rel(file)}:${index + 1}`);
        usage.set(key, sites);
      }
    });
  }
  return usage;
}

const main = mainRegistrations();
const leaves = bridgeLeaves();
const invokeLeaves = leaves.filter((leaf) => leaf.kind === 'invoke');
const syncLeaves = leaves.filter((leaf) => leaf.kind === 'sendSync');
const eventLeaves = leaves.filter((leaf) => leaf.kind === 'on');
const usage = rendererUsage();

// ── the surface, pinned ─────────────────────────────────────────────────────

describe('IPC channel surface', () => {
  it('registers every handler with a literal channel name', () => {
    expect(main.dynamic).toEqual([]);
    expect(main.literal.size).toBe(242);
  });

  it('exposes exactly as many bridge leaves as there are handlers', () => {
    expect(invokeLeaves).toHaveLength(241);
    expect(syncLeaves).toHaveLength(1);
    expect(eventLeaves).toHaveLength(11);

    const bridgeChannels = new Set([...invokeLeaves, ...syncLeaves].map((leaf) => leaf.channel));
    const missInMain = [...bridgeChannels].filter((channel) => !main.literal.has(channel)).sort();
    const missInBridge = [...main.literal.keys()].filter((channel) => !bridgeChannels.has(channel)).sort();

    // Both directions are empty today: the bridge and the handler table agree.
    expect(missInMain).toEqual([]);
    expect(missInBridge).toEqual([]);
  });

  it('wires push events end to end: handler send ⇄ bridge on ⇄ renderer onEvent', () => {
    const bridgeEvents = eventLeaves.map((leaf) => leaf.channel).sort();
    const sent = [...mainSenders()].sort();
    expect(sent).toEqual(bridgeEvents);
    expect(bridgeEvents).toEqual([
      'agent.event',
      'agent.notificationClick',
      'automation.changed',
      'editor.fileChanged',
      'preview.liveFrame',
      'preview.log',
      'preview.presentation',
      'preview.state',
      'sidechat.event',
      'terminal.event',
      'window.menuAction',
    ]);
    // Every event subscription is a `*Event`/`on*` leaf the renderer actually
    // subscribes to (the renderer uses the bridge callbacks, not raw channels).
    expect(eventLeaves.map((leaf) => leaf.path).sort()).toEqual([
      'agent.onEvent',
      'agent.onNotificationClick',
      'automation.onChanged',
      'editor.onFileChanged',
      'preview.onLiveFrame',
      'preview.onLog',
      'preview.onPresentation',
      'preview.onState',
      'sideChat.onEvent',
      'terminal.onEvent',
      'windowMenu.onAction',
    ]);
  });
});

// ── naming ──────────────────────────────────────────────────────────────────

describe('IPC channel naming', () => {
  it('uses one style: lowerCamel namespace . lowerCamel action', () => {
    const shape = /^[a-z][A-Za-z0-9]*(?:\.[a-z][A-Za-z0-9]*)+$/;
    const offenders = [...main.literal.keys()].filter((channel) => !shape.test(channel));
    expect(offenders).toEqual([]);

    const bridgeOffenders = leaves.filter((leaf) => !shape.test(leaf.channel)).map((leaf) => leaf.channel);
    expect(bridgeOffenders).toEqual([]);
  });

  it('never builds a channel name by concatenation or template literal', () => {
    // A computed name would be invisible to the set comparison above, so the
    // absence of one is asserted directly.
    const offenders: string[] = [];
    const files = [
      ...walk(ELECTRON, (name) => name.endsWith('.cjs')),
      ...rendererFiles(),
    ];
    const computedMain = /ipcMain\.(handle|handleOnce|on|removeHandler)\s*\(\s*(?!')(?!\/\/)/;
    const computedBridge = /ipcRenderer\.(invoke|send|on|once|sendSync)\s*\(\s*(?!')(?!\/\/)/;
    for (const file of files) {
      readFileSync(file, 'utf8').split('\n').forEach((line, index) => {
        const trimmed = line.trim();
        if (trimmed.startsWith('//') || trimmed.startsWith('*')) return;
        if (computedMain.test(line) || computedBridge.test(line)) offenders.push(`${rel(file)}:${index + 1}: ${trimmed}`);
      });
    }
    expect(offenders).toEqual([]);
  });

  it('keeps the known bridge-path / channel name drift to the recorded list', () => {
    // The bridge groups a few channels under a friendlier namespace, and two
    // channels spell the namespace differently (`sideChat` vs `sidechat`,
    // `app.getVersion` vs `app.version`). Both are deliberate, but every future
    // mismatch should be a decision, not an accident. Event leaves are excluded
    // here: their "channel" is the event name, asserted separately below.
    const drift = invokeLeaves
      .filter((leaf) => leaf.path !== leaf.channel)
      .map((leaf) => `${leaf.path} -> ${leaf.channel}`)
      .sort();
    expect(drift).toEqual([
      'app.getVersion -> app.version',
      'fileSearch.search -> files.search',
      'gitSuggest.suggestCommitMessage -> git.suggestCommitMessage',
      'sessionCleanup.analyze -> sessions.analyzeCleanup',
      'sessionCleanup.deleteFiles -> sessions.cleanupDelete',
      'settingsPortability.exportBundle -> settings.exportBundle',
      'settingsPortability.importBundle -> settings.importBundle',
      'sideChat.cancel -> sidechat.cancel',
      'sideChat.prompt -> sidechat.prompt',
      'sideChat.reset -> sidechat.reset',
      'windowMenu.open -> window.menu',
    ].sort());

    const eventDrift = eventLeaves.map((leaf) => `${leaf.path} -> ${leaf.channel}`).sort();
    expect(eventDrift).toEqual([
      'agent.onEvent -> agent.event',
      'agent.onNotificationClick -> agent.notificationClick',
      'automation.onChanged -> automation.changed',
      'editor.onFileChanged -> editor.fileChanged',
      'preview.onLiveFrame -> preview.liveFrame',
      'preview.onLog -> preview.log',
      'preview.onPresentation -> preview.presentation',
      'preview.onState -> preview.state',
      'sideChat.onEvent -> sidechat.event',
      'terminal.onEvent -> terminal.event',
      'windowMenu.onAction -> window.menuAction',
    ].sort());
  });
});

// ── recorded gaps ───────────────────────────────────────────────────────────

describe('IPC renderer usage', () => {
  it('never calls a bridge leaf that does not exist', () => {
    const known = new Set(leaves.map((leaf) => leaf.path));
    const unknown = [...usage.keys()].filter((key) => !known.has(key)).sort();
    expect(unknown).toEqual([]);
  });

  it('keeps aliasing of the bridge object to the one recorded case', () => {
    // An alias like `const api = desktop.git` would hide every method on it
    // from the usage scan. There is exactly one today — `desktop.editor` is
    // handed to `useEditorSave`, which calls `context.editor.saveFile` — and it
    // is why `editor.saveFile` shows up in the un-referenced list below.
    //
    // The match is recorded as file + code, not file + line: the assertion is
    // "there is exactly one alias and it is this one", and a line number turned
    // that into "…and nothing above it may ever gain a line", which failed the
    // first time an unrelated edit landed earlier in App.tsx.
    const offenders: string[] = [];
    const alias = /(?:^|[^\w$.])([A-Za-z_$][\w$]*)\s*(?::|=)\s*(?:desktop|zcodeDesktop)(?:\.[A-Za-z_$][\w$]*)?\s*[,;]?\s*$/;
    for (const file of rendererFiles()) {
      readFileSync(file, 'utf8').split('\n').forEach((line) => {
        const trimmed = line.trim();
        if (trimmed.startsWith('*') || trimmed.startsWith('//') || trimmed.startsWith('/*')) return;
        if (alias.test(line)) offenders.push(`${rel(file)}  ${trimmed}`);
      });
    }
    expect(offenders).toEqual(['src/App.tsx  editor: desktop.editor,']);
  });

  it('records the bridge leaves no renderer module references (50 today)', () => {
    /*
     * These handler+bridge pairs are fully wired but have no caller in `src/`
     * (outside tests). The audit treats this as a recorded snapshot: the list
     * going down means dead surface was removed, the list going up means a new
     * channel was added without a consumer. Either way, update this list and
     * audit-notes/ui/ipc-channel-audit.md together.
     */
    const unreferenced = invokeLeaves
      .filter((leaf) => !usage.has(leaf.path))
      .map((leaf) => leaf.path)
      .sort();

    expect(unreferenced).toEqual([
      'agent.stopSession',
      'automation.get',
      'backgroundBrowser.close',
      'backgroundBrowser.status',
      'bookmarks.annotate',
      'bookmarks.move',
      'checkpoints.create',
      'checkpoints.delete',
      'checkpoints.diff',
      'checkpoints.list',
      'checkpoints.restore',
      'commands.delete',
      'commands.list',
      'commands.save',
      'composerDraft.flush',
      'editor.saveFile',
      'fileSearch.search',
      'files.inspect',
      'fim.complete',
      'fim.configure',
      'fs.readImageDataUrl',
      'git.deleteBranch',
      'git.diff',
      'git.log',
      'git.worktrees',
      'gitSuggest.suggestCommitMessage',
      'media.prepare',
      'nav.readSymbolContext',
      'nav.symbols',
      'notes.clear',
      'notes.summary',
      'preview.canNavigate',
      'quality.history',
      'quality.listTools',
      'resources.sample',
      'sessions.export',
      'settingsIntegrations.connections.list',
      'settingsIntegrations.environments.list',
      'settingsPortability.exportBundle',
      'settingsPortability.importBundle',
      'subagents.remove',
      'system.info',
      'tags.toggle',
      'usage.cachePrediction',
      'usage.exportCsv',
      'usage.hourly',
      'usage.records',
      'window.close',
      'window.minimize',
      'window.toggleMaximize',
      'workspace.setRoot',
    ]);
  });
});
