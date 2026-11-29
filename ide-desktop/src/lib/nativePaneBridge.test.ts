import { beforeEach, describe, expect, it, vi } from 'vitest';
import { desktop } from './ipc';
import { nativePaneBridge } from './nativePaneBridge';

vi.mock('./ipc', () => ({ desktop: { preview: {
  showPane: vi.fn(async () => ({ ok: true })),
  reloadPane: vi.fn(async () => ({ ok: true })),
  hidePane: vi.fn(async () => ({ ok: true })),
  closePane: vi.fn(async () => ({ ok: true })),
  stopPane: vi.fn(async () => ({ ok: true })),
} } }));

beforeEach(() => { vi.clearAllMocks(); });

describe('retained native pane revisions', () => {
  it('retains a browser on remount but reloads a document changed while hidden', async () => {
    await nativePaneBridge.show('changed-file', 'yoycode-preview://token/report.pdf', undefined, 0);
    await nativePaneBridge.hide('changed-file');
    await nativePaneBridge.show('changed-file', 'yoycode-preview://token/report.pdf', undefined, 1);
    expect(desktop.preview.reloadPane).toHaveBeenCalledTimes(1);
    expect(desktop.preview.reloadPane).toHaveBeenCalledWith('changed-file');
    await nativePaneBridge.show('changed-file', 'yoycode-preview://token/report.pdf', undefined, 1);
    expect(desktop.preview.reloadPane).toHaveBeenCalledTimes(1);
  });
  it('explicit same-port retry reloads a failed native page', async () => {
    vi.mocked(desktop.preview.showPane).mockResolvedValueOnce({ ok: false, error: 'failed load' });
    expect((await nativePaneBridge.show('failed-runtime', 'http://127.0.0.1:5173/', 5173, 0)).ok).toBe(false);
    await nativePaneBridge.show('failed-runtime', 'http://127.0.0.1:5173/', 5173, 1);
    expect(desktop.preview.reloadPane).toHaveBeenCalledTimes(1);
    expect(desktop.preview.reloadPane).toHaveBeenCalledWith('failed-runtime');
  });
  it('closing a pane clears its revision history', async () => {
    await nativePaneBridge.show('closed-file', 'yoycode-preview://token/report.pdf', undefined, 2);
    await nativePaneBridge.close('closed-file');
    await nativePaneBridge.show('closed-file', 'yoycode-preview://token/report.pdf', undefined, 3);
    expect(desktop.preview.reloadPane).not.toHaveBeenCalled();
    expect(desktop.preview.closePane).toHaveBeenCalledWith('closed-file');
  });
  it('a changed URL navigates once without a redundant reload', async () => {
    await nativePaneBridge.show('new-server', 'http://127.0.0.1:5173/', 5173, 0);
    await nativePaneBridge.show('new-server', 'http://127.0.0.1:5174/', 5174, 1);
    expect(desktop.preview.reloadPane).not.toHaveBeenCalled();
  });

  it('passes null for a local HTML preview with no runtime port', async () => {
    await nativePaneBridge.show('html-pane', 'yoycode-preview://token/index.html', null, 0);
    expect(desktop.preview.showPane).toHaveBeenCalledWith('html-pane', 'yoycode-preview://token/index.html', null);
  });

  for (const action of ['stop', 'close'] as const) {
    it(`does not reload from an old show completion after ${action}`, async () => {
      const id = `late-show-${action}`;
      await nativePaneBridge.show(id, 'http://127.0.0.1:5173/', 5173, 0);
      let resolve!: (value: { ok: boolean }) => void;
      vi.mocked(desktop.preview.showPane).mockImplementationOnce(() => new Promise(done => { resolve = done; }));
      const showing = nativePaneBridge.show(id, 'http://127.0.0.1:5173/', 5173, 1);
      await nativePaneBridge[action](id);
      if (action === 'close') await nativePaneBridge.show(id, 'http://127.0.0.1:5173/', 5173, 2);
      resolve({ ok: true });
      await showing;
      expect(desktop.preview.reloadPane).not.toHaveBeenCalled();
    });
  }
});
