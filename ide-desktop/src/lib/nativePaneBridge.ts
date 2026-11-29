import { desktop } from './ipc';
import type { PreviewTab } from '../types';

export const nativePaneId = (tab: PreviewTab) => `sidebar-${tab.descriptor.token || tab.id}`;
const requestedRevisions = new Map<string, { url: string; revision: number }>();
function invalidatePendingShow(id: string) {
  const current = requestedRevisions.get(id);
  if (current) requestedRevisions.set(id, { ...current });
}

export const nativePaneBridge = {
  async show(id: string, url: string, port?: number | 'browser' | null, revision = 0) {
    const previous = requestedRevisions.get(id);
    const request = { url, revision };
    requestedRevisions.set(id, request);
    const result = typeof desktop.preview.showPane === 'function' ? await desktop.preview.showPane(id, url, port) : await desktop.preview.show(url, port === 'browser' ? undefined : port ?? undefined);
    if (result.ok && requestedRevisions.get(id) === request && previous?.url === url && previous.revision !== revision) return await nativePaneBridge.reload(id);
    return result;
  },
  bounds(id: string, bounds: { x: number; y: number; width: number; height: number }) { return typeof desktop.preview.setPaneBounds === 'function' ? desktop.preview.setPaneBounds(id, bounds) : desktop.preview.setBounds(bounds); },
  hide(id: string) { return typeof desktop.preview.hidePane === 'function' ? desktop.preview.hidePane(id) : desktop.preview.hide(); },
  close(id: string) { requestedRevisions.delete(id); return typeof desktop.preview.closePane === 'function' ? desktop.preview.closePane(id) : desktop.preview.hide(); },
  back(id: string) { invalidatePendingShow(id); return typeof desktop.preview.backPane === 'function' ? desktop.preview.backPane(id) : desktop.preview.back(); },
  forward(id: string) { invalidatePendingShow(id); return typeof desktop.preview.forwardPane === 'function' ? desktop.preview.forwardPane(id) : desktop.preview.forward(); },
  reload(id: string) { invalidatePendingShow(id); return typeof desktop.preview.reloadPane === 'function' ? desktop.preview.reloadPane(id) : desktop.preview.reload(); },
  stop(id: string) { invalidatePendingShow(id); return desktop.preview.stopPane(id); },
  annotate(id: string, active: boolean) {
    const action = active ? 'start' as const : 'stop' as const;
    return typeof desktop.preview.annotationPane === 'function'
      ? desktop.preview.annotationPane(id, action)
      : desktop.preview.annotation(action);
  },
  annotationState(id: string) {
    return typeof desktop.preview.annotationStatePane === 'function'
      ? desktop.preview.annotationStatePane(id)
      : desktop.preview.annotationState();
  },
};
