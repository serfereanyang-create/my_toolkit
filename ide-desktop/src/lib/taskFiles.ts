import type { AppState, ToolChatItem } from '../types';
import { sessionChangedFiles } from './state';

export type TaskFile = { path: string; name: string; source: 'read' | 'output' | 'changed'; added: number; removed: number; tabId?: string };
export type CurrentTaskFiles = { id: string; title: string; running: boolean; files: TaskFile[] };
const READ_TOOLS = new Set(['read_file', 'read_pdf', 'read_docx', 'read_xlsx', 'read_pptx']);
const OUTPUT_TOOLS = new Set(['write_file', 'edit_file', 'append_file', 'edit_lines', 'write_json', 'write_csv', 'create_docx', 'create_docx_table', 'create_xlsx', 'create_pptx', 'convert_to_pdf']);

export function taskFileKey(path: string, root: string) {
  const absolute = /^(?:[A-Za-z]:[\\/]|[\\/])/.test(path) ? path : `${root}/${path}`;
  const normalized = absolute.replace(/\\/g, '/').replace(/\/\.\//g, '/').replace(/\/{2,}/g, '/');
  return /^[A-Za-z]:/.test(normalized) || path.startsWith('\\\\') ? normalized.toLowerCase() : normalized;
}

export function taskFileSummary(files: TaskFile[]) {
  const edited = files.filter(file => file.source === 'changed' || file.source === 'output');
  return {
    editedCount: edited.length,
    totalCount: files.length,
    added: edited.reduce((total, file) => total + Math.max(0, file.added), 0),
    removed: edited.reduce((total, file) => total + Math.max(0, file.removed), 0),
  };
}

/** Derive the current request's real file ledger; unrelated repository files never enter it. */
export function currentTaskFiles(state: AppState) {
  let start = -1;
  for (let index = state.chat.length - 1; index >= 0; index--) {
    const item = state.chat[index];
    if (item.kind === 'user' && !item.internalTask && !/^You are executing one task from an approved project board\.\s*\nBoard goal:/.test(item.text)) { start = index; break; }
  }
  if (start < 0) return null;
  const request = state.chat[start];
  if (request.kind !== 'user') return null;
  const chat = state.chat.slice(start + 1);
  const files = new Map<string, TaskFile>();
  const add = (path: unknown, source: TaskFile['source'], added = 0, removed = 0) => {
    if (typeof path !== 'string' || !path.trim() || path.includes('\0') || /^https?:/i.test(path)) return;
    const clean = path.trim(), key = taskFileKey(clean, state.workspaceRoot);
    const prior = files.get(key);
    if (prior && source === 'read') return;
    files.set(key, { path: clean, name: clean.replace(/\\/g, '/').split('/').pop() || clean, source,
      added: added || prior?.added || 0, removed: removed || prior?.removed || 0 });
  };
  const toolFile = (step: ToolChatItem) => {
    if (step.status !== 'done' || step.ok !== true || step.cancelled) return;
    if (!step.input || typeof step.input !== 'object' || Array.isArray(step.input)) return;
    const input = step.input as Record<string, unknown>;
    if (READ_TOOLS.has(step.tool)) add(input.path, 'read');
    if (OUTPUT_TOOLS.has(step.tool)) add(input.path ?? input.output, 'output');
  };
  for (const item of chat) {
    if (item.kind === 'turn') item.steps.forEach(toolFile);
    else if (item.kind === 'tool') toolFile(item);
  }
  const changedChat = chat.filter(item => item.kind === 'turn' || item.kind === 'tool' && OUTPUT_TOOLS.has(item.tool) && item.ok === true && !item.cancelled);
  for (const file of sessionChangedFiles(changedChat)) add(file.path, 'changed', file.added, file.removed);
  for (const tab of state.preview.tabs) {
    if (tab.sessionId && tab.sessionId !== state.activeSessionId) continue;
    const file = files.get(taskFileKey(tab.descriptor.absolutePath, state.workspaceRoot));
    if (file) file.tabId = tab.id;
  }
  return { id: request.id, title: request.text.trim().split('\n')[0],
    running: chat.some(item => item.kind === 'turn' && item.endedAt === undefined) || state.agentStatus === 'starting',
    files: [...files.values()] };
}
