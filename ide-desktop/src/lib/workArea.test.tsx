import { describe, expect, it, vi } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { presentationTab } from './workArea';
import { appReducer, initialState } from './state';
import { PreviewSidebar } from '../components/Preview/PreviewSidebar';
import type { WorkAreaPresentation } from './ipc';

vi.mock('./ipc', () => ({ desktop: { preview: {} } }));

const event = (patch: Partial<WorkAreaPresentation> = {}): WorkAreaPresentation => ({ kind: 'file', sessionId: 'active', workspaceRoot: 'C:/project', order: 1, descriptor: { absolutePath: 'C:/project/report.docx', relativePath: 'report.docx', name: 'report.docx', ext: '.docx', kind: 'docx', size: 100, token: 'token', source: 'artifact' }, ...patch });

describe('built-in results area', () => {
  it('automatically opens a successful document as the real document pane', () => {
    const tab = presentationTab(event())!;
    const state = appReducer({ ...initialState, activeSessionId: 'active' }, { type: 'preview/present', tab });
    expect(state.preview.open).toBe(true);
    expect(state.preview.tabs[0].kind).toBe('docx');
    expect(state.preview.activeTabId).toBe(tab.id);
  });

  it('refreshes one app-window screenshot tab and keeps other windows separate', () => {
    const first = event({ appFrame: { appId: 'app', windowId: 1 }, descriptor: { ...event().descriptor!, absolutePath: 'C:/project/first.png', kind: 'image', token: 'first' } });
    const second = { ...first, order: 2, descriptor: { ...first.descriptor!, absolutePath: 'C:/project/second.png', token: 'second' } };
    let state = appReducer({ ...initialState, activeSessionId: 'active' }, { type: 'preview/present', tab: presentationTab(first)! });
    state = appReducer(state, { type: 'preview/present', tab: presentationTab(second)! });
    expect(state.preview.tabs).toHaveLength(1);
    expect(state.preview.tabs[0].descriptor.token).toBe('second');
    expect(state.preview.tabs[0].title).toBe('应用截图');
    expect(state.preview.tabs[0].revision).toBe(1);
    const other = presentationTab({ ...second, appFrame: { appId: 'app', windowId: 2 } })!;
    expect(other.id).not.toBe(state.preview.tabs[0].id);
    expect(presentationTab({ ...second, sessionId: 'other' })!.id).not.toBe(state.preview.tabs[0].id);
  });
  it('updates one document in place while preserving chosen width and zoom', () => {
    const tab = presentationTab(event())!;
    const state = { ...initialState, activeSessionId: 'active', preview: { ...initialState.preview, width: 630, open: true, activeTabId: tab.id, tabs: [{ ...tab, zoom: 1.75 }] } };
    const next = appReducer(state, { type: 'preview/present', tab: { ...tab, descriptor: { ...tab.descriptor, token: 'next-token' } } });
    expect(next.preview.tabs).toHaveLength(1);
    expect(next.preview.tabs[0].revision).toBe(1);
    expect(next.preview.tabs[0].zoom).toBe(1.75);
    expect(next.preview.width).toBe(630);
  });
  it('a background conversation cannot replace the result on screen', () => {
    const state = { ...initialState, activeSessionId: 'active' };
    expect(appReducer(state, { type: 'preview/present', tab: presentationTab(event({ sessionId: 'other' }))! })).toBe(state);
  });
  it('a delayed result can be retained without reopening or stealing selection', () => {
    const tab = presentationTab(event())!;
    const state = appReducer({ ...initialState, activeSessionId: 'active' }, { type: 'preview/present', tab, reveal: false });
    expect(state.preview.open).toBe(false);
    expect(state.preview.activeTabId).toBe(null);
    expect(state.preview.tabs).toHaveLength(1);
  });
  it('switching chats releases only automatically followed results', () => {
    const tab = presentationTab(event())!;
    const manual = { ...tab, id: 'manual', sessionId: undefined };
    const state = { ...initialState, activeSessionId: 'active', preview: { ...initialState.preview, open: true, activeTabId: tab.id, tabs: [tab, manual] } };
    const next = appReducer(state, { type: 'chat/load', sessionId: 'other', chat: [] });
    expect(next.preview.tabs.map(item => item.id)).toEqual(['manual']);
  });
  it('uses the controlled page identity instead of opening a second URL', () => {
    const tab = presentationTab(event({ kind: 'browser', browserId: 'controlled-page', path: 'C:/project/index.html', url: 'file:///C:/project/index.html', descriptor: undefined }))!;
    expect(tab.kind).toBe('live');
    expect(tab.liveBrowser?.browserId).toBe('controlled-page');
    expect(tab.liveBrowser?.sessionId).toBe('active');
  });
  it('restores an ended historical application without a live connection', () => {
    const tab = presentationTab(event({ kind: 'browser', browserId: 'old-page', descriptor: undefined, closed: true }))!;
    expect(tab.kind).toBe('live');
    expect(tab.liveClosed).toBe(true);
    expect(tab.webUrl).toBeUndefined();
  });
  it('shows a compact generic launcher before any result exists', () => {
    const html = renderToStaticMarkup(<PreviewSidebar open width={420} tabs={[]} activeTabId={null} layout="single" dispatch={() => {}} workspaceRoot="C:/project" />);
    expect((html.match(/sidebar-app-card/g) ?? []).length).toBe(0);
    expect(html).toContain('打开文件');
    expect(html).toContain('打开网页');
    expect(html).not.toContain('Word');
    expect(html).not.toContain('视频播放器');
  });
  it('records closure while hidden so reopening does not reconnect to a deleted page', () => {
    const tab = presentationTab(event({ kind: 'browser', browserId: 'page', descriptor: undefined }))!;
    const state = { ...initialState, activeSessionId: 'active', preview: { ...initialState.preview, tabs: [tab], activeTabId: tab.id, open: false } };
    const next = appReducer(state, { type: 'preview/browserClosed', sessionId: 'active', browserId: 'page' });
    expect(next.preview.tabs[0].liveClosed).toBe(true);
    expect(next.preview.open).toBe(false);
  });
});
