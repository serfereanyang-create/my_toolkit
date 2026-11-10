import { mkdir, rename, stat } from 'node:fs/promises';
import { dirname } from 'node:path';
import { isCredentialPath, resolveWorkspacePath } from '../safety/policy.js';
import { resolveDesktopPath } from './docx.js';
import type { ToolDefinition } from './types.js';

export const renameFileTool: ToolDefinition<{ from: string; to: string }> = {
  name: 'rename_file',
  description: 'Rename or move a file. Supports workspace-relative paths and desktop/... paths. Refuses to overwrite an existing target.',
  inputHint: '{ "from": "desktop/新建文档.docx", "to": "desktop/测试文档.docx" }',
  risk: 'write',
  validate(input) {
    if (typeof input !== 'object' || input === null || Array.isArray(input)) throw new Error('expected an object');
    const record = input as Record<string, unknown>;
    if (typeof record.from !== 'string' || !record.from.trim()) throw new Error('from is required');
    if (typeof record.to !== 'string' || !record.to.trim()) throw new Error('to is required');
    return { from: record.from.trim(), to: record.to.trim() };
  },
  async execute(input, context) {
    const from = resolvePath(context.workspaceRoot, input.from);
    const to = resolvePath(context.workspaceRoot, input.to);
    if (isCredentialPath(from) || isCredentialPath(to)) {
      throw new Error('Refusing to rename a credential store');
    }
    const targetExists = await stat(to).then(() => true, (error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return false;
      throw error;
    });
    // rename(2) replaces an existing target on POSIX and Windows, while the
    // checkpoint's undo only moves `to` back to `from` — the old target's
    // contents were gone for good. Refuse instead of exposing an overwrite
    // whose undo cannot restore what it replaced.
    if (targetExists) {
      throw new Error(`Target already exists: ${input.to}. rename_file does not overwrite existing files.`);
    }
    const checkpoint = await context.checkpoints?.beforeRename(from, to);
    await mkdir(dirname(to), { recursive: true });
    await rename(from, to);
    await context.checkpoints?.confirm(checkpoint);
    // `path` = the resulting (new) path and `checkpointId` = the undo entry, so
    // rename_file shows up in the "changed files / undo" rollup like the other
    // write tools that already return { path, checkpointId }.
    return { ok: true, output: `Renamed ${from} -> ${to}`, data: { from, to, path: to, checkpointId: checkpoint?.id } };
  },
};

function resolvePath(workspaceRoot: string, path: string) {
  const normalized = path.replace(/\\/g, '/').toLowerCase();
  if (normalized.startsWith('desktop/') || normalized === 'desktop') return resolveDesktopPath(path);
  return resolveWorkspacePath(workspaceRoot, path);
}
