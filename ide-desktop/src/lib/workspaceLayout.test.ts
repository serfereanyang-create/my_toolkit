import { describe, expect, it } from 'vitest';
import { workspaceLayout, readPreviewWidth, PREVIEW_WIDTH_KEY } from './workspaceLayout';

describe('workspace column budget', () => {
  it('preserves a readable conversation across window sizes and old oversized preferences', () => {
    for (let width = 560; width <= 2000; width += 7) {
      for (const sidebar of [200, 232, 480, 900, NaN]) for (const aux of [null, 300, 420, 1000, NaN]) for (const hidden of [false, true]) {
        const result = workspaceLayout(width, sidebar, hidden, aux);
        expect(result.mainWidth).toBeGreaterThanOrEqual(560);
        expect(result.rail + result.mainWidth + (result.overlay ? 0 : result.auxWidth)).toBe(width);
        if (aux !== null && !result.overlay) expect(result.auxWidth).toBeGreaterThanOrEqual(320);
        if (hidden || result.drawer) expect(result.rail).toBe(0);
      }
    }
  });
  it('uses an overlay only when two usable content columns cannot fit', () => {
    expect(workspaceLayout(879, 232, false, 600).overlay).toBe(true);
    expect(workspaceLayout(880, 232, false, 600)).toMatchObject({overlay:false,drawer:true,mainWidth:560,auxWidth:320});
  });
  it('restores navigation automatically when enough space returns', () => {
    expect(workspaceLayout(1111, 232, false, 600).drawer).toBe(true);
    expect(workspaceLayout(1112, 232, false, 600)).toMatchObject({drawer:false,rail:232,auxWidth:320,mainWidth:560});
    expect(workspaceLayout(792, 232, false, null).drawer).toBe(false);
    expect(workspaceLayout(791, 232, false, null).drawer).toBe(true);
  });
  it('caps only the visible pane without rewriting the saved width', () => {
    expect(workspaceLayout(1000,232,false,900).auxWidth).toBe(440);
    expect(workspaceLayout(1920,232,false,900).auxWidth).toBe(900);
  });
  it('starts a new layout with a balanced preview proportion', () => {
    expect(workspaceLayout(1440,232,false,NaN).auxWidth).toBe(544);
  });
  it('keeps tiny and invalid viewports finite and contained', () => {
    for (const width of [0,1,300,NaN,Infinity]) {
      const result=workspaceLayout(width,Infinity,false,NaN);
      expect(Number.isFinite(result.mainWidth)).toBe(true);
      expect(result.mainWidth).toBeGreaterThan(0);
    }
  });
});
describe('preview size persistence', () => {
  it('rejects invalid old values rather than poisoning the grid', () => {
    for(const raw of [null,'','0','NaN','Infinity','-500','1001','{}']) expect(readPreviewWidth({getItem:()=>raw})).toBeNull();
    expect(readPreviewWidth({getItem:key=>key===PREVIEW_WIDTH_KEY?'544':null})).toBe(544);
    expect(readPreviewWidth({getItem:()=>{throw Error('unavailable')}})).toBeNull();
  });
});
