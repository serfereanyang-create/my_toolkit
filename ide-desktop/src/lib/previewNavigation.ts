import type { PreviewKind, PreviewTab } from '../types';

export { nextRovingTabId as nextPreviewTabId } from './rovingTabs';

export function isNativePreviewKind(kind: PreviewKind): boolean {
  return kind === 'pdf' || kind === 'html' || kind === 'web' || kind === 'browser';
}

export function chooseNativePreviewTabId(
  tabs: Array<Pick<PreviewTab, 'id' | 'kind'>>,
  currentId: string | null,
  activeTabId: string | null,
): string | null {
  if (currentId && tabs.some((tab) => tab.id === currentId && isNativePreviewKind(tab.kind))) return currentId;
  const active = tabs.find((tab) => tab.id === activeTabId);
  return active && isNativePreviewKind(active.kind) ? active.id : null;
}
