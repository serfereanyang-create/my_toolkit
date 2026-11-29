import type { WorkAreaPresentation } from './ipc';
import type { PreviewTab } from '../types';
import { filePreviewTab } from './sidebarApps';

export function presentationTab(event: WorkAreaPresentation): PreviewTab | null {
  if (!event.sessionId || !event.workspaceRoot) return null;
  if (event.kind === 'file' && event.descriptor) {
    if (event.appFrame) return {
      ...filePreviewTab(event.descriptor), id: `app-frame-${event.sessionId}-${event.appFrame.appId}-${event.appFrame.windowId ?? 'main'}`,
      title: '应用截图', sessionId: event.sessionId,
    };
    return { ...filePreviewTab(event.descriptor), id: `result-${event.descriptor.absolutePath.replace(/\\/g, '/').toLowerCase()}`, sessionId: event.sessionId };
  }
  if (event.kind !== 'browser' || !event.browserId) return null;
  const name = event.path?.replace(/\\/g, '/').split('/').at(-1) || '操作画面';
  return {
    id: event.path ? `result-${event.path.replace(/\\/g, '/').toLowerCase()}` : `live-${event.sessionId}-${event.browserId}`,
    title: name, kind: 'live', sessionId: event.sessionId, liveClosed: event.closed === true,
    descriptor: { absolutePath: event.path || event.url || '', relativePath: '', name, ext: '', kind: 'live', size: 0, token: '' },
    liveBrowser: { sessionId: event.sessionId, browserId: event.browserId, workspaceRoot: event.workspaceRoot },
    webUrl: event.url, status: 'loading', zoom: 1, fitWidth: true,
  };
}
