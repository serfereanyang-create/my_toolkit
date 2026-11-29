'use strict';

const path = require('node:path');
const { types: { isProxy } } = require('node:util');
const { createArtifactPresentationRouter } = require('./artifact-presentation.cjs');

function isRecord(value) {
  if (!value || typeof value !== 'object' || isProxy(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function field(record, name) {
  const descriptor = Object.getOwnPropertyDescriptor(record, name);
  if (!descriptor) return undefined;
  if (!Object.hasOwn(descriptor, 'value')) throw new TypeError('Expected a data field');
  return descriptor.value;
}

function absolutePath(value, root, directory = false) {
  if (typeof value !== 'string' || !value || value.length > 32768 || value.trim() !== value) return null;
  if (/[\u0000-\u001f\u007f<>"|?*]/.test(value) || value.startsWith('//')) return null;
  if (value.replace(/^[a-z]:[\\/]/i, '').includes(':') || (!directory && /[\\/]$/.test(value))) return null;
  return root === undefined ? path.resolve(value) : path.resolve(root, value);
}

function browserInput(input, data, workspaceRoot) {
  const requested = input && field(input, 'path');
  const returned = data && field(data, 'path');
  if (requested === undefined || returned === undefined) return input;
  const requestedPath = absolutePath(requested, workspaceRoot);
  const returnedPath = absolutePath(returned, workspaceRoot);
  if (!requestedPath || !returnedPath || requestedPath.toLowerCase() !== returnedPath.toLowerCase()) {
    throw new TypeError('Conflicting browser paths');
  }
  return { path: returned, browserId: field(input, 'browserId'), url: field(input, 'url') };
}

async function findHistoryPresentation(record, options) {
  if (!isRecord(record) || !isRecord(options)) return null;
  let sessionId;
  let workspaceRoot;
  let calls;
  let length;
  try {
    sessionId = field(options, 'sessionId');
    if (typeof sessionId !== 'string' || field(record, 'id') !== sessionId) return null;
    workspaceRoot = absolutePath(field(options, 'workspaceRoot'), undefined, true);
    const savedRoot = absolutePath(field(record, 'workspaceRoot'), undefined, true);
    if (!workspaceRoot || !savedRoot || workspaceRoot.toLowerCase() !== savedRoot.toLowerCase()) return null;
    calls = field(record, 'toolCalls');
    if (!calls || isProxy(calls) || !Array.isArray(calls)) return null;
    const prototype = Object.getPrototypeOf(calls);
    if (prototype !== Array.prototype && prototype !== null) return null;
    length = field(calls, 'length');
  } catch {
    return null;
  }

  let latest = null;
  const router = createArtifactPresentationRouter({
    browserLimit: Math.max(1, length),
    onTarget(target) {
      if (target.kind !== 'browser-close' || !latest || latest.browserId === target.browserId) latest = target;
    },
  });
  for (let index = 0; index < length; index += 1) {
    try {
      const call = field(calls, String(index));
      if (!isRecord(call)) continue;
      const tool = field(call, 'tool');
      const ok = field(call, 'ok');
      if (ok !== true) continue;
      let input = field(call, 'input');
      const data = field(call, 'data');
      if ((input !== undefined && !isRecord(input)) || (data !== undefined && !isRecord(data))) continue;
      if (tool === 'background_browser_open') input = browserInput(input, data, workspaceRoot);
      await router.observe({
        type: 'tool_result', sessionId, workspaceRoot, tool, input, ok, data,
        callId: `history-${index}`, status: field(call, 'status'), pending: field(call, 'pending'),
      });
    } catch {
      continue;
    }
  }
  return latest;
}

module.exports = { findHistoryPresentation };
