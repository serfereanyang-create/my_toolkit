'use strict';
const path = require('node:path');
const { createSidebarFileService } = require('./sidebar-files.cjs');
const { createArtifactPresentationRouter } = require('./artifact-presentation.cjs');
const { findHistoryPresentation } = require('./artifact-history.cjs');

function createWorkAreaService({ workspaceRoot, previewService, backgroundBrowser, showOpenDialog, openPath, openExternal, onPresentation, loadSession }) {
  const files = createSidebarFileService({ workspaceRoot, previewService, showOpenDialog, openPath, openExternal });
  const watches = new Map();
  const versions = new Map();
  const latest = new Map();
  const liveFiles = new Map();
  const announcedBrowsers = new Set();
  const restorations = new Map();
  const liveRevisions = new Map();
  const pendingPresentations = new Map();
  let generation = 0;
  let order = 0;
  let suspended = false;
  const sameRoot = (left, right) => typeof left === 'string' && typeof right === 'string' && path.resolve(left).toLowerCase() === path.resolve(right).toLowerCase();
  const fileKey = (target, filePath) => JSON.stringify([target.sessionId, path.resolve(target.workspaceRoot, filePath).toLowerCase()]);
  function remember(target, sequence) {
    const previous = latest.get(target.sessionId);
    if (previous && previous.order > sequence) return;
    latest.delete(target.sessionId);
    latest.set(target.sessionId, { target, order: sequence });
    if (latest.size > 64) latest.delete(latest.keys().next().value);
  }

  async function present(target, restored = false) {
    if (suspended || !sameRoot(target.workspaceRoot, workspaceRoot())) return false;
    const started = generation;
    const revision = liveRevisions.get(target.sessionId) || 0;
    const sequence = ++order;
    const resource = `${target.sessionId}:${target.kind === 'file' ? target.path : target.browserId}`;
    const reveal = restored || target.tool === 'background_browser_open' || (target.kind === 'browser' && !announcedBrowsers.has(resource)) || versions.get(resource)?.reveal === true;
    const savedOrder = latest.get(target.sessionId)?.order ?? sequence;
    const closesLatest = () => !latest.has(target.sessionId) || latest.get(target.sessionId).target.browserId === target.browserId;
    const isCurrent = () => started === generation && versions.get(resource)?.sequence === sequence
      && sameRoot(target.workspaceRoot, workspaceRoot()) && (!restored || revision === (liveRevisions.get(target.sessionId) || 0));
    const presentClosed = () => {
      announcedBrowsers.delete(resource);
      if (closesLatest()) remember(target, savedOrder);
      onPresentation({ kind: 'browser-closed', sessionId: target.sessionId, workspaceRoot: target.workspaceRoot, browserId: target.browserId, order: sequence, reveal: false });
    };
    versions.set(resource, { sequence, reveal });
    try {
    if (target.kind === 'file' || (target.kind === 'browser-close' && target.path)) {
      const descriptor = await files.describeArtifact(target.path);
      if (!isCurrent()) { previewService.revokeToken(descriptor.token); return false; }
      const fileResource = fileKey(target, descriptor.absolutePath);
      const liveBrowserId = liveFiles.get(fileResource);
      if (target.kind === 'browser-close' && liveBrowserId && liveBrowserId !== target.browserId) {
        previewService.revokeToken(descriptor.token);
        presentClosed();
        return true;
      }
      liveFiles.delete(fileResource);
      if (target.kind === 'file' || closesLatest()) remember(target, target.kind === 'file' ? sequence : savedOrder);
      onPresentation({ kind: 'file', sessionId: target.sessionId, workspaceRoot: target.workspaceRoot, descriptor, path: descriptor.absolutePath, order: sequence, reveal: target.kind === 'file' || restored, ...(target.appFrame ? { appFrame: target.appFrame } : {}) });
    } else if (target.kind === 'browser') {
      const info = await backgroundBrowser.getPresentationInfo({ sessionId: target.sessionId, browserId: target.browserId, workspaceRoot: target.workspaceRoot });
      if (!isCurrent()) return false;
      remember(target, sequence);
      announcedBrowsers.add(resource);
      if (announcedBrowsers.size > 256) announcedBrowsers.delete(announcedBrowsers.values().next().value);
      const absolutePath = target.path ? path.resolve(target.workspaceRoot, target.path) : undefined;
      if (absolutePath) liveFiles.set(fileKey(target, absolutePath), target.browserId);
      onPresentation({ kind: 'browser', sessionId: target.sessionId, workspaceRoot: target.workspaceRoot, browserId: target.browserId, url: info.url, path: absolutePath, order: sequence, reveal });
    } else if (target.kind === 'browser-close') {
      presentClosed();
    } else if (target.kind === 'browser-ended') {
      remember(target, sequence);
      onPresentation({ kind: 'browser', sessionId: target.sessionId, workspaceRoot: target.workspaceRoot, browserId: target.browserId, closed: true, order: sequence, reveal: restored });
    }
    return true;
    } finally { if (versions.get(resource)?.sequence === sequence) versions.delete(resource); }
  }
  function presentLive(target) {
    liveRevisions.set(target.sessionId, (liveRevisions.get(target.sessionId) || 0) + 1);
    const active = pendingPresentations.get(target.sessionId) || new Set();
    pendingPresentations.set(target.sessionId, active);
    const pending = present(target).finally(() => {
      active.delete(pending);
      if (!active.size && pendingPresentations.get(target.sessionId) === active) {
        pendingPresentations.delete(target.sessionId);
        if (!restorations.has(target.sessionId)) liveRevisions.delete(target.sessionId);
      }
    });
    active.add(pending);
    return pending;
  }
  const router = createArtifactPresentationRouter({ onTarget: presentLive });

  function unwatch(requestId) {
    const watch = watches.get(requestId);
    if (!watch) return;
    watch.cancelled = true;
    watch.unsubscribe?.();
    watches.delete(requestId);
  }

  async function watch(request, onFrame) {
    if (!request || typeof request.requestId !== 'string' || !/^[\w-]{1,128}$/.test(request.requestId)) throw new Error('无效的显示请求');
    if (suspended || !sameRoot(request.workspaceRoot, workspaceRoot())) throw new Error('工作区已切换');
    unwatch(request.requestId);
    const current = { cancelled: false, unsubscribe: null };
    watches.set(request.requestId, current);
    try {
      const unsubscribe = await backgroundBrowser.watchPresentation(request, frame => {
        if (!current.cancelled && watches.get(request.requestId) === current && sameRoot(request.workspaceRoot, workspaceRoot())) onFrame({ ...frame, requestId: request.requestId });
      });
      current.unsubscribe = unsubscribe;
      if (current.cancelled || watches.get(request.requestId) !== current) unsubscribe();
    } catch (error) { unwatch(request.requestId); throw error; }
  }

  function clear() {
    generation += 1;
    suspended = true;
    versions.clear();
    latest.clear();
    liveFiles.clear();
    announcedBrowsers.clear();
    restorations.clear();
    liveRevisions.clear();
    pendingPresentations.clear();
    router.clearWorkspace?.();
    for (const requestId of watches.keys()) unwatch(requestId);
  }

  return {
    files,
    restore(sessionId) {
      if (suspended || typeof sessionId !== 'string' || !sessionId) return Promise.resolve({ ok: true, restored: false });
      if (restorations.has(sessionId)) return restorations.get(sessionId);
      const started = generation;
      const root = workspaceRoot();
      const pending = (async () => {
        try {
          let recovered;
          let historyRead = false;
          let historyFailure;
          for (;;) {
            while (pendingPresentations.get(sessionId)?.size) {
              await Promise.allSettled([...pendingPresentations.get(sessionId)]);
              if (started !== generation || suspended || !sameRoot(root, workspaceRoot())) return { ok: true, restored: false };
            }
            if (started !== generation || suspended || !sameRoot(root, workspaceRoot())) return { ok: true, restored: false };
            let target = latest.get(sessionId)?.target;
            if (!target && !historyRead && typeof loadSession === 'function') {
              historyRead = true;
              const revision = liveRevisions.get(sessionId) || 0;
              try {
                const record = await loadSession(sessionId);
                if (started !== generation || suspended || !sameRoot(root, workspaceRoot())) return { ok: true, restored: false };
                recovered = await findHistoryPresentation(record, { sessionId, workspaceRoot: root });
              } catch (error) {
                if (revision !== (liveRevisions.get(sessionId) || 0)) { historyFailure = error; continue; }
                if (error?.code === 'ENOENT') return { ok: true, restored: false };
                throw error;
              }
              continue;
            }
            if (!target && recovered) {
              target = recovered.kind === 'file' || recovered.path
                ? { ...recovered, kind: 'file' }
                : { ...recovered, kind: 'browser-ended' };
            }
            if (!target) {
              if (historyFailure) throw historyFailure;
              return { ok: true, restored: false };
            }
            if (!sameRoot(target.workspaceRoot, workspaceRoot())) return { ok: true, restored: false };
            const revision = liveRevisions.get(sessionId) || 0;
            try {
              if (await present(target, true)) return { ok: true, restored: true };
            } catch (error) {
              if (revision !== (liveRevisions.get(sessionId) || 0)) continue;
              throw error;
            }
            if (revision === (liveRevisions.get(sessionId) || 0)) return { ok: true, restored: false };
          }
        } catch (error) {
          if (started !== generation || suspended || !sameRoot(root, workspaceRoot())) return { ok: true, restored: false };
          return { ok: false, error: error instanceof Error ? error.message : String(error) };
        }
      })().finally(() => {
        if (restorations.get(sessionId) === pending) {
          restorations.delete(sessionId);
          if (!pendingPresentations.get(sessionId)?.size) liveRevisions.delete(sessionId);
        }
      });
      restorations.set(sessionId, pending);
      return pending;
    },
    observe(event) {
      if (suspended || event.background === true || !sameRoot(event.workspaceRoot, workspaceRoot())) return Promise.resolve();
      return Promise.resolve().then(() => router.observe(event)).catch(error => { console.warn('[work-area]', error instanceof Error ? error.message : String(error)); });
    },
    watch,
    unwatch,
    clear,
    activateWorkspace() { clear(); suspended = false; },
    dispose: clear,
  };
}

module.exports = { createWorkAreaService };
