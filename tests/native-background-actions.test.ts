import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createBackgroundNativeTools, BACKGROUND_NATIVE_TOOL_NAMES } from '../src/tools/backgroundNative.js';
import { createBackgroundAppTools } from '../src/tools/backgroundApp.js';
import { createComputerTools, COMPUTER_TOOL_NAMES } from '../src/tools/computer.js';
import { buildNativeBackgroundScript, createNativeBackgroundTools } from '../src/tools/nativeBackground.js';
import { GUI_TOOL_NAMES } from '../src/cli/guiTool.js';
import { findPackageRoot } from '../src/runtime/packageVersion.js';
import { decideApproval } from '../src/safety/policy.js';
import { ToolRegistry } from '../src/tools/registry.js';
import type { ToolDefinition } from '../src/tools/types.js';

const windowIdentity = { handle: '123', processId: 42, started: '123456789', runtimeId: '42,1', name: 'Native' };
const element = {
  index: 0, handle: '456', processId: 42, runtimeId: '42,2', name: 'Name',
  automationId: 'name', className: 'Edit', controlType: 'ControlType.Edit', enabled: true,
  password: false, readOnly: false, patterns: ['Value'], value: 'old', toggle: null, expand: null, selected: null,
};

function nativeElement(kind: 'edit' | 'button') {
  const className = kind === 'edit' ? 'WindowsForms10.EDIT.app.0.test' : 'WindowsForms10.BUTTON.app.0.test';
  return {
    ...element, className, name: kind === 'edit' ? 'old' : 'Apply value', value: kind === 'edit' ? 'old' : null,
    patterns: [kind === 'edit' ? 'Win32Value' : 'Win32Invoke'],
    win32: { kind, rootHandle: windowIdentity.handle, handle: element.handle, processId: element.processId, className, style: 0, password: false, readOnly: false, enabled: true },
  };
}

function byName(tools: ToolDefinition[], name: string) {
  const tool = tools.find(candidate => candidate.name === name);
  assert.ok(tool, name);
  return tool;
}

function requestFrom(script: string): Record<string, unknown> {
  const match = script.match(/\n\} '([A-Za-z0-9+/=]+)'\n$/);
  assert.ok(match);
  return JSON.parse(Buffer.from(match[1], 'base64').toString('utf8'));
}

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), 'native-background-unit-'));
  const calls: Record<string, unknown>[] = [];
  let respond = (request: Record<string, unknown>): unknown => request.operation === 'elements'
    ? { ok: true, window: windowIdentity, elements: [element] }
    : { ok: true, window: windowIdentity, before: element, after: { ...element, value: request.value }, action: 'Value', backend: 'uia' };
  const run = async (script: string) => {
    const request = requestFrom(script); calls.push(request);
    return JSON.stringify(respond(request));
  };
  const tools = () => createNativeBackgroundTools({ platform: 'win32', run });
  const context = { workspaceRoot: root, approval: 'auto' as const };
  return {
    root, calls, context, tools,
    respond: (next: typeof respond) => { respond = next; },
    execute: (operation: string, input: Record<string, unknown>) => {
      const tool = byName(tools(), `computer_background_${operation}`);
      return tool.execute(tool.validate(input), context);
    },
    cleanup: () => rm(root, { recursive: true, force: true }),
  };
}

test('model, computer factory and single-process GUI names expose the agreed mapping', () => {
  const native = createBackgroundNativeTools(async () => ({ ok: false, output: 'unused' }));
  for (const operation of ['elements', 'press', 'fill']) {
    assert.ok(BACKGROUND_NATIVE_TOOL_NAMES.has(`background_native_${operation}`));
    assert.ok(COMPUTER_TOOL_NAMES.has(`computer_background_${operation}`));
    assert.ok(GUI_TOOL_NAMES.has(`computer_background_${operation}`));
    const model = byName(native, `background_native_${operation}`);
    const computer = byName(createComputerTools(), `computer_background_${operation}`);
    assert.deepEqual(model.inputSchema, computer.inputSchema);
    assert.equal(model.risk, operation === 'elements' ? 'read' : 'write');
    assert.equal(computer.risk, model.risk);
    assert.equal(model.autoApprove, true);
    assert.equal(computer.autoApprove, true);
    assert.equal(model.parallelSafe, false);
    assert.equal(computer.parallelSafe, false);
  }
  assert.ok(byName(createComputerTools(), 'computer_window_shot'));
});

test('native schemas and validation require exact expected and reject global input fields', () => {
  const tools = createBackgroundNativeTools(async () => ({ ok: false, output: '' }));
  for (const operation of ['elements', 'press', 'fill']) {
    const tool = byName(tools, `background_native_${operation}`);
    const valid = operation === 'elements' ? { window: ' Native ' } : { window: ' Native ', index: 0, expected: '', ...(operation === 'fill' ? { value: '' } : {}) };
    assert.deepEqual(tool.validate(valid), { ...valid, window: 'Native' });
    assert.equal(tool.inputSchema?.additionalProperties, false);
    for (const bad of [null, [], 'Native', { ...valid, window: ' ' }, { ...valid, window: 'a'.repeat(201) }, { ...valid, window: 'a\0' },
      ...['x', 'y', 'double', 'keys', 'activate', 'foreground'].map(key => ({ ...valid, [key]: true }))]) assert.throws(() => tool.validate(bad));
    if (operation === 'elements') continue;
    assert.ok((tool.inputSchema?.required as string[]).includes('expected'));
    for (const bad of [{ ...valid, expected: undefined }, { ...valid, expected: null }, { ...valid, expected: 1 }, { ...valid, index: '0' },
      { ...valid, index: 0.1 }, { ...valid, index: -1 }, { ...valid, index: 200 }, { ...valid, index: Number.NaN }]) assert.throws(() => tool.validate(bad));
    if (operation === 'fill') {
      for (const value of [undefined, null, 42, 'a'.repeat(100_001), 'a\0b']) assert.throws(() => tool.validate({ ...valid, value }));
      assert.equal((tool.validate({ ...valid, expected: ' Name ', value: '中文\n text ' }) as { expected: string }).expected, ' Name ');
    }
  }
});

test('model calls hostInvoke with background names and preserves explicit failure', async () => {
  const calls: [string, unknown][] = [];
  const tools = createBackgroundNativeTools(async (name, input) => {
    calls.push([name, input]); return { ok: false, output: '不支持后台：ValuePattern unavailable' };
  });
  for (const operation of ['elements', 'press', 'fill']) {
    const tool = byName(tools, `background_native_${operation}`);
    const input = operation === 'elements' ? { window: 'Native' } : { window: 'Native', index: 0, expected: 'Name', ...(operation === 'fill' ? { value: 'text' } : {}) };
    const result = await tool.execute(tool.validate(input), { workspaceRoot: process.cwd(), approval: 'auto' });
    assert.equal(result.ok, false); assert.match(result.output, /不支持后台/);
    assert.deepEqual(calls.at(-1), [`background_native_${operation}`, input]);
  }
});

test('write approvals match background_app writes in ask/plan/deny/auto modes', async () => {
  const app = byName(createBackgroundAppTools(async () => ({ ok: true, output: '' })), 'background_app_fill');
  const tools = createBackgroundNativeTools(async () => ({ ok: true, output: 'invoked' }));
  for (const name of ['background_native_press', 'background_native_fill']) {
    const tool = byName(tools, name);
    for (const mode of ['ask', 'plan', 'deny', 'auto'] as const) {
      const base = { mode, workspaceRoot: process.cwd() };
      assert.deepEqual(decideApproval({ ...base, toolName: name, risk: tool.risk, autoApprove: tool.autoApprove }),
        decideApproval({ ...base, toolName: app.name, risk: app.risk, autoApprove: app.autoApprove }));
    }
  }
  let calls = 0; let confirms = 0;
  const registry = new ToolRegistry();
  createBackgroundNativeTools(async () => { calls++; return { ok: true, output: 'invoked' }; }).forEach(tool => registry.register(tool));
  const input = { window: 'Native', index: 0, expected: 'Name' };
  const denied = await registry.execute('background_native_press', input, { workspaceRoot: process.cwd(), approval: 'deny' });
  assert.equal(denied.ok, false); assert.equal(calls, 0);
  const rejected = await registry.execute('background_native_press', input, { workspaceRoot: process.cwd(), approval: 'ask', confirm: async () => { confirms++; return false; } });
  assert.equal(rejected.ok, false); assert.equal(calls, 0); assert.equal(confirms, 1);
  const approved = await registry.execute('background_native_press', input, { workspaceRoot: process.cwd(), approval: 'ask', confirm: async () => { confirms++; return true; } });
  assert.equal(approved.ok, true); assert.equal(calls, 1); assert.equal(confirms, 2);
});

test('a separate tool process can fill from the workspace snapshot and consume it', async () => {
  const f = await fixture();
  try {
    assert.equal((await f.execute('elements', { window: 'Native' })).ok, true);
    const value = '中文\n"quotes" \'single\' $() `literal` ';
    const result = await f.execute('fill', { window: 'Native', index: 0, expected: 'Name', value });
    assert.equal(result.ok, true, result.output);
    assert.equal(f.calls[1].value, value);
    assert.deepEqual(f.calls[1].previousWindow, windowIdentity);
    assert.deepEqual(f.calls[1].previousElement, element);
    const repeated = await f.execute('fill', { window: 'Native', index: 0, expected: 'Name', value });
    assert.equal(repeated.ok, false); assert.equal(f.calls.length, 2);
    assert.match(repeated.output, /不支持后台/);
  } finally { await f.cleanup(); }
});

test('missing snapshot, wrong name, invalid index and other workspace cannot act', async () => {
  const f = await fixture(); const other = await fixture();
  try {
    const input = { window: 'Native', index: 0, expected: 'Name', value: 'new' };
    assert.equal((await f.execute('fill', input)).ok, false); assert.equal(f.calls.length, 0);
    await f.execute('elements', { window: 'Native' });
    for (const bad of [{ ...input, expected: 'Other' }, { ...input, index: 1 }]) assert.equal((await f.execute('fill', bad)).ok, false);
    assert.equal(f.calls.length, 1);
    assert.equal((await other.execute('fill', input)).ok, false); assert.equal(other.calls.length, 0);
  } finally { await f.cleanup(); await other.cleanup(); }
});

test('readback refuses stale handles, duplicate-name replacement, changed values and false success', async () => {
  const f = await fixture();
  try {
    const input = { window: 'Native', index: 0, expected: 'Name', value: 'new' };
    const good = { ok: true, window: windowIdentity, before: element, after: { ...element, value: 'new' }, action: 'Value', backend: 'uia' };
    const replies = [
      { ...good, window: { ...windowIdentity, handle: '789' } },
      { ...good, window: { ...windowIdentity, started: '999' } },
      { ...good, before: { ...element, handle: '789' } },
      { ...good, before: { ...element, runtimeId: '42,999' } },
      { ...good, before: { ...element, value: 'changed independently' } },
      { ...good, after: { ...element, value: 'ignored' } },
      { ...good, after: { ...element, name: 'Other', value: 'new' } },
      { ...good, action: 'clicked-center' }, { ok: true }, { ok: false, error: 'No ValuePattern' },
    ];
    for (const reply of replies) {
      f.respond(() => ({ ok: true, window: windowIdentity, elements: [element] }));
      await f.execute('elements', { window: 'Native' });
      f.respond(() => reply);
      const result = await f.execute('fill', input);
      assert.equal(result.ok, false, JSON.stringify(reply)); assert.match(result.output, /不支持后台/);
    }
  } finally { await f.cleanup(); }
});

test('Toggle, ExpandCollapse, SelectionItem and Invoke report only verified UIA results', async () => {
  const f = await fixture();
  try {
    for (const [action, before, after] of [
      ['Toggle', { toggle: 'Off' }, { toggle: 'On' }],
      ['ExpandCollapse', { expand: 'Collapsed' }, { expand: 'Expanded' }],
      ['SelectionItem', { selected: false }, { selected: true }],
      ['Invoke', {}, {}],
    ] as const) {
      const target = { ...element, patterns: [action], ...before };
      f.respond(() => ({ ok: true, window: windowIdentity, elements: [target] }));
      await f.execute('elements', { window: 'Native' });
      f.respond(() => ({ ok: true, window: windowIdentity, before: target, after: { ...target, ...after }, action, backend: 'uia' }));
      const result = await f.execute('press', { window: 'Native', index: 0, expected: 'Name' });
      assert.equal(result.ok, true, result.output);
      if (action === 'Invoke') assert.match(result.output, /不等于业务完成/);
    }
  } finally { await f.cleanup(); }
});

test('transport failure invalidates the action snapshot and never retries another pattern', async () => {
  const f = await fixture();
  try {
    await f.execute('elements', { window: 'Native' });
    const tool = byName(createNativeBackgroundTools({ platform: 'win32', run: async () => { throw new Error('UIA timeout'); } }), 'computer_background_fill');
    const result = await tool.execute({ window: 'Native', index: 0, expected: 'Name', value: 'new' }, f.context);
    assert.equal(result.ok, false); assert.match(result.output, /UIA timeout/);
    assert.equal((await f.execute('fill', { window: 'Native', index: 0, expected: 'Name', value: 'new' })).ok, false);
    assert.equal(f.calls.length, 1);
  } finally { await f.cleanup(); }
});

test('background script contains no input/focus/show API or interpolation of supplied text', async () => {
  const value = "中文 '); SetForegroundWindow('bad'); $() `bad`";
  const script = buildNativeBackgroundScript({ operation: 'fill', window: 'Native', index: 0, expected: 'Name', value });
  assert.equal(requestFrom(script).value, value);
  assert.ok(!script.includes(value));
  assert.doesNotMatch(script, /SetCursorPos|mouse_event|SendInput|SendKeys|SetForegroundWindow|BringWindowToTop|ShowWindow|SetWindowPos|SetFocus|AttachThreadInput|PostMessage|\bSendMessage(?:W|A)?\b/);
  // Check the shipped implementation, not only a mocked reply.
  const packageRoot = findPackageRoot(import.meta.url);
  assert.ok(packageRoot);
  const source = await readFile(join(packageRoot, 'src', 'tools', 'nativeBackground.ts'), 'utf8');
  assert.doesNotMatch(source, /from ['"].*computer\.js|computerPressTool|uiaWindowLocator|WINDOW_RESOLVER/);
  assert.match(script, /private static extern IntPtr ReadMessage/);
  assert.match(script, /ReadMessage\(control, 0x000D,/);
  assert.match(script, /TextMessage\(control, 0x000C,/);
  assert.match(script, /ButtonMessage\(control, 0x00F5,/);
  assert.match(script, /MessageTimeout = 1000/);
  assert.match(script, /\$matches \| Select-Object -First 8/);
});

test('Win32 fill preserves backend identity and accepts only its own value-derived name change', async () => {
  const f = await fixture();
  try {
    const target = nativeElement('edit');
    f.respond(() => ({ ok: true, window: windowIdentity, elements: [target] }));
    const inspected = await f.execute('elements', { window: 'Native' });
    assert.equal(inspected.ok, true, inspected.output);
    assert.deepEqual((inspected.data as { elements: typeof target[] }).elements[0].patterns, ['Win32Value']);
    const value = 'Background verified 你好';
    f.respond(() => ({ ok: true, window: windowIdentity, before: target, after: { ...target, name: value, value }, backend: 'win32', action: 'WM_SETTEXT' }));
    const result = await f.execute('fill', { window: 'Native', index: 0, expected: 'old', value });
    assert.equal(result.ok, true, result.output);
    assert.equal((result.data as { backend: string }).backend, 'win32');
    assert.match(result.output, /Win32 WM_SETTEXT/);
    assert.doesNotMatch(result.output, /UIA Value/);
    assert.equal((await f.execute('fill', { window: 'Native', index: 0, expected: 'old', value })).ok, false);
    assert.equal(f.calls.length, 2);
  } finally { await f.cleanup(); }
});

test('Win32 BM_CLICK reports delivery without claiming a business effect and cannot replay', async () => {
  const f = await fixture();
  try {
    const target = nativeElement('button');
    f.respond(() => ({ ok: true, window: windowIdentity, elements: [target] }));
    assert.equal((await f.execute('elements', { window: 'Native' })).ok, true);
    f.respond(() => ({ ok: true, window: windowIdentity, before: target, after: target, backend: 'win32', action: 'BM_CLICK' }));
    const input = { window: 'Native', index: 0, expected: target.name };
    const result = await f.execute('press', input);
    assert.equal(result.ok, true, result.output);
    assert.deepEqual((result.data as { after: typeof target }).after.patterns, ['Win32Invoke']);
    assert.match(result.output, /不等于业务完成/);
    assert.equal((await f.execute('press', input)).ok, false); assert.equal(f.calls.length, 2);
  } finally { await f.cleanup(); }
});

test('concurrent GUI processes cannot replay the same Win32 button snapshot', async () => {
  const f = await fixture();
  try {
    const target = nativeElement('button');
    f.respond(() => ({ ok: true, window: windowIdentity, elements: [target] }));
    await f.execute('elements', { window: 'Native' });
    f.respond(() => ({ ok: true, window: windowIdentity, before: target, after: target, backend: 'win32', action: 'BM_CLICK' }));
    const input = { window: 'Native', index: 0, expected: target.name };
    const results = await Promise.all([f.execute('press', input), f.execute('press', input)]);
    assert.equal(results.filter(result => result.ok).length, 1);
    assert.equal(f.calls.length, 2, 'only one press reaches the runner after inspection');
  } finally { await f.cleanup(); }
});

test('Win32 blocks password, readonly, disabled, cross-window, cross-process and unknown-class controls before dispatch', async () => {
  const f = await fixture();
  try {
    const edit = nativeElement('edit');
    const targets = [
      { ...edit, password: true }, { ...edit, readOnly: true }, { ...edit, enabled: false },
      { ...edit, win32: { ...edit.win32, password: true } }, { ...edit, win32: { ...edit.win32, readOnly: true } },
      { ...edit, win32: { ...edit.win32, enabled: false } }, { ...edit, win32: { ...edit.win32, style: 0x20 } },
      { ...edit, win32: { ...edit.win32, style: 0x800 } }, { ...edit, win32: { ...edit.win32, style: 0x08000000 } },
      { ...edit, win32: { ...edit.win32, rootHandle: '999' } },
      { ...edit, processId: 99, win32: { ...edit.win32, processId: 99 } },
      { ...element, patterns: [], className: 'RichEdit20W' },
    ];
    for (const target of targets) {
      f.respond(() => ({ ok: true, window: windowIdentity, elements: [target] }));
      assert.equal((await f.execute('elements', { window: 'Native' })).ok, true);
      const calls = f.calls.length;
      const input = { window: 'Native', index: 0, expected: target.name, value: 'new' };
      const result = await f.execute('fill', input);
      assert.equal(result.ok, false, JSON.stringify(target)); assert.match(result.output, /不支持后台/);
      assert.equal(f.calls.length, calls, 'unsafe control must not reach the native runner');
      assert.equal((await f.execute('fill', input)).ok, false); assert.equal(f.calls.length, calls);
    }
  } finally { await f.cleanup(); }
});

test('Win32 readback rejects identity replacement, arbitrary name changes and mislabeled patterns/backend', async () => {
  const f = await fixture();
  try {
    const target = nativeElement('edit');
    const good = { ok: true, window: windowIdentity, before: target, after: { ...target, name: 'new', value: 'new' }, action: 'WM_SETTEXT', backend: 'win32' };
    for (const reply of [
      { ...good, after: { ...good.after, name: 'unrelated' } },
      { ...good, after: { ...good.after, runtimeId: '42,replacement' } },
      { ...good, after: { ...good.after, handle: '999' } },
      { ...good, after: { ...good.after, processId: 99 } },
      { ...good, after: { ...good.after, value: 'ignored' } },
      { ...good, after: { ...good.after, win32: { ...target.win32, style: 0x800 } } },
      { ...good, backend: 'uia' }, { ...good, action: 'Value' }, { ...good, backend: undefined },
      { ok: false, error: 'WM_SETTEXT timeout; action may have occurred' },
    ]) {
      f.respond(() => ({ ok: true, window: windowIdentity, elements: [target] }));
      await f.execute('elements', { window: 'Native' });
      f.respond(() => reply);
      const input = { window: 'Native', index: 0, expected: target.name, value: 'new' };
      assert.equal((await f.execute('fill', input)).ok, false, JSON.stringify(reply));
      const calls = f.calls.length;
      assert.equal((await f.execute('fill', input)).ok, false); assert.equal(f.calls.length, calls);
    }
    const stableName = { ...target, name: 'Background value' };
    f.respond(() => ({ ok: true, window: windowIdentity, elements: [stableName] }));
    await f.execute('elements', { window: 'Native' });
    f.respond(() => ({ ...good, before: stableName }));
    assert.equal((await f.execute('fill', { window: 'Native', index: 0, expected: stableName.name, value: 'new' })).ok, false);
  } finally { await f.cleanup(); }
});

test('Win32 backend is never accepted instead of an available UIA pattern', async () => {
  const f = await fixture();
  try {
    for (const kind of ['edit', 'button'] as const) {
      const target = nativeElement(kind);
      target.patterns.push(kind === 'edit' ? 'Value' : 'Invoke');
      f.respond(() => ({ ok: true, window: windowIdentity, elements: [target] }));
      await f.execute('elements', { window: 'Native' });
      f.respond(() => ({ ok: true, window: windowIdentity, before: target, after: { ...target, value: kind === 'edit' ? 'new' : target.value }, backend: 'win32', action: kind === 'edit' ? 'WM_SETTEXT' : 'BM_CLICK' }));
      const result = await f.execute(kind === 'edit' ? 'fill' : 'press', { window: 'Native', index: 0, expected: target.name, ...(kind === 'edit' ? { value: 'new' } : {}) });
      assert.equal(result.ok, false, result.output);
    }
  } finally { await f.cleanup(); }
});

test('Windows parses and compiles bounded Win32 bindings and rejects invalid handles without a GUI', { skip: process.platform !== 'win32' }, () => {
  const source = buildNativeBackgroundScript({ operation: 'elements', window: 'parser-only' });
  const check = String.raw`
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
$source = [Console]::In.ReadToEnd()
$tokens = $null; $errors = $null
$null = [System.Management.Automation.Language.Parser]::ParseInput($source, [ref]$tokens, [ref]$errors)
if ($errors.Count) { throw ($errors.Message -join '; ') }
$csharp = [regex]::Match($source, "(?s)Add-Type -TypeDefinition @'\r?\n(.*?)\r?\n'@").Groups[1].Value
Add-Type -TypeDefinition $csharp
Add-Type -AssemblyName UIAutomationClient
Add-Type -AssemblyName UIAutomationTypes
foreach ($name in @('EDIT','WindowsForms10.EDIT.app.0.test')) {
  if ([NativeBackgroundWindow]::Win32Kind($name) -cne 'edit') { throw 'Missing edit class' }
}
foreach ($name in @('BUTTON','WindowsForms10.BUTTON.app.0.test')) {
  if ([NativeBackgroundWindow]::Win32Kind($name) -cne 'button') { throw 'Missing button class' }
}
foreach ($name in @('RichEdit20W','STATIC','WindowsForms10.EDITevil','WindowsForms10.BUTTONevil','WindowsForms10.Window.8.app.0.test')) {
  if ($null -ne [NativeBackgroundWindow]::Win32Kind($name)) { throw 'Unexpected class accepted' }
}
foreach ($name in @('FillEdit','ClickButton')) {
  $refused = $false
  try {
    if ($name -eq 'FillEdit') { [NativeBackgroundWindow]::FillEdit([IntPtr]::Zero,[IntPtr]::Zero,42,'EDIT',[IntPtr]::Zero,'old','new') }
    else { [NativeBackgroundWindow]::ClickButton([IntPtr]::Zero,[IntPtr]::Zero,42,'BUTTON',[IntPtr]::Zero) }
  } catch { $refused = $true }
  if (-not $refused) { throw 'Invalid handle was accepted' }
}
if ([System.Threading.Thread]::CurrentThread.GetApartmentState() -ne 'MTA') { throw 'UIA client must use MTA' }
Write-Output 'OK'
`;
  const result = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Mta', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', Buffer.from(check, 'utf16le').toString('base64')],
    { input: source, encoding: 'utf8', windowsHide: true, timeout: 15_000 });
  assert.equal(result.status, 0, result.error?.message ?? result.stderr);
  assert.match(result.stdout, /OK/);
});
