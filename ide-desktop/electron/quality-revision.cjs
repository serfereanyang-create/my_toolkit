'use strict';
const fs = require('node:fs/promises');
const path = require('node:path');
const crypto = require('node:crypto');
const git = require('./git.cjs');

const excluded = new Set(['.git', '.aicode', '.zcode', '.codex', '.opencode', 'node_modules']);
const isExcluded = relative => relative.replace(/\\/g, '/').split('/').some(part => excluded.has(part.toLowerCase()));
const inside = (root, target) => {
  const relative = path.relative(root, target);
  return relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
};

function createQualityRevisionService(options = {}) {
  const gitService = options.git ?? git;
  const maxFiles = options.maxFiles ?? 512;
  const maxFileBytes = options.maxFileBytes ?? 4 * 1024 * 1024;
  const maxTotalBytes = options.maxTotalBytes ?? 16 * 1024 * 1024;
  const pending = new Map();

  async function snapshot(root) {
    let branch;
    let head;
    let dirtyCount = 0;
    try {
      if (!root || !path.isAbsolute(root)) throw new Error('没有打开可检查的工作区');
      const canonicalRoot = await fs.realpath(root);
      const [status, history, index] = await Promise.all([
        gitService.getStatus(canonicalRoot), gitService.getLog(canonicalRoot, 1), gitService.getQualityIndexState(canonicalRoot),
      ]);
      if (!status.ok || !index.ok || (!history.ok && !status.unborn)) throw new Error('无法读取完整的 Git 工作区版本');
      const repositoryRoot = await fs.realpath(index.repositoryRoot);
      branch = status.branch;
      head = history.commits?.[0]?.hash ?? history.commits?.[0]?.shortHash;
      const fingerprint = crypto.createHash('sha256');
      fingerprint.update(JSON.stringify([canonicalRoot, branch, head]));
      for (const entry of index.entries.split('\0').filter(Boolean).sort()) {
        const relative = entry.slice(entry.indexOf('\t') + 1);
        const target = path.resolve(repositoryRoot, relative);
        if (inside(canonicalRoot, target) && !isExcluded(relative)) fingerprint.update(JSON.stringify(['index', entry]));
      }
      const dirty = new Map();
      for (const entry of [...(status.staged ?? []), ...(status.unstaged ?? []), ...(status.untracked ?? []).map(relative => ({ path: relative, index: '?', working: '?' }))]) {
        if (isExcluded(entry.path)) continue;
        const target = path.resolve(repositoryRoot, entry.path);
        if (!inside(canonicalRoot, target)) continue;
        fingerprint.update(JSON.stringify([entry.path, entry.originalPath, entry.index, entry.working]));
        dirty.set(entry.path, target);
      }
      dirtyCount = dirty.size;
      if (dirtyCount > maxFiles) throw new Error(`变更文件超过 ${maxFiles} 个，无法完整确认分析版本`);
      let totalBytes = 0;
      for (const [relative, target] of [...dirty].sort(([first], [second]) => first.localeCompare(second))) {
        fingerprint.update(JSON.stringify(relative));
        let stat;
        try { stat = await fs.lstat(target, { bigint: true }); }
        catch (error) {
          if (error.code === 'ENOENT') { fingerprint.update('deleted'); continue; }
          throw error;
        }
        if (stat.isSymbolicLink()) {
          fingerprint.update(JSON.stringify(['symlink', await fs.readlink(target)]));
          continue;
        }
        if (!stat.isFile()) throw new Error('变更清单包含目录或不支持的文件，无法完整确认分析版本');
        const canonicalFile = await fs.realpath(target);
        if (!inside(canonicalRoot, canonicalFile)) throw new Error('变更路径指向工作区外，无法确认分析版本');
        const size = Number(stat.size);
        if (size > maxFileBytes || totalBytes + size > maxTotalBytes) throw new Error('变更内容超过版本检查的读取上限');
        const handle = await fs.open(canonicalFile, 'r');
        try {
          const opened = await handle.stat({ bigint: true });
          if (opened.ino !== stat.ino || opened.dev !== stat.dev) throw new Error('版本检查期间文件已被替换');
          const buffer = Buffer.alloc(size + 1);
          let offset = 0;
          while (offset < buffer.length) {
            const { bytesRead } = await handle.read(buffer, offset, buffer.length - offset, offset);
            if (!bytesRead) break;
            offset += bytesRead;
          }
          const after = await handle.stat({ bigint: true });
          if (offset !== size || after.size !== stat.size || after.mtimeNs !== stat.mtimeNs || after.ctimeNs !== stat.ctimeNs) throw new Error('版本检查期间文件内容发生变化');
          fingerprint.update(JSON.stringify([offset, crypto.createHash('sha256').update(buffer.subarray(0, offset)).digest('hex')]));
          totalBytes += offset;
        } finally { await handle.close(); }
      }
      return { available: true, branch, head, dirtyCount, label: fingerprint.digest('hex') };
    } catch (error) {
      return { available: false, branch, head, dirtyCount, label: '', error: error instanceof Error ? error.message : String(error) };
    }
  }

  return {
    snapshot(root) {
      const key = typeof root === 'string' ? path.resolve(root) : '';
      if (!pending.has(key)) pending.set(key, snapshot(root).finally(() => pending.delete(key)));
      return pending.get(key);
    },
  };
}

module.exports = { createQualityRevisionService };
