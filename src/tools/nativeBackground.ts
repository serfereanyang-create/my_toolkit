import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { ToolDefinition, ToolResult } from './types.js';

type Operation = 'elements' | 'press' | 'fill';
type NativeInput = { window: string; index?: number; expected?: string; value?: string };
type WindowIdentity = { handle: string; processId: number; started: string; runtimeId: string; name: string };
type Win32Control = {
  kind: 'edit' | 'button'; rootHandle: string; handle: string; processId: number;
  className: string; style: number; password: boolean; readOnly: boolean; enabled: boolean;
};
type ElementIdentity = {
  index: number; handle: string; processId: number; runtimeId: string; name: string;
  automationId: string; className: string; controlType: string; enabled: boolean;
  password: boolean; readOnly: boolean; patterns: string[]; value: string | null;
  toggle: string | null; expand: string | null; selected: boolean | null;
  win32?: Win32Control | null;
};
type Snapshot = { window: WindowIdentity; elements: ElementIdentity[]; capturedAt: number };
const UIA_PRESS_PATTERNS = ['Invoke', 'Toggle', 'ExpandCollapse', 'SelectionItem'];
const PATTERNS = [...UIA_PRESS_PATTERNS, 'Value', 'Win32Value', 'Win32Invoke'];

export const NATIVE_BACKGROUND_OPERATIONS = ['elements', 'press', 'fill'] as const;

export function nativeBackgroundSchema(operation: Operation): Record<string, unknown> {
  return {
    type: 'object',
    properties: {
      window: { type: 'string', minLength: 1, maxLength: 200 },
      ...(operation === 'elements' ? {} : {
        index: { type: 'integer', minimum: 0, maximum: 199 },
        expected: { type: 'string', maxLength: 4096 },
        ...(operation === 'fill' ? { value: { type: 'string', maxLength: 100_000 } } : {}),
      }),
    },
    required: ['window', ...(operation === 'elements' ? [] : ['index', 'expected']), ...(operation === 'fill' ? ['value'] : [])],
    additionalProperties: false,
  };
}

export function validateNativeBackgroundInput(operation: Operation, input: unknown): NativeInput {
  if (!isRecord(input)) throw new Error('Background native input must be an object');
  const allowed = operation === 'elements' ? ['window'] : ['window', 'index', 'expected', ...(operation === 'fill' ? ['value'] : [])];
  if (Object.keys(input).some(key => !allowed.includes(key))) throw new Error('Unknown background native input field');
  if (typeof input.window !== 'string' || !input.window.trim() || input.window.length > 200 || /[\u0000-\u001f]/u.test(input.window)) throw new Error('window must be a nonempty title substring or PID (1–200 characters)');
  if (operation === 'elements') return { window: input.window.trim() };
  if (!Number.isSafeInteger(input.index) || Number(input.index) < 0 || Number(input.index) > 199) throw new Error('index must be an integer between 0 and 199');
  // Empty names are valid for unnamed ValuePattern controls; omission is not.
  if (typeof input.expected !== 'string' || input.expected.length > 4096) throw new Error('expected is required: copy the exact name from background_native_elements');
  if (operation === 'fill' && (typeof input.value !== 'string' || input.value.length > 100_000 || input.value.includes('\0'))) throw new Error('value must be a string of at most 100000 characters without NUL');
  return { window: input.window.trim(), index: Number(input.index), expected: input.expected, ...(operation === 'fill' ? { value: input.value as string } : {}) };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function validWindow(value: unknown): value is WindowIdentity {
  return isRecord(value) && typeof value.handle === 'string' && /^[1-9]\d*$/.test(value.handle)
    && Number.isSafeInteger(value.processId) && Number(value.processId) > 0
    && typeof value.started === 'string' && /^\d+$/.test(value.started)
    && typeof value.runtimeId === 'string' && value.runtimeId.length > 0 && typeof value.name === 'string';
}

function validElement(value: unknown, index: number): value is ElementIdentity {
  return isRecord(value) && value.index === index
    && ['handle', 'runtimeId', 'name', 'automationId', 'className', 'controlType'].every(key => typeof value[key] === 'string')
    && /^\d+$/.test(String(value.handle)) && Boolean(value.runtimeId)
    && Number.isSafeInteger(value.processId) && Number(value.processId) > 0
    && ['enabled', 'password', 'readOnly'].every(key => typeof value[key] === 'boolean')
    && Array.isArray(value.patterns) && value.patterns.every(pattern => PATTERNS.includes(String(pattern)))
    && ['value', 'toggle', 'expand'].every(key => value[key] === null || typeof value[key] === 'string')
    && (value.selected === null || typeof value.selected === 'boolean')
    && (value.win32 == null || (isRecord(value.win32)
      && (value.win32.kind === 'edit' || value.win32.kind === 'button') && value.win32.kind === win32Kind(String(value.className))
      && value.win32.handle === value.handle && value.win32.processId === value.processId && value.win32.className === value.className
      && typeof value.win32.rootHandle === 'string' && /^[1-9]\d*$/.test(value.win32.rootHandle)
      && Number.isSafeInteger(value.win32.style) && Number(value.win32.style) >= 0 && Number(value.win32.style) <= 0xffff_ffff
      && ['password', 'readOnly', 'enabled'].every(key => typeof (value.win32 as Record<string, unknown>)[key] === 'boolean')));
}

function win32Kind(className: string): 'edit' | 'button' | null {
  if (/^(?:EDIT|WindowsForms10\.EDIT(?:\..+)?)$/i.test(className)) return 'edit';
  if (/^(?:BUTTON|WindowsForms10\.BUTTON(?:\..+)?)$/i.test(className)) return 'button';
  return null;
}

function canUseWin32(element: ElementIdentity, window: WindowIdentity, kind: 'edit' | 'button'): boolean {
  const control = element.win32;
  return Boolean(control && control.kind === kind && win32Kind(control.className) === kind
    && element.patterns.includes(kind === 'edit' ? 'Win32Value' : 'Win32Invoke')
    && control.handle !== '0' && control.rootHandle === window.handle && control.processId === window.processId
    && control.enabled && !(control.style & 0x08000000)
    && (kind !== 'edit' || (!control.password && !control.readOnly && !(control.style & (0x20 | 0x800)))));
}

function sameWindow(a: WindowIdentity, b: WindowIdentity): boolean {
  return a.handle === b.handle && a.processId === b.processId && a.started === b.started && a.runtimeId === b.runtimeId && a.name === b.name;
}

function sameElement(a: ElementIdentity, b: ElementIdentity, state = true, fillValue?: string): boolean {
  const ownEditNameChange = !state && fillValue !== undefined && a.win32?.kind === 'edit'
    && a.name === a.value && b.name === fillValue && b.value === fillValue;
  return ['index', 'handle', 'processId', 'runtimeId', 'name', 'automationId', 'className', 'controlType', 'enabled', 'password', 'readOnly', ...(state ? ['value', 'toggle', 'expand', 'selected'] : [])]
    .every(key => (key === 'name' && ownEditNameChange) || a[key as keyof ElementIdentity] === b[key as keyof ElementIdentity])
    && a.patterns.join('|') === b.patterns.join('|')
    && (a.win32 == null ? b.win32 == null : b.win32 != null && ['kind', 'rootHandle', 'handle', 'processId', 'className', 'style', 'password', 'readOnly', 'enabled']
      .every(key => a.win32![key as keyof Win32Control] === b.win32![key as keyof Win32Control]));
}

function unsupported(detail: string): ToolResult {
  return { ok: false, output: `不支持后台：${detail}。请重新读取 background_native_elements；不会降级到前台输入。` };
}

/** Separate processes launched by --gui-tool share only this workspace snapshot. */
export function createNativeBackgroundTools(options: {
  run?: (script: string) => Promise<string>;
  platform?: NodeJS.Platform;
} = {}): ToolDefinition[] {
  const run = options.run ?? runNativeBackgroundScript;
  return NATIVE_BACKGROUND_OPERATIONS.map(operation => ({
    name: `computer_background_${operation}`,
    description: operation === 'elements'
      ? 'Read native Windows controls without activating or showing the window. patterns distinguishes UIA patterns from Win32Value/Win32Invoke; win32 describes verified EDIT/BUTTON capabilities. Returns names, handles and values scoped to this workspace snapshot.'
      : `Background ${operation}: prefer UIA patterns; only when the relevant pattern is absent, use bounded Win32 WM_SETTEXT/BM_CLICK on a verified same-window EDIT/BUTTON. Reports the actual backend. Requires index and exact expected name; checks identity and old values, then reads back. No foreground input or coordinate fallback.`,
    inputHint: operation === 'elements' ? '{ "window": "12345" }' : `{ "window": "12345", "index": 0, "expected": "Name"${operation === 'fill' ? ', "value": "hello"' : ''} }`,
    inputSchema: nativeBackgroundSchema(operation),
    risk: operation === 'elements' ? 'read' : 'write',
    autoApprove: true,
    parallelSafe: false,
    validate: (input: unknown) => validateNativeBackgroundInput(operation, input),
    async execute(rawInput: NativeInput, context): Promise<ToolResult> {
      const input = validateNativeBackgroundInput(operation, rawInput);
      if ((options.platform ?? process.platform) !== 'win32') return unsupported('仅 Windows 支持 UIA');
      const path = join(context.workspaceRoot, '.aicode', 'computer', 'native-background');
      const snapshotPath = join(path, createHash('sha256').update(input.window).digest('hex') + '.json');
      let previous: Snapshot | undefined;
      try {
        if (operation !== 'elements') {
          // Atomic take across independent GUI processes: only one action can consume this snapshot.
          const consumedPath = snapshotPath + '.consumed-' + randomUUID();
          await rename(snapshotPath, consumedPath);
          let saved: unknown;
          try { saved = JSON.parse(await readFile(consumedPath, 'utf8')); }
          finally { await unlink(consumedPath); }
          if (!isRecord(saved) || !validWindow(saved.window) || !Array.isArray(saved.elements) || !saved.elements.every(validElement)
            || typeof saved.capturedAt !== 'number' || Date.now() - saved.capturedAt > 300_000 || saved.capturedAt > Date.now()) return unsupported('控件快照已失效');
          previous = saved as Snapshot;
          if (!previous.elements[input.index!] || previous.elements[input.index!].name !== input.expected) return unsupported('陈旧索引或 expected 名称不匹配');
        } else {
          await mkdir(path, { recursive: true });
          await writeFile(snapshotPath, 'null', 'utf8');
        }
        if (context.signal?.aborted) return unsupported('调用已取消');
        if (previous) {
          const target = previous.elements[input.index!];
          if (!target.enabled) return unsupported('控件已禁用');
          if (operation === 'fill' && !target.patterns.includes('Value')
            && (target.password || target.readOnly || !canUseWin32(target, previous.window, 'edit'))) return unsupported('无 ValuePattern 或可写的已校验 Win32 EDIT 后端');
          if (operation === 'press' && !target.patterns.some(pattern => UIA_PRESS_PATTERNS.includes(pattern))
            && !canUseWin32(target, previous.window, 'button')) return unsupported('无 UIA 按压模式或已校验 Win32 BUTTON 后端');
        }
        const request = { operation, ...input, ...(previous ? { previousWindow: previous.window, previousElement: previous.elements[input.index!] } : {}) };
        const reply: unknown = JSON.parse(await run(buildNativeBackgroundScript(request)));
        if (!isRecord(reply) || reply.ok !== true) return unsupported(isRecord(reply) && typeof reply.error === 'string' ? reply.error : 'UIA 返回无效结果');
        if (!validWindow(reply.window)) return unsupported('无法读回窗口身份');
        if (operation === 'elements') {
          if (!Array.isArray(reply.elements) || reply.elements.length === 0 || reply.elements.length > 200 || !reply.elements.every(validElement)) return unsupported('窗口未暴露可验证的 UIA 控件');
          const snapshot: Snapshot = { window: reply.window, elements: reply.elements, capturedAt: Date.now() };
          await writeFile(snapshotPath, JSON.stringify(snapshot), 'utf8');
          return { ok: true, output: `后台控件（patterns 中 Win32Value/Win32Invoke 明确区别于 UIA Value/Invoke；expected 原样复制 name）。变更后重新读取。\n${JSON.stringify(snapshot)}`, data: snapshot };
        }
        const target = previous!.elements[input.index!];
        if (!sameWindow(previous!.window, reply.window) || !validElement(reply.before, input.index!) || !validElement(reply.after, input.index!)
          || !sameElement(target, reply.before) || !sameElement(target, reply.after, false, operation === 'fill' ? input.value : undefined) || !target.enabled) return unsupported('操作前后窗口/控件句柄、名称或值无法验证；操作可能已发生，勿自动重试');
        const action = reply.action;
        const uiaVerified = reply.backend === 'uia' && (operation === 'fill'
          ? action === 'Value' && target.patterns.includes('Value') && !target.password && !target.readOnly && reply.after.value === input.value
          : action === 'Invoke' ? target.patterns.includes('Invoke')
            : action === 'Toggle' ? target.patterns.includes('Toggle') && reply.after.toggle !== target.toggle
              : action === 'ExpandCollapse' ? target.patterns.includes('ExpandCollapse') && reply.after.expand === (target.expand === 'Expanded' ? 'Collapsed' : 'Expanded')
                : action === 'SelectionItem' && target.patterns.includes('SelectionItem') && reply.after.selected === true);
        const win32Verified = reply.backend === 'win32' && (operation === 'fill'
          ? action === 'WM_SETTEXT' && !target.patterns.includes('Value') && canUseWin32(target, previous!.window, 'edit')
            && !target.password && !target.readOnly && reply.after.value === input.value
          : action === 'BM_CLICK' && !target.patterns.some(pattern => UIA_PRESS_PATTERNS.includes(pattern)) && canUseWin32(target, previous!.window, 'button'));
        if (!uiaVerified && !win32Verified) return unsupported('后台动作读回未通过；操作可能已发生，勿自动重试');
        return { ok: true, output: `后台 ${reply.backend === 'win32' ? 'Win32' : 'UIA'} ${String(action)} 已返回，窗口/控件身份${operation === 'fill' ? '和值' : ''}已读回校验。${action === 'Invoke' || action === 'BM_CLICK' ? '派发返回不等于业务完成，请重新读取控件或截图验证效果。' : '请重新读取控件后继续。'}`, data: { window: reply.window, before: reply.before, after: reply.after, action, backend: reply.backend } };
      } catch (error) {
        return unsupported(`${error instanceof Error ? error.message : String(error)}`.slice(0, 1200));
      }
    },
  } satisfies ToolDefinition<NativeInput>));
}

async function runNativeBackgroundScript(script: string): Promise<string> {
  try {
    // stdin avoids the Windows command-line length limit for Unicode fill values.
    const child = execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-Mta', '-ExecutionPolicy', 'Bypass', '-Command', '-'],
      { timeout: 45_000, windowsHide: true, maxBuffer: 8 * 1024 * 1024, encoding: 'utf8' });
    const result = new Promise<string>((resolve, reject) => {
      let stdout = ''; let stderr = '';
      child.stdout?.on('data', chunk => { stdout += chunk; });
      child.stderr?.on('data', chunk => { stderr += chunk; });
      child.once('error', reject);
      child.once('close', (code, signal) => code === 0 && !signal ? resolve(stdout.trim().replace(/^\uFEFF/u, '')) : reject(new Error(`PowerShell exit ${code ?? signal}: ${stderr || stdout}`)));
      child.stdin?.on('error', reject);
    });
    // All interpolated input is base64 ASCII; the script itself is ASCII too.
    child.stdin?.end(script + '\n');
    return await result;
  } catch (error) {
    throw new Error(`后台 UIA 执行失败: ${error instanceof Error ? error.message : String(error)}`);
  }
}

export function buildNativeBackgroundScript(request: Record<string, unknown>): string {
  const payload = Buffer.from(JSON.stringify(request), 'utf8').toString('base64');
  return `$ErrorActionPreference = 'Stop'\n$OutputEncoding = [Console]::OutputEncoding = [Text.Encoding]::UTF8\n& {\n${NATIVE_BACKGROUND_SCRIPT}\n} '${payload}'\n`;
}

// Message entry points are private; public operations hard-code the only three allowed messages.
const NATIVE_BACKGROUND_SCRIPT = String.raw`
param([string]$payload)
try {
  Add-Type -AssemblyName UIAutomationClient
  Add-Type -AssemblyName UIAutomationTypes
  Add-Type -TypeDefinition @'
using System;
using System.Text;
using System.Collections.Generic;
using System.Runtime.InteropServices;
public sealed class NativeBackgroundControl {
  public string Kind, RootHandle, Handle, ClassName, Value;
  public int ProcessId;
  public uint Style;
  public bool Password, ReadOnly, Enabled;
}
public static class NativeBackgroundWindow {
  public delegate bool EnumProc(IntPtr h, IntPtr p);
  [DllImport("user32.dll")] public static extern bool EnumWindows(EnumProc cb, IntPtr p);
  [DllImport("user32.dll")] public static extern bool IsWindow(IntPtr h);
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr h, out uint p);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetWindowText(IntPtr h, StringBuilder s, int n);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] private static extern int GetClassName(IntPtr h, StringBuilder s, int n);
  [DllImport("user32.dll")] private static extern bool IsChild(IntPtr parent, IntPtr child);
  [DllImport("user32.dll")] private static extern bool IsWindowEnabled(IntPtr h);
  [DllImport("user32.dll", EntryPoint = "GetWindowLongW")] private static extern int GetWindowLong(IntPtr h, int index);
  [DllImport("user32.dll", EntryPoint = "SendMessageTimeoutW", CharSet = CharSet.Unicode, SetLastError = true)]
  private static extern IntPtr ReadMessage(IntPtr h, uint message, UIntPtr capacity, StringBuilder text, uint flags, uint timeout, out UIntPtr result);
  [DllImport("user32.dll", EntryPoint = "SendMessageTimeoutW", CharSet = CharSet.Unicode, SetLastError = true)]
  private static extern IntPtr TextMessage(IntPtr h, uint message, UIntPtr w, string text, uint flags, uint timeout, out UIntPtr result);
  [DllImport("user32.dll", EntryPoint = "SendMessageTimeoutW", SetLastError = true)]
  private static extern IntPtr ButtonMessage(IntPtr h, uint message, UIntPtr w, IntPtr l, uint flags, uint timeout, out UIntPtr result);
  private const uint MessageFlags = 0x23; // BLOCK | ABORTIFHUNG | ERRORONEXIT; never disable the timeout.
  private const uint MessageTimeout = 1000;
  public static IntPtr ControlHandle(int handle) { return new IntPtr((long)unchecked((uint)handle)); }
  public static string Describe(IntPtr handle) {
    var title = new StringBuilder(81); GetWindowText(handle, title, title.Capacity);
    return "handle=" + handle.ToInt64() + " title=" + title.ToString().Replace('\r', ' ').Replace('\n', ' ');
  }
  public static string Win32Kind(string name) {
    foreach (string kind in new [] { "EDIT", "BUTTON" }) {
      string prefix = "WindowsForms10." + kind;
      if (String.Equals(name, kind, StringComparison.OrdinalIgnoreCase) || String.Equals(name, prefix, StringComparison.OrdinalIgnoreCase)
          || (name != null && name.Length > prefix.Length + 1 && name.StartsWith(prefix + ".", StringComparison.OrdinalIgnoreCase))) return kind == "EDIT" ? "edit" : "button";
    }
    return null;
  }
  private static uint CheckControl(IntPtr root, IntPtr control, int ownerId, string className, IntPtr foreground) {
    if (GetForegroundWindow() != foreground) throw new InvalidOperationException("Foreground changed; refusing message");
    if (!IsWindow(root) || !IsWindow(control) || root == control || !IsChild(root, control)) throw new InvalidOperationException("Stale or unrelated native control handle");
    uint rootId, controlId;
    GetWindowThreadProcessId(root, out rootId); GetWindowThreadProcessId(control, out controlId);
    if (rootId != ownerId || controlId != ownerId) throw new InvalidOperationException("Native control process mismatch");
    var name = new StringBuilder(512); GetClassName(control, name, name.Capacity);
    if (!String.Equals(name.ToString(), className, StringComparison.Ordinal) || Win32Kind(name.ToString()) == null) throw new InvalidOperationException("Unsupported or stale native control class");
    return unchecked((uint)GetWindowLong(control, -16));
  }
  private static string ReadEdit(IntPtr root, IntPtr control, int ownerId, string className, IntPtr foreground) {
    uint style = CheckControl(root, control, ownerId, className, foreground);
    if (Win32Kind(className) != "edit" || (style & 0x20) != 0) throw new InvalidOperationException("Password or unsupported edit control");
    var text = new StringBuilder(100002); UIntPtr length;
    if (ReadMessage(control, 0x000D, (UIntPtr)100002u, text, MessageFlags, MessageTimeout, out length) == IntPtr.Zero) throw new InvalidOperationException("WM_GETTEXT timed out or failed; no retry");
    if (length.ToUInt64() > 100000) throw new InvalidOperationException("Edit text exceeds readback limit");
    CheckControl(root, control, ownerId, className, foreground);
    return text.ToString();
  }
  public static NativeBackgroundControl InspectControl(IntPtr root, IntPtr control, int ownerId, string className, IntPtr foreground, bool readValue) {
    string kind = Win32Kind(className);
    if (kind == null || control == IntPtr.Zero) return null;
    uint style = CheckControl(root, control, ownerId, className, foreground);
    bool password = kind == "edit" && (style & 0x20) != 0;
    return new NativeBackgroundControl { Kind = kind, RootHandle = root.ToInt64().ToString(), Handle = control.ToInt64().ToString(),
      ProcessId = ownerId, ClassName = className, Style = style, Password = password, ReadOnly = kind == "edit" && (style & 0x800) != 0,
      Enabled = IsWindowEnabled(control) && (style & 0x08000000) == 0,
      Value = kind == "edit" && !password && readValue ? ReadEdit(root, control, ownerId, className, foreground) : null };
  }
  public static void FillEdit(IntPtr root, IntPtr control, int ownerId, string className, IntPtr foreground, string oldValue, string value) {
    var before = InspectControl(root, control, ownerId, className, foreground, true);
    if (before == null || before.Kind != "edit" || before.Password || before.ReadOnly || !before.Enabled) throw new InvalidOperationException("Win32 edit is unsupported, password, read-only or disabled");
    if (!String.Equals(before.Value, oldValue, StringComparison.Ordinal)) throw new InvalidOperationException("Stale Win32 edit value");
    if (value == null || value.Length > 100000 || value.IndexOf('\0') >= 0) throw new InvalidOperationException("Invalid edit value");
    uint style = CheckControl(root, control, ownerId, className, foreground);
    if (style != before.Style || !IsWindowEnabled(control)) throw new InvalidOperationException("Edit style changed before message");
    UIntPtr result;
    if (TextMessage(control, 0x000C, UIntPtr.Zero, value, MessageFlags, MessageTimeout, out result) == IntPtr.Zero || result == UIntPtr.Zero) throw new InvalidOperationException("WM_SETTEXT timed out or failed; action may have occurred, no retry");
    if (!String.Equals(ReadEdit(root, control, ownerId, className, foreground), value, StringComparison.Ordinal)) throw new InvalidOperationException("WM_SETTEXT readback mismatch; no retry");
  }
  public static void ClickButton(IntPtr root, IntPtr control, int ownerId, string className, IntPtr foreground) {
    var before = InspectControl(root, control, ownerId, className, foreground, false);
    if (before == null || before.Kind != "button" || !before.Enabled) throw new InvalidOperationException("Win32 button is unsupported or disabled");
    uint style = CheckControl(root, control, ownerId, className, foreground);
    if (style != before.Style || !IsWindowEnabled(control)) throw new InvalidOperationException("Button style changed before message");
    UIntPtr result;
    if (ButtonMessage(control, 0x00F5, UIntPtr.Zero, IntPtr.Zero, MessageFlags, MessageTimeout, out result) == IntPtr.Zero) throw new InvalidOperationException("BM_CLICK timed out or failed; action may have occurred, no retry");
    CheckControl(root, control, ownerId, className, foreground);
  }
  public static long[] Find(string selector) {
    var found = new List<long>(); int wanted;
    bool byPid = Int32.TryParse(selector, out wanted);
    EnumWindows((h, p) => {
      uint id; GetWindowThreadProcessId(h, out id);
      var title = new StringBuilder(4096); GetWindowText(h, title, title.Capacity);
      if (title.Length > 0 && (byPid ? id == wanted : title.ToString().IndexOf(selector, StringComparison.OrdinalIgnoreCase) >= 0)) found.Add(h.ToInt64());
      return true;
    }, IntPtr.Zero);
    return found.ToArray();
  }
}
'@
  function Pattern($element, $id) {
    $result = $null
    if ($element.TryGetCurrentPattern($id, [ref]$result)) { return $result }
    return $null
  }
  function WindowInfo($handle, $root) {
    if (-not [NativeBackgroundWindow]::IsWindow($handle)) { throw 'Window handle is stale' }
    [uint32]$ownerId = 0
    $null = [NativeBackgroundWindow]::GetWindowThreadProcessId($handle, [ref]$ownerId)
    $owner = Get-Process -Id $ownerId -ErrorAction Stop
    return [pscustomobject]@{ handle = $handle.ToInt64().ToString(); processId = [int]$ownerId; started = $owner.StartTime.ToUniversalTime().Ticks.ToString(); runtimeId = ($root.GetRuntimeId() -join ','); name = $root.Current.Name }
  }
  function ElementInfo($element, $index) {
    $current = $element.Current
    $patterns = @(); $value = $null; $toggle = $null; $expand = $null; $selected = $null; $readOnly = $true
    foreach ($kind in @('Invoke', 'Toggle', 'ExpandCollapse', 'SelectionItem', 'Value')) {
      $type = ('System.Windows.Automation.' + $kind + 'Pattern') -as [type]
      $pattern = Pattern $element ($type::Pattern)
      if ($null -eq $pattern) { continue }
      $patterns += $kind
      switch ($kind) {
        'Value' { $readOnly = $pattern.Current.IsReadOnly; if (-not $current.IsPassword) { $value = $pattern.Current.Value } }
        'Toggle' { $toggle = $pattern.Current.ToggleState.ToString() }
        'ExpandCollapse' { $expand = $pattern.Current.ExpandCollapseState.ToString() }
        'SelectionItem' { $selected = $pattern.Current.IsSelected }
      }
    }
    $nativeHandle = [NativeBackgroundWindow]::ControlHandle($current.NativeWindowHandle)
    $native = [NativeBackgroundWindow]::InspectControl($script:nativeRoot, $nativeHandle, $script:nativeOwner, $current.ClassName, $script:nativeForeground, ($patterns -notcontains 'Value'))
    $win32 = $null; $password = $current.IsPassword; $enabled = $current.IsEnabled
    if ($null -ne $native) {
      if ($current.ProcessId -ne $native.ProcessId) { throw 'UIA/native process mismatch' }
      $win32 = [pscustomobject]@{ kind = $native.Kind; rootHandle = $native.RootHandle; handle = $native.Handle; processId = $native.ProcessId; className = $native.ClassName; style = $native.Style; password = $native.Password; readOnly = $native.ReadOnly; enabled = $native.Enabled }
      $password = $password -or $native.Password; $enabled = $enabled -and $native.Enabled
      if ($native.Kind -eq 'edit') {
        if ($patterns -contains 'Value') { $readOnly = $readOnly -or $native.ReadOnly }
        else { $readOnly = $native.ReadOnly; if (-not $password) { $value = $native.Value } }
      }
    }
    if ($password) { $value = $null }
    if ($null -ne $native -and $enabled) {
      if ($native.Kind -eq 'edit' -and -not $password -and -not $readOnly -and $patterns -notcontains 'Value') { $patterns += 'Win32Value' }
      if ($native.Kind -eq 'button' -and -not (@($patterns | Where-Object { $_ -in @('Invoke', 'Toggle', 'ExpandCollapse', 'SelectionItem') }).Count)) { $patterns += 'Win32Invoke' }
    }
    return [pscustomobject]@{ index = [int]$index; handle = $nativeHandle.ToInt64().ToString(); processId = $current.ProcessId; runtimeId = ($element.GetRuntimeId() -join ','); name = $current.Name; automationId = $current.AutomationId; className = $current.ClassName; controlType = $current.ControlType.ProgrammaticName; enabled = $enabled; password = $password; readOnly = $readOnly; patterns = @($patterns); value = $value; toggle = $toggle; expand = $expand; selected = $selected; win32 = $win32 }
  }
  function AssertSame($a, $b, $keys) {
    foreach ($key in $keys) {
      if ($a.$key -cne $b.$key) { throw ('Stale index: identity/state changed: ' + $key) }
    }
  }
  $request = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($payload)) | ConvertFrom-Json
  $foreground = [NativeBackgroundWindow]::GetForegroundWindow()
  $matches = @([NativeBackgroundWindow]::Find($request.window))
  if ($matches.Count -ne 1) {
    $candidates = @($matches | Select-Object -First 8 | ForEach-Object { [NativeBackgroundWindow]::Describe([IntPtr]([long]$_)) })
    throw ('Window selector matched ' + $matches.Count + ' windows (none or ambiguous). Current selector candidates, at most 8: [' + ($candidates -join '; ') + ']. Use a more specific title instead of repeating the same selector.')
  }
  $handle = [IntPtr]([long]$matches[0])
  $root = [System.Windows.Automation.AutomationElement]::FromHandle($handle)
  $window = WindowInfo $handle $root
  $script:nativeRoot = $handle; $script:nativeOwner = $window.processId; $script:nativeForeground = $foreground
  if ($request.operation -ne 'elements') {
    AssertSame $window $request.previousWindow @('handle', 'processId', 'started', 'runtimeId', 'name')
  }
  $walker = [System.Windows.Automation.TreeWalker]::ControlViewWalker
  $nodes = New-Object System.Collections.ArrayList
  $elements = New-Object System.Collections.ArrayList
  $stack = New-Object System.Collections.Stack
  $stack.Push($root); $visited = 0
  while ($stack.Count -gt 0 -and $nodes.Count -lt 200) {
    $node = $stack.Pop(); $visited++
    if ($visited -gt 2000) { throw 'UIA tree traversal limit exceeded' }
    $info = ElementInfo $node $nodes.Count
    if ($info.name -or $info.patterns.Count -gt 0 -or $null -ne $info.win32) { $null = $nodes.Add($node); $null = $elements.Add($info) }
    $children = New-Object System.Collections.ArrayList
    $child = $walker.GetFirstChild($node)
    while ($null -ne $child) {
      if ($children.Count -ge 2000) { throw 'UIA sibling traversal limit exceeded' }
      $null = $children.Add($child); $child = $walker.GetNextSibling($child)
    }
    $children.Reverse(); foreach ($child in $children) { $stack.Push($child) }
  }
  $response = @{ ok = $true; window = $window }
  if ($request.operation -eq 'elements') { $response.elements = @($elements.ToArray()) }
  else {
    if ($request.index -ge $nodes.Count) { throw 'Stale index: control no longer exists' }
    $element = $nodes[$request.index]
    $before = ElementInfo $element $request.index
    $keys = @('index', 'handle', 'processId', 'runtimeId', 'name', 'automationId', 'className', 'controlType', 'enabled', 'password', 'readOnly', 'value', 'toggle', 'expand', 'selected')
    AssertSame $before $request.previousElement $keys
    if ($null -ne $before.win32 -or $null -ne $request.previousElement.win32) {
      if ($null -eq $before.win32 -or $null -eq $request.previousElement.win32) { throw 'Stale native control capability' }
      AssertSame $before.win32 $request.previousElement.win32 @('kind', 'rootHandle', 'handle', 'processId', 'className', 'style', 'password', 'readOnly', 'enabled')
    }
    if (($before.patterns -join '|') -cne ($request.previousElement.patterns -join '|')) { throw 'Stale index: patterns changed' }
    if ($before.name -cne $request.expected) { throw 'Stale index: expected name mismatch' }
    if (-not $before.enabled) { throw 'Control is disabled' }
    AssertSame (WindowInfo $handle $root) $window @('handle', 'processId', 'started', 'runtimeId', 'name')
    if ([NativeBackgroundWindow]::GetForegroundWindow() -ne $foreground) { throw 'Foreground changed before action' }
    $response.backend = 'uia'
    if ($request.operation -eq 'fill') {
      if ($before.password -or $before.readOnly) { throw 'Password or read-only control' }
      if ($before.patterns -contains 'Value') {
        $pattern = Pattern $element ([System.Windows.Automation.ValuePattern]::Pattern)
        if ($null -eq $pattern) { throw 'ValuePattern disappeared; no fallback after a stale pattern' }
        $pattern.SetValue([string]$request.value); $response.action = 'Value'
      } elseif ($null -ne $before.win32 -and $before.win32.kind -eq 'edit') {
        [NativeBackgroundWindow]::FillEdit($handle, [IntPtr]([long]$before.handle), $window.processId, $before.className, $foreground, [string]$before.value, [string]$request.value)
        $response.action = 'WM_SETTEXT'; $response.backend = 'win32'
      } else { throw 'No ValuePattern or supported Win32 EDIT backend' }
    } elseif ($before.patterns -contains 'Toggle') {
      (Pattern $element ([System.Windows.Automation.TogglePattern]::Pattern)).Toggle(); $response.action = 'Toggle'
    } elseif ($before.patterns -contains 'ExpandCollapse') {
      $pattern = Pattern $element ([System.Windows.Automation.ExpandCollapsePattern]::Pattern)
      if ($before.expand -eq 'Expanded') { $pattern.Collapse() } else { $pattern.Expand() }; $response.action = 'ExpandCollapse'
    } elseif ($before.patterns -contains 'SelectionItem') {
      (Pattern $element ([System.Windows.Automation.SelectionItemPattern]::Pattern)).Select(); $response.action = 'SelectionItem'
    } elseif ($before.patterns -contains 'Invoke') {
      (Pattern $element ([System.Windows.Automation.InvokePattern]::Pattern)).Invoke(); $response.action = 'Invoke'
    } elseif ($null -ne $before.win32 -and $before.win32.kind -eq 'button') {
      [NativeBackgroundWindow]::ClickButton($handle, [IntPtr]([long]$before.handle), $window.processId, $before.className, $foreground)
      $response.action = 'BM_CLICK'; $response.backend = 'win32'
    } else { throw 'No background press pattern or supported Win32 BUTTON backend' }
    $response.before = $before
    $response.after = ElementInfo $element $request.index
    $response.window = WindowInfo $handle $root
  }
  if ([NativeBackgroundWindow]::GetForegroundWindow() -ne $foreground) { throw 'Foreground changed during UIA call; action may have occurred, do not retry automatically' }
  $response | ConvertTo-Json -Depth 12 -Compress
} catch { @{ ok = $false; error = $_.Exception.Message } | ConvertTo-Json -Compress }
`;
