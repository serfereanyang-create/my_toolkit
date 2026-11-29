// One width budget for navigation, conversation and the active right pane.
export const MIN_CONVERSATION_WIDTH = 560;
export const MIN_AUX_WIDTH = 320;
export const PREVIEW_WIDTH_KEY = 'yoycode.layout.preview-width.v1';
const clamp = (n: number, min: number, max: number) => Math.round(Math.max(min, Math.min(max, n)));
const finite = (n: number, fallback: number) => Number.isFinite(n) ? n : fallback;
export function workspaceLayout(viewport: number, sidebar: number, hidden: boolean, aux: number | null) {
  const width = Math.max(1, Math.round(finite(viewport, 1280)));
  const preferredRail = clamp(finite(sidebar, 232), 200, 480);
  const hasAux = aux !== null;
  const drawer = width < preferredRail + MIN_CONVERSATION_WIDTH + (hasAux ? MIN_AUX_WIDTH : 0);
  const rail = drawer || hidden ? 0 : preferredRail;
  const overlay = hasAux && width < MIN_CONVERSATION_WIDTH + MIN_AUX_WIDTH;
  const maxAux = Math.max(MIN_AUX_WIDTH, Math.min(1000, width - rail - MIN_CONVERSATION_WIDTH));
  const defaultAux = clamp((width - rail) * .45, MIN_AUX_WIDTH, maxAux);
  const auxWidth = !hasAux ? 0 : overlay ? width : clamp(finite(aux!, defaultAux), MIN_AUX_WIDTH, maxAux);
  return { drawer, overlay, rail, auxWidth, maxAux, defaultAux, mainWidth: width - rail - (overlay ? 0 : auxWidth) };
}
export function readPreviewWidth(storage: Pick<Storage, 'getItem'>): number | null {
  try { const raw=storage.getItem(PREVIEW_WIDTH_KEY); if(raw===null)return null;const n=Number(raw);return Number.isFinite(n)&&n>=300&&n<=1000?Math.round(n):null; } catch { return null; }
}
