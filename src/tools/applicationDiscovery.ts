/**
 * Read-only discovery for local desktop software.
 *
 * A model should not guess whether an application is a native process,
 * Electron app, CLI, or only a web surface. This tool gathers the cheap local
 * evidence first; the agent can then choose the narrowest control route and
 * use web_search/fetch_url only when the machine has no useful clue.
 */

import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import type { ToolDefinition, ToolResult } from './types.js';

const execFileAsync = promisify(execFile);

export type DiscoveredProcess = {
  pid: number;
  name: string;
  title: string;
  path?: string;
};

export type DiscoveredCommand = {
  name: string;
  path: string;
  commandType?: string;
};

export type DiscoveredShortcut = {
  name: string;
  path: string;
  targetPath?: string;
};

export type DiscoveredRegistryApp = {
  name: string;
  path: string;
  source: string;
};

export type DiscoveredExecutable = {
  path: string;
  source: string;
};

export type DiscoveredProjectEntry = {
  root: string;
  packageJson: string;
  entry?: string;
  kind: 'electron' | 'node';
};

export type ApplicationDiscoveryPayload = {
  target: string;
  platform: string;
  processes: DiscoveredProcess[];
  commands: DiscoveredCommand[];
  shortcuts: DiscoveredShortcut[];
  registryApps: DiscoveredRegistryApp[];
  candidateExecutables: DiscoveredExecutable[];
  projectEntries: DiscoveredProjectEntry[];
  hasWindow: boolean;
  localEvidence: boolean;
  researchRequired: boolean;
};

export const APPLICATION_DISCOVERY_TOOL_NAME = 'discover_application';

export const discoverApplicationTool: ToolDefinition<{ target: string }> = {
  name: APPLICATION_DISCOVERY_TOOL_NAME,
  description: 'Read-only local discovery for an application or software target. Checks matching Windows processes, window titles, executable paths, and PATH commands without launching, focusing, clicking, typing, or changing files. Use before controlling an unfamiliar desktop application; if no local evidence is found, research official usage with web_search/fetch_url before attempting a route.',
  inputHint: '{ "target": "Excel" }',
  inputSchema: {
    type: 'object',
    properties: { target: { type: 'string', minLength: 1, maxLength: 160 } },
    required: ['target'],
    additionalProperties: false,
  },
  risk: 'read',
  parallelSafe: false,
  validate(input) {
    if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('expected an object');
    const target = (input as Record<string, unknown>).target;
    if (typeof target !== 'string' || !target.trim()) throw new Error('target is required');
    if (target.trim().length > 160) throw new Error('target must be at most 160 characters');
    for (const character of target) {
      if (character.codePointAt(0)! < 0x20) throw new Error('target contains control characters');
    }
    return { target: target.trim() };
  },
  async execute(input): Promise<ToolResult> {
    if (process.platform !== 'win32') {
      return {
        ok: true,
        output: `Local application discovery is unavailable on ${process.platform}; use the platform's process/desktop tools or web research.`,
        data: {
          target: input.target,
          platform: process.platform,
          processes: [],
          commands: [],
          shortcuts: [],
          registryApps: [],
          candidateExecutables: [],
          projectEntries: [],
          hasWindow: false,
          localEvidence: false,
          researchRequired: true,
        } satisfies ApplicationDiscoveryPayload,
      };
    }

    try {
      const encoded = Buffer.from(input.target, 'utf8').toString('base64');
      const script = [
        `$needle = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${encoded}')).Trim()`,
        `$commandNeedle = (($needle -split '[\\\\/ .]') | Where-Object { $_ } | Select-Object -Last 1)`,
        `$processes = @(Get-Process -ErrorAction SilentlyContinue | ForEach-Object {`,
        `  $name = [string]$_.ProcessName`,
        `  $title = [string]$_.MainWindowTitle`,
        `  $path = ''`,
        `  try { $path = [string]$_.Path } catch {}`,
        `  $haystack = ($name + '|' + $title + '|' + $path)`,
        `  if ($haystack.IndexOf($needle, [StringComparison]::OrdinalIgnoreCase) -ge 0) {`,
        `    [PSCustomObject]@{ pid = [int]$_.Id; name = $name; title = $title; path = $(if ($path) { $path } else { $null }) }`,
        `  }`,
        `})`,
        `$commands = @()` ,
        `if ($commandNeedle) {`,
        `  $commands = @(Get-Command -Name $commandNeedle -All -ErrorAction SilentlyContinue | ForEach-Object {`,
        `    [PSCustomObject]@{ name = [string]$_.Name; path = [string]$_.Source; commandType = [string]$_.CommandType }`,
        `  })`,
        `}`,
        `$shortcuts = @()` ,
        `$shortcutRoots = @(`,
        `  (Join-Path $env:APPDATA 'Microsoft\\Windows\\Start Menu\\Programs'),`,
        `  (Join-Path $env:ProgramData 'Microsoft\\Windows\\Start Menu\\Programs')`,
        `) | Where-Object { $_ -and (Test-Path -LiteralPath $_) }`,
        `try {`,
        `  $shell = New-Object -ComObject WScript.Shell`,
        `  foreach ($root in $shortcutRoots) {`,
        `    Get-ChildItem -LiteralPath $root -Filter '*.lnk' -File -Recurse -ErrorAction SilentlyContinue | Select-Object -First 3000 | ForEach-Object {`,
        `      try {`,
        `        $link = $shell.CreateShortcut($_.FullName)`,
        `        $targetPath = [string]$link.TargetPath`,
        `        $haystack = ($_.BaseName + '|' + $targetPath)`,
        `        if ($haystack.IndexOf($needle, [StringComparison]::OrdinalIgnoreCase) -ge 0) {`,
        `          $shortcuts += [PSCustomObject]@{ name = [string]$_.BaseName; path = [string]$_.FullName; targetPath = $(if ($targetPath) { $targetPath } else { $null }) }`,
        `        }`,
        `      } catch {}`,
        `    }`,
        `  }`,
        `} catch {}`,
        `$registryApps = @()` ,
        `$registryRoots = @(`,
        `  'Registry::HKEY_CURRENT_USER\\Software\\Microsoft\\Windows\\CurrentVersion\\App Paths',`,
        `  'Registry::HKEY_LOCAL_MACHINE\\Software\\Microsoft\\Windows\\CurrentVersion\\App Paths',`,
        `  'Registry::HKEY_LOCAL_MACHINE\\Software\\WOW6432Node\\Microsoft\\Windows\\CurrentVersion\\App Paths'`,
        `)`,
        `foreach ($registryRoot in $registryRoots) {`,
        `  try {`,
        `    Get-ChildItem -LiteralPath $registryRoot -ErrorAction SilentlyContinue | ForEach-Object {`,
        `      $name = [string]$_.PSChildName`,
        `      $path = [string]$_.GetValue('')`,
        `      if (($name + '|' + $path).IndexOf($needle, [StringComparison]::OrdinalIgnoreCase) -ge 0 -and $path) {`,
        `        $registryApps += [PSCustomObject]@{ name = $name; path = $path; source = $registryRoot }`,
        `      }`,
        `    }`,
        `  } catch {}`,
        `}`,
        `$candidateExecutables = @()` ,
        `$candidateRoots = @($env:LOCALAPPDATA, (Join-Path $env:LOCALAPPDATA 'Programs'), $env:ProgramFiles, \${env:ProgramFiles(x86)}) | Where-Object { $_ -and (Test-Path -LiteralPath $_) } | Select-Object -Unique`,
        `foreach ($root in $candidateRoots) {`,
        `  try {`,
        `    Get-ChildItem -LiteralPath $root -Filter '*.exe' -File -Recurse -ErrorAction SilentlyContinue | Where-Object { $_.Name.IndexOf($needle, [StringComparison]::OrdinalIgnoreCase) -ge 0 -or $_.FullName.IndexOf($needle, [StringComparison]::OrdinalIgnoreCase) -ge 0 } | Select-Object -First 20 | ForEach-Object {`,
        `      $candidateExecutables += [PSCustomObject]@{ path = [string]$_.FullName; source = $root }`,
        `    }`,
        `  } catch {}`,
        `}`,
        `$projectEntries = @()` ,
        `try {`,
        `  $candidateProjectRoots = @($needle) | Where-Object { Test-Path -LiteralPath $_ -PathType Container }`,
        `  foreach ($projectRoot in $candidateProjectRoots) {`,
        `    Get-ChildItem -LiteralPath $projectRoot -Filter 'package.json' -File -Recurse -Depth 2 -ErrorAction SilentlyContinue | Select-Object -First 20 | ForEach-Object {`,
        `      try {`,
        `        $package = Get-Content -LiteralPath $_.FullName -Raw | ConvertFrom-Json`,
        `        $main = [string]$package.main`,
        `        $type = if ($package.dependencies.electron -or $package.devDependencies.electron) { 'electron' } else { 'node' }`,
        `        if ($type -eq 'electron' -or $main) {`,
        `          $projectEntries += [PSCustomObject]@{ root = [string]$_.DirectoryName; packageJson = [string]$_.FullName; entry = $(if ($main) { $main } else { $null }); kind = $type }`,
        `        }`,
        `      } catch {}`,
        `    }`,
        `  }`,
        `} catch {}`,
        `$payload = [PSCustomObject]@{ target = $needle; platform = 'win32'; processes = $processes; commands = $commands; shortcuts = $shortcuts; registryApps = $registryApps; candidateExecutables = $candidateExecutables; projectEntries = $projectEntries }`,
        `$payload | ConvertTo-Json -Compress -Depth 5`,
      ].join('\n');
      const result = await execFileAsync('powershell.exe', [
        '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', script,
      ], { windowsHide: true, timeout: 20_000, maxBuffer: 512 * 1024 });
      const raw = result.stdout.trim();
      const payload = parseApplicationDiscoveryPayload(raw, input.target);
      const output = formatApplicationDiscovery(payload);
      return { ok: true, output, data: payload };
    } catch (error) {
      const record = error && typeof error === 'object' ? error as { message?: unknown; stderr?: unknown; code?: unknown } : undefined;
      const detail = [
        typeof record?.stderr === 'string' && record.stderr.trim() ? record.stderr.trim() : undefined,
        typeof record?.message === 'string' ? record.message : String(error),
        record?.code !== undefined ? `code=${String(record.code)}` : undefined,
      ].filter(Boolean).join(' | ');
      return {
        ok: false,
        output: `discover_application failed for "${input.target}": ${detail.slice(0, 500)}`,
        outcome: 'failed',
      };
    }
  },
};

export function parseApplicationDiscoveryPayload(raw: string, fallbackTarget: string): ApplicationDiscoveryPayload {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    parsed = {};
  }
  const record = isRecord(parsed) ? parsed : {};
  const processes = Array.isArray(record.processes)
    ? record.processes.map(normalizeProcess).filter((item): item is DiscoveredProcess => item !== undefined)
    : [];
  const commands = Array.isArray(record.commands)
    ? record.commands.map(normalizeCommand).filter((item): item is DiscoveredCommand => item !== undefined)
    : [];
  const shortcuts = Array.isArray(record.shortcuts)
    ? record.shortcuts.map(normalizeShortcut).filter((item): item is DiscoveredShortcut => item !== undefined)
    : [];
  const registryApps = Array.isArray(record.registryApps)
    ? record.registryApps.map(normalizeRegistryApp).filter((item): item is DiscoveredRegistryApp => item !== undefined)
    : [];
  const candidateExecutables = Array.isArray(record.candidateExecutables)
    ? record.candidateExecutables.map(normalizeExecutable).filter((item): item is DiscoveredExecutable => item !== undefined)
    : [];
  const projectEntries = Array.isArray(record.projectEntries)
    ? record.projectEntries.map(normalizeProjectEntry).filter((item): item is DiscoveredProjectEntry => item !== undefined)
    : [];
  const target = typeof record.target === 'string' && record.target.trim() ? record.target.trim() : fallbackTarget;
  const hasWindow = processes.some((process) => process.title.trim().length > 0);
  const localEvidence = processes.length > 0 || commands.length > 0 || shortcuts.length > 0 || registryApps.length > 0 || candidateExecutables.length > 0 || projectEntries.length > 0;
  return {
    target,
    platform: typeof record.platform === 'string' ? record.platform : process.platform,
    processes,
    commands,
    shortcuts,
    registryApps,
    candidateExecutables,
    projectEntries,
    hasWindow,
    localEvidence,
    researchRequired: !localEvidence,
  };
}

export function formatApplicationDiscovery(payload: ApplicationDiscoveryPayload): string {
  const lines = [
    `[DISCOVER] target=${payload.target}`,
    `localEvidence=${payload.localEvidence ? 'found' : 'none'}; window=${payload.hasWindow ? 'found' : 'none'}; researchRequired=${payload.researchRequired ? 'yes' : 'no'}`,
  ];
  if (payload.processes.length > 0) {
    lines.push('processes:');
    for (const process of payload.processes.slice(0, 12)) {
      lines.push(`- pid=${process.pid} name=${process.name}${process.title ? ` title=${process.title}` : ''}${process.path ? ` path=${process.path}` : ''}`);
    }
  }
  if (payload.commands.length > 0) {
    lines.push('commands:');
    for (const command of payload.commands.slice(0, 12)) lines.push(`- ${command.name} -> ${command.path}${command.commandType ? ` (${command.commandType})` : ''}`);
  }
  if (payload.shortcuts.length > 0) {
    lines.push('shortcuts:');
    for (const shortcut of payload.shortcuts.slice(0, 8)) lines.push(`- ${shortcut.name} -> ${shortcut.path}${shortcut.targetPath ? ` => ${shortcut.targetPath}` : ''}`);
  }
  if (payload.registryApps.length > 0) {
    lines.push('registry app paths:');
    for (const app of payload.registryApps.slice(0, 8)) lines.push(`- ${app.name} -> ${app.path}`);
  }
  if (payload.candidateExecutables.length > 0) {
    lines.push('candidate executables:');
    for (const executable of payload.candidateExecutables.slice(0, 8)) lines.push(`- ${executable.path} (${executable.source})`);
  }
  if (payload.projectEntries.length > 0) {
    lines.push('project entries:');
    for (const entry of payload.projectEntries.slice(0, 8)) lines.push(`- ${entry.kind} ${entry.root}${entry.entry ? ` -> ${entry.entry}` : ''}`);
  }
  if (payload.hasWindow) {
    lines.push('route: use computer_list_windows/computer_elements or computer_window_shot, then one action and a fresh observation.');
  } else if (payload.commands.length > 0 || payload.registryApps.length > 0 || payload.candidateExecutables.length > 0 || payload.projectEntries.length > 0) {
    lines.push('route: prefer the discovered CLI or executable/project entry through the narrowest supported route; verify its state with a read-only command or a matching window.');
  } else {
    lines.push('route: no local evidence; call web_search for official documentation, then fetch_url a selected source before choosing a control route.');
  }
  return lines.join('\n');
}

function normalizeProcess(value: unknown): DiscoveredProcess | undefined {
  if (!isRecord(value)) return undefined;
  const pid = Number(value.pid);
  const name = typeof value.name === 'string' ? value.name : '';
  const title = typeof value.title === 'string' ? value.title : '';
  if (!Number.isSafeInteger(pid) || pid <= 0 || !name) return undefined;
  const path = typeof value.path === 'string' && value.path ? value.path : undefined;
  return { pid, name, title, ...(path ? { path } : {}) };
}

function normalizeCommand(value: unknown): DiscoveredCommand | undefined {
  if (!isRecord(value)) return undefined;
  const name = typeof value.name === 'string' ? value.name : '';
  const path = typeof value.path === 'string' ? value.path : '';
  if (!name || !path) return undefined;
  const commandType = typeof value.commandType === 'string' && value.commandType ? value.commandType : undefined;
  return { name, path, ...(commandType ? { commandType } : {}) };
}

function normalizeShortcut(value: unknown): DiscoveredShortcut | undefined {
  if (!isRecord(value)) return undefined;
  const name = typeof value.name === 'string' ? value.name : '';
  const path = typeof value.path === 'string' ? value.path : '';
  if (!name || !path) return undefined;
  const targetPath = typeof value.targetPath === 'string' && value.targetPath ? value.targetPath : undefined;
  return { name, path, ...(targetPath ? { targetPath } : {}) };
}

function normalizeRegistryApp(value: unknown): DiscoveredRegistryApp | undefined {
  if (!isRecord(value)) return undefined;
  const name = typeof value.name === 'string' ? value.name : '';
  const path = typeof value.path === 'string' ? value.path : '';
  const source = typeof value.source === 'string' ? value.source : '';
  if (!name || !path || !source) return undefined;
  return { name, path, source };
}

function normalizeExecutable(value: unknown): DiscoveredExecutable | undefined {
  if (!isRecord(value)) return undefined;
  const path = typeof value.path === 'string' ? value.path : '';
  const source = typeof value.source === 'string' ? value.source : '';
  if (!path || !source) return undefined;
  return { path, source };
}

function normalizeProjectEntry(value: unknown): DiscoveredProjectEntry | undefined {
  if (!isRecord(value)) return undefined;
  const root = typeof value.root === 'string' ? value.root : '';
  const packageJson = typeof value.packageJson === 'string' ? value.packageJson : '';
  const entry = typeof value.entry === 'string' && value.entry ? value.entry : undefined;
  const kind = value.kind === 'electron' || value.kind === 'node' ? value.kind : undefined;
  if (!root || !packageJson || !kind) return undefined;
  return { root, packageJson, ...(entry ? { entry } : {}), kind };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}
