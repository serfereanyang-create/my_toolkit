'use strict';
const path = require('node:path');
const fs = require('node:fs/promises');
const crypto = require('node:crypto');
const { kindForPath, resolveWorkspacePath } = require('./preview-policy.cjs');

const FILTERS = {
  word: { name: 'Word 文档', extensions: ['docx', 'doc', 'odt', 'rtf'] },
  excel: { name: 'Excel 表格', extensions: ['xlsx', 'xls', 'ods'] },
  powerpoint: { name: 'PowerPoint 演示文稿', extensions: ['pptx', 'ppt', 'odp'] },
  video: { name: '视频', extensions: ['mp4', 'webm', 'mov', 'm4v'] },
  audio: { name: '音频', extensions: ['mp3', 'wav', 'm4a', 'ogg', 'opus', 'flac', 'weba'] },
  file: { name: '可内嵌文件', extensions: ['docx', 'xlsx', 'pptx', 'pdf', 'png', 'jpg', 'jpeg', 'webp', 'gif', 'svg', 'html', 'htm', 'mp4', 'webm', 'mov', 'm4v', 'mp3', 'wav', 'm4a', 'ogg', 'opus', 'flac', 'weba', 'doc', 'xls', 'ppt'] },
};

function createSidebarFileService({ workspaceRoot, previewService, showOpenDialog, openPath, openExternal }) {
  const selectedTokens = new Set();
  async function describeArtifact(filePath) {
    const root = workspaceRoot();
    const absolutePath = await fs.realpath(path.resolve(root, filePath));
    const info = await fs.stat(absolutePath);
    const kind = kindForPath(absolutePath);
    if (!info.isFile() || kind === 'text') throw new Error('这个结果没有可显示的内容');
    if (root !== workspaceRoot()) throw new Error('工作区已切换');
    const descriptor = { absolutePath, relativePath: path.basename(absolutePath), name: path.basename(absolutePath), ext: path.extname(absolutePath).toLowerCase(), kind, size: info.size, token: crypto.randomBytes(20).toString('hex'), source: 'artifact' };
    previewService.registerToken(descriptor.token, { workspaceRoot: root, fileRoot: path.dirname(absolutePath), absolutePath, kind, userSelected: true });
    selectedTokens.add(descriptor.token);
    return descriptor;
  }
  async function pick(category) {
    const filter = FILTERS[category];
    if (!filter) return { files: [], error: '不支持的文件类别' };
    const root = workspaceRoot();
    const selection = await showOpenDialog({ title: `在小窗中打开${filter.name}`, properties: ['openFile', 'multiSelections'], filters: [filter] });
    if (selection.canceled) return { canceled: true, files: [] };
    if (root !== workspaceRoot()) return { files: [], error: '工作区已切换，请重新选择文件' };
    const prepared = [];
    for (const selected of selection.filePaths.slice(0, 12)) {
      const absolutePath = await fs.realpath(selected);
      const info = await fs.stat(absolutePath);
      const kind = kindForPath(absolutePath);
      if (!info.isFile() || kind === 'text' || !filter.extensions.includes(path.extname(absolutePath).slice(1).toLowerCase())) {
        return { files: [], error: `无法预览所选文件：${path.basename(absolutePath)}` };
      }
      prepared.push({ absolutePath, relativePath: path.basename(absolutePath), name: path.basename(absolutePath), ext: path.extname(absolutePath).toLowerCase(), kind, size: info.size, token: crypto.randomBytes(20).toString('hex'), source: 'picked' });
    }
    if (root !== workspaceRoot()) return { files: [], error: '工作区已切换，请重新选择文件' };
    for (const descriptor of prepared) {
      previewService.registerToken(descriptor.token, { workspaceRoot: root, fileRoot: path.dirname(descriptor.absolutePath), absolutePath: descriptor.absolutePath, kind: descriptor.kind, userSelected: true });
      selectedTokens.add(descriptor.token);
    }
    return { files: prepared };
  }

  function selectedEntry(token, relativePath) {
    const entry = previewService.getTokenEntry(token);
    if (!entry?.userSelected || entry.workspaceRoot !== workspaceRoot()) return null;
    if (relativePath !== path.basename(entry.absolutePath)) throw new Error('文件与选择授权不匹配');
    return entry;
  }

  async function open(target) {
    if (typeof target !== 'string' || !target.trim()) return { ok: false, error: '没有可打开的文件或网址' };
    if (/^https?:\/\//i.test(target)) {
      const url = new URL(target);
      if (url.username || url.password) return { ok: false, error: '网址中不能包含用户名或密码' };
      await openExternal(url.href);
      return { ok: true };
    }
    const root = workspaceRoot();
    let absolutePath;
    try { absolutePath = (await resolveWorkspacePath(target, root)).path; }
    catch {
      absolutePath = await fs.realpath(target);
      const granted = [...selectedTokens].some(token => {
        const entry = previewService.getTokenEntry(token);
        if (!entry) selectedTokens.delete(token);
        return entry?.workspaceRoot === root && entry?.absolutePath === absolutePath;
      });
      if (!granted) return { ok: false, error: '请先通过小窗文件选择器选择这个文件' };
    }
    const kind = kindForPath(absolutePath);
    if (kind === 'text') return { ok: false, error: '此入口只打开文档、媒体或网页文件' };
    const error = await openPath(absolutePath);
    return error ? { ok: false, error } : { ok: true };
  }

  return { pick, describeArtifact, selectedEntry, open };
}

module.exports = { createSidebarFileService, FILTERS };
