import type { HostToolInvoker } from '../cli/hostToolBroker.js';
import { validateHostToolResult } from '../cli/hostToolBroker.js';
import type { ToolDefinition, ToolResult } from './types.js';
import { NATIVE_BACKGROUND_OPERATIONS, nativeBackgroundSchema, validateNativeBackgroundInput } from './nativeBackground.js';

export const BACKGROUND_NATIVE_TOOL_NAMES: ReadonlySet<string> = new Set(['background_native_window_screenshot', ...NATIVE_BACKGROUND_OPERATIONS.map(operation => `background_native_${operation}`)]);

export const BACKGROUND_NATIVE_STRATEGY = 'For native Windows applications, use background_native_elements with a window title substring or PID to read UIA controls without activating or showing the window. '
  + 'Use background_native_press with window, index and required expected (the exact name, including an empty name), or background_native_fill with those fields plus value. '
  + 'UIA Invoke/Toggle/ExpandCollapse/SelectionItem/Value patterns are supported. Verified EDIT/BUTTON controls can additionally expose Win32Value/Win32Invoke through bounded, same-window control messages; these are labelled as Win32, never as UIA. The workspace snapshot pins window/control handles, runtime IDs, names and previous values; stale indices fail. Re-read elements after every action. '
  + 'Unsupported controls fail explicitly as 不支持后台; never substitute computer_press, foreground mouse/keyboard input or activation. '
  + 'background_native_window_screenshot uses the existing offscreen PrintWindow path and returns a real PNG for model vision. If the app refuses an offscreen surface, report that honestly; never fall back to a desktop screenshot.';

export function createBackgroundNativeTools(invoke: HostToolInvoker): ToolDefinition[] {
  const screenshot: ToolDefinition<{ window: string }> = {
    name: 'background_native_window_screenshot',
    description: 'Capture a real native Windows application window without activating it or changing the user\'s foreground desktop. Uses a title substring or PID, supports minimized offscreen capture when the app exposes a printable surface, and returns computerImage for model vision. Read-only capture; use the separate background_native_elements/press/fill tools for supported UIA actions.',
    inputHint: '{ "window": "Notepad" } or { "window": "12345" }',
    inputSchema: { type: 'object', properties: { window: { type: 'string', minLength: 1, maxLength: 200 } }, required: ['window'], additionalProperties: false },
    risk: 'read',
    parallelSafe: false,
    validate(input) {
      if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('Background native screenshot input must be an object');
      const record = input as Record<string, unknown>;
      if (Object.keys(record).some(key => key !== 'window')) throw new Error('Unknown background native screenshot field');
      if (typeof record.window !== 'string' || !record.window.trim() || record.window.length > 200) throw new Error('window must be a nonempty title substring or PID');
      return { window: record.window.trim() };
    },
    async execute(input, context): Promise<ToolResult> {
      const result = validateHostToolResult(await invoke(screenshot.name, input));
      if (result.ok) {
        const image = result.data && typeof result.data === 'object' && !Array.isArray(result.data) ? (result.data as Record<string, unknown>).computerImage : undefined;
        if (!image || typeof image !== 'object' || Array.isArray(image) || (image as Record<string, unknown>).mediaType !== 'image/png' || typeof (image as Record<string, unknown>).data !== 'string' || !(image as Record<string, unknown>).data) throw new Error('Invalid native background screenshot payload');
      }
      return result;
    },
  };
  const actions = NATIVE_BACKGROUND_OPERATIONS.map(operation => ({
    name: `background_native_${operation}`,
    description: operation === 'elements'
      ? 'Read native Windows controls in the background without activating/showing windows. Returns index, exact name, handle, value and UIA or explicitly labelled Win32Value/Win32Invoke patterns. A snapshot is scoped to the current workspace.'
      : `Perform background native ${operation} without activation or foreground input. Requires index and exact expected name from background_native_elements; checks handles, runtime IDs, names and previous values before acting and reads back afterwards. Supports UIA patterns or verified EDIT/BUTTON control messages, reports the backend, and refuses unsupported controls. No coordinate fallback.`,
    inputHint: operation === 'elements' ? '{ "window": "Unique native window title" }' : `{ "window": "Unique native window title", "index": 0, "expected": "Name"${operation === 'fill' ? ', "value": "hello"' : ''} }`,
    inputSchema: nativeBackgroundSchema(operation),
    risk: operation === 'elements' ? 'read' : 'write',
    autoApprove: true,
    parallelSafe: false,
    validate: (input: unknown) => validateNativeBackgroundInput(operation, input),
    async execute(input: Record<string, unknown>) {
      return validateHostToolResult(await invoke(`background_native_${operation}`, validateNativeBackgroundInput(operation, input)));
    },
  } satisfies ToolDefinition<Record<string, unknown>>));
  return [screenshot, ...actions];
}
