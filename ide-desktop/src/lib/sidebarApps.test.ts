import { describe, expect, it } from 'vitest';
import { browserPreviewTab, filePreviewTab, normalizeSidebarUrl, retiredPreviewTabs, sidebarOpenTarget, sidebarStrategy } from './sidebarApps';
import { isNativePreviewKind } from './previewNavigation';

describe('sidebar applications', () => {
  it('normalizes website addresses and keeps explicit local web apps', () => {
    expect(normalizeSidebarUrl(' example.com/docs ')).toBe('https://example.com/docs');
    expect(normalizeSidebarUrl('http://127.0.0.1:8123/app')).toBe('http://127.0.0.1:8123/app');
    expect(normalizeSidebarUrl('localhost:5173/app')).toBe('http://localhost:5173/app');
    expect(normalizeSidebarUrl('127.0.0.1:5173')).toBe('http://127.0.0.1:5173/');
  });
  it.each(['', 'javascript:alert(1)', 'file:///C:/secret.txt', 'data:text/html,hi', 'https://user:password@example.com'])('refuses unsafe addresses: %s', address => {
    expect(() => normalizeSidebarUrl(address)).toThrow();
  });
  it('creates independently keyed browser panes', () => {
    const first = browserPreviewTab('https://example.com', 'browser-first');
    const second = browserPreviewTab('https://example.com', 'browser-second');
    expect(first.id).not.toBe(second.id);
    expect(first.kind).toBe('browser');
    expect(isNativePreviewKind(first.kind)).toBe(true);
    expect(sidebarStrategy(first.kind)).toBe('独立网页小窗');
  });
  it('media goes into a player, not a native browser or text editor', () => {
    const tab = filePreviewTab({ absolutePath: 'C:/chosen/音乐.wav', relativePath: '音乐.wav', name: '音乐.wav', ext: '.wav', kind: 'audio', size: 400, token: 'token', source: 'picked' });
    expect(tab.kind).toBe('audio');
    expect(isNativePreviewKind(tab.kind)).toBe(false);
    expect(tab.id).toBe('file-token');
    expect(tab.status).toBe('loading');
  });
  it('system-open uses real file paths for native files and current URLs for browsers', () => {
    const file = filePreviewTab({ absolutePath: 'C:/chosen/report.pdf', relativePath: 'report.pdf', name: 'report.pdf', ext: '.pdf', kind: 'pdf', size: 100, token: 'token' });
    file.currentUrl = 'yoycode-preview://token/report.pdf';
    expect(sidebarOpenTarget(file)).toBe('C:/chosen/report.pdf');
    const browser = browserPreviewTab('https://example.com', 'browser');
    browser.currentUrl = 'https://example.com/next';
    expect(sidebarOpenTarget(browser)).toBe('https://example.com/next');
  });
  it('reopening the same file retires the old token and native page identity', () => {
    const old = filePreviewTab({ absolutePath: 'C:/report.pdf', relativePath: 'report.pdf', name: 'report.pdf', ext: '.pdf', kind: 'pdf', size: 100, token: 'old' });
    const replacement = { ...old, descriptor: { ...old.descriptor, token: 'new' } };
    expect(retiredPreviewTabs([old], [replacement])).toEqual([old]);
    expect(retiredPreviewTabs([old], [{ ...old, status: 'ready' }])).toEqual([]);
  });
});
