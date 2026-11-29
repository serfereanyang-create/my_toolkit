'use strict';

const { kindForPath } = require('./preview-policy.cjs');

const MAX_PENDING = 256;
const MAX_COMPLETED = 1024;
const MAX_BROWSERS = 128;
const PREVIEW_KINDS = new Set(['docx', 'xlsx', 'pptx', 'pdf', 'image', 'html', 'audio', 'video']);
const SUCCESS_STATUSES = new Set(['done', 'completed', 'success', 'succeeded', 'ok']);
const APP_FRAME_TOOLS = new Set(['screenshot', 'click', 'fill', 'type', 'key'].map(operation => `background_app_${operation}`));
const WINDOW_FRAME_TOOLS = new Set(['background_native_window_screenshot', 'computer_window_shot', 'computer_screenshot']);
const FILE_TOOLS = new Map([
  ...['create_docx', 'create_docx_table', 'insert_docx_image', 'create_xlsx', 'create_pptx',
    'write_file', 'edit_file', 'apply_patch', 'append_file', 'edit_lines', 'write_json', 'write_csv']
    .map(tool => [tool, { input: ['path'], data: ['path'] }]),
  ['rename_file', { input: ['to'], data: ['path', 'to'] }],
  ['copy_file', { input: ['to'], data: ['to', 'path'] }],
  ['download_file', { input: ['to'], data: ['path'] }],
  ['convert_to_pdf', { input: ['output'], data: ['path'] }],
  ['pdf_convert', { input: ['output', 'to'], data: ['path', 'output'] }],
  ...['convert_image', 'image_convert', 'convert_to_image'].map(tool => [tool, {
    input: ['output', 'outputPath', 'output_path'], data: ['path', 'outputPath', 'output_path'],
  }]),
  ['excel_automate', { input: ['path'], data: ['path'] }],
  ['background_browser_download', { input: [], data: ['path'] }],
  ...[...APP_FRAME_TOOLS].map(tool => [tool, { input: [], data: [] }]),
  ...[...WINDOW_FRAME_TOOLS].map(tool => [tool, { input: [], data: [] }]),
]);
const BROWSER_TOOLS = new Set(['background_browser_open', 'background_browser_navigate',
  'background_browser_click', 'background_browser_fill', 'background_browser_key',
  'background_browser_inspect', 'background_browser_screenshot', 'background_browser_close']);

function isRecord(value) {
  if (!value || typeof value !== 'object') return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function field(record, name) {
  const descriptor = Object.getOwnPropertyDescriptor(record, name);
  if (!descriptor) return undefined;
  if (!Object.hasOwn(descriptor, 'value')) throw new TypeError('Expected a data field');
  return descriptor.value;
}

function identifier(value) {
  return typeof value === 'string' && value.length > 0 && value.length <= 512
    && value.trim() === value && !/[\u0000-\u001f\u007f]/.test(value);
}

function localPath(value, directory = false) {
  if (typeof value !== 'string' || !value || value.length > 32768 || value.trim() !== value) return null;
  if (/[\u0000-\u001f\u007f<>"|?*]/.test(value) || value.startsWith('//')) return null;
  const withoutDrive = value.replace(/^[a-z]:[\\/]/i, '');
  if (withoutDrive.includes(':') || (!directory && /[\\/]$/.test(value))) return null;
  return value;
}

function browserUrl(value) {
  if (typeof value !== 'string' || !value || value.length > 8192 || value.trim() !== value
    || /[\u0000-\u0020\u007f]/.test(value)) return null;
  const parsed = new URL(value);
  if (!['http:', 'https:', 'file:'].includes(parsed.protocol) || parsed.username || parsed.password) return null;
  return value;
}

function pathField(record, names) {
  for (const name of names) {
    const value = field(record, name);
    if (value !== undefined) return localPath(value);
  }
  return undefined;
}

function inputSnapshot(input, tool) {
  if (input === undefined) return undefined;
  if (!isRecord(input)) return null;
  const schema = FILE_TOOLS.get(tool);
  const browserId = BROWSER_TOOLS.has(tool) ? field(input, 'browserId') : undefined;
  const url = tool === 'background_browser_open' || tool === 'background_browser_navigate' ? field(input, 'url') : undefined;
  const action = tool === 'excel_automate' ? field(input, 'action') : undefined;
  const appId = APP_FRAME_TOOLS.has(tool) ? field(input, 'appId') : undefined;
  return {
    path: pathField(input, schema ? schema.input : tool === 'background_browser_open' ? ['path'] : []),
    browserId: browserId === undefined ? undefined : identifier(browserId) ? browserId : null,
    url: url === undefined ? undefined : browserUrl(url),
    action: action === 'write' ? 'write' : undefined,
    appId: appId === undefined ? undefined : identifier(appId) ? appId : null,
  };
}

function remember(map, key, value, limit) {
  map.delete(key);
  map.set(key, value);
  if (map.size > limit) map.delete(map.keys().next().value);
}

function createArtifactPresentationRouter({ onTarget, browserLimit = MAX_BROWSERS } = {}) {
  if (typeof onTarget !== 'function') throw new TypeError('onTarget must be a function');
  if (!Number.isSafeInteger(browserLimit) || browserLimit < 1) throw new TypeError('browserLimit must be a positive safe integer');
  const pending = new Map();
  const completed = new Map();
  const browsers = new Map();
  const keyFor = (owner, type, id) => JSON.stringify([owner.sessionId, owner.workspaceRoot, type, id]);

  function removeOwned(map, matches) {
    for (const [key, value] of map) if (matches(value)) map.delete(key);
  }

  function clearWorkspace(root) {
    for (const map of [pending, completed, browsers]) {
      if (root === undefined) map.clear();
      else removeOwned(map, owner => owner.workspaceRoot === root);
    }
  }

  function clearSession(sessionId, root) {
    for (const map of [pending, completed, browsers]) {
      removeOwned(map, owner => owner.sessionId === sessionId && (root === undefined || owner.workspaceRoot === root));
    }
  }

  function route(event) {
    if (!isRecord(event)) return null;
    const type = field(event, 'type');
    const sessionId = field(event, 'sessionId');
    const workspaceRoot = localPath(field(event, 'workspaceRoot'), true);
    if (!identifier(sessionId) || !workspaceRoot) return null;
    const owner = { sessionId, workspaceRoot };
    if (['turn_start', 'turn_done', 'agent_offline'].includes(type)) {
      removeOwned(pending, entry => entry.sessionId === sessionId && entry.workspaceRoot === workspaceRoot);
      return null;
    }
    if (!['tool_start', 'tool_update', 'tool_call', 'tool_result'].includes(type)) return null;
    const tool = field(event, 'tool');
    if (!FILE_TOOLS.has(tool) && !BROWSER_TOOLS.has(tool)) return null;
    // The native CLI protocol calls this field `toolCallId`; older history and
    // a few host integrations use `callId`. Accept both, but reject an event
    // that carries two different IDs so one tool result cannot close another
    // call's pending presentation.
    const callId = field(event, 'callId');
    const toolCallId = field(event, 'toolCallId') ?? field(event, 'tool_use_id');
    if (callId !== undefined && toolCallId !== undefined && callId !== toolCallId) return null;
    const rawCallId = callId ?? toolCallId;
    if (rawCallId !== undefined && !identifier(rawCallId)) return null;
    const resolvedCallId = rawCallId ?? null;
    const key = keyFor(owner, resolvedCallId === null ? 'legacy' : 'call', resolvedCallId ?? tool);
    if (completed.has(key)) return null;
    const previous = pending.get(key);
    if (previous && previous.tool !== tool) return null;
    const input = inputSnapshot(field(event, 'input'), tool);
    if (input === null) return null;

    if (type === 'tool_update') {
      // Streamed providers emit the real arguments after the initial start.
      // Keep the latest validated fields so the final result can present a
      // file even when its result payload only contains status/output.
      if (!previous || !input) return null;
      const nextInput = { ...previous.input };
      for (const fieldName of ['path', 'browserId', 'url', 'action', 'appId']) {
        if (input[fieldName] !== undefined && input[fieldName] !== null) nextInput[fieldName] = input[fieldName];
      }
      remember(pending, key, { ...previous, input: nextInput }, MAX_PENDING);
      return null;
    }

    if (type === 'tool_start' || type === 'tool_call') {
      if (!input) return null;
      const index = field(event, 'index');
      const startIndex = Number.isSafeInteger(index) && index >= 0 ? index : null;
      if (previous) {
        if (resolvedCallId === null && (startIndex === null || previous.index !== startIndex)) previous.ambiguous = true;
        return null;
      }
      remember(pending, key, { ...owner, tool, input, index: startIndex, ambiguous: false }, MAX_PENDING);
      return null;
    }

    const ok = field(event, 'ok');
    const status = field(event, 'status');
    if (status !== undefined && !SUCCESS_STATUSES.has(status) && ok !== false) return null;
    if (field(event, 'pending') === true || (ok !== true && ok !== false)) return null;
    const dataValue = field(event, 'data');
    if (dataValue !== undefined && !isRecord(dataValue)) return null;
    const data = dataValue ?? {};
    const dataStatus = field(data, 'status');
    if (field(data, 'pending') === true || (dataStatus !== undefined && !SUCCESS_STATUSES.has(dataStatus) && ok !== false)) return null;
    pending.delete(key);
    if (resolvedCallId !== null) remember(completed, key, owner, MAX_COMPLETED);
    if (ok !== true || field(data, 'ok') === false || field(data, 'invalidInput') === true) return null;
    const source = previous && !previous.ambiguous ? previous.input : input;
    const base = { ...owner, tool, callId: resolvedCallId };

    if (BROWSER_TOOLS.has(tool)) {
      const returnedId = field(data, 'browserId');
      if (returnedId !== undefined && !identifier(returnedId)) return null;
      if (source?.browserId === null) return null;
      if (source?.browserId && returnedId && source.browserId !== returnedId) return null;
      if (input?.browserId && source?.browserId && input.browserId !== source.browserId) return null;
      const browserId = tool === 'background_browser_open' ? returnedId : source?.browserId ?? returnedId;
      if (!identifier(browserId)) return null;
      const browserKey = keyFor(owner, 'browser', browserId);
      const known = browsers.get(browserKey);
      const returnedPath = tool === 'background_browser_open' ? pathField(data, ['path']) : undefined;
      if (returnedPath === null) return null;
      if (returnedPath !== undefined && [source?.path, input?.path].some(path => path !== undefined && path !== returnedPath)) return null;
      const openedPath = returnedPath === undefined ? source?.path : returnedPath;
      const originalPath = tool === 'background_browser_open' && openedPath !== undefined ? openedPath : known?.path;
      if (originalPath === null) return null;
      if (originalPath && kindForPath(originalPath) !== 'html') return null;
      const path = originalPath && kindForPath(originalPath) === 'html' ? originalPath : undefined;
      const returnedUrl = field(data, 'url');
      const url = returnedUrl === undefined ? source?.url ?? known?.url : browserUrl(returnedUrl);
      if (url === null || source?.url === null) return null;
      const target = { kind: tool === 'background_browser_close' ? 'browser-close' : 'browser', browserId,
        ...base, ...(path ? { path } : {}), ...(url ? { url } : {}) };
      if (tool === 'background_browser_close') browsers.delete(browserKey);
      else remember(browsers, browserKey, { ...owner, path, url }, browserLimit);
      return target;
    }

    if (tool === 'excel_automate' && source?.action !== 'write') return null;
    if (APP_FRAME_TOOLS.has(tool) || WINDOW_FRAME_TOOLS.has(tool)) {
      const image = field(data, 'computerImage');
      if (!isRecord(image) || field(image, 'mediaType') !== 'image/png') return null;
      const path = pathField(image, ['path']);
      if (!path || !/\.png$/i.test(path)) return null;
      if (WINDOW_FRAME_TOOLS.has(tool)) return { kind: 'file', path, ...base };
      const appId = field(data, 'appId');
      if (source?.appId === null || (appId !== undefined && !identifier(appId))) return null;
      if (source?.appId && appId && source.appId !== appId) return null;
      const windowId = field(data, 'windowId');
      if (windowId !== undefined && (!Number.isSafeInteger(windowId) || windowId < 1)) return null;
      const appFrame = appId ? { appId, ...(windowId === undefined ? {} : { windowId }) } : undefined;
      return { kind: 'file', path, ...base, ...(appFrame ? { appFrame } : {}) };
    }
    const schema = FILE_TOOLS.get(tool);
    const resultPath = pathField(data, schema.data);
    const path = resultPath === undefined ? source?.path : resultPath;
    if (!path || !PREVIEW_KINDS.has(kindForPath(path))) return null;
    return { kind: 'file', path, ...base };
  }

  async function observe(event) {
    try {
      const target = route(event);
      if (!target) return null;
      await onTarget(target);
      return target;
    } catch {
      return null;
    }
  }

  return { observe, clearWorkspace, clearSession };
}

module.exports = { createArtifactPresentationRouter };
