import { createRequire } from 'node:module';
import { afterAll, afterEach, beforeEach, expect, it, vi } from 'vitest';
import { act, useReducer } from 'react';
import type { Root } from 'react-dom/client';
import { desktop, type WorkAreaPresentation } from './ipc';
import { useWorkArea } from './useWorkArea';
import { appReducer, initialState, type AppAction } from './state';
import { appNotice } from '../components/ToastLayer';

vi.mock('./ipc', () => ({ desktop: { preview: { onPresentation: vi.fn(), restorePresentation: vi.fn() } } }));
vi.mock('../components/ToastLayer', () => ({ appNotice: vi.fn() }));
const { JSDOM } = createRequire(import.meta.url)('jsdom');
const dom = new JSDOM('<html><body></body></html>', { url: 'http://localhost' });
vi.stubGlobal('window', dom.window);
vi.stubGlobal('document', dom.window.document);
vi.stubGlobal('navigator', dom.window.navigator);
vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
const { createRoot } = await import('react-dom/client');
let root: Root;
let container: HTMLDivElement;
let listener: (event: WorkAreaPresentation) => void;
let dispatch: (event: AppAction) => void;
let saved: WorkAreaPresentation | undefined;
const word: WorkAreaPresentation = { kind: 'file', sessionId: 'A', workspaceRoot: 'C:/project', order: 2, reveal: true, descriptor: { name: 'Word.docx', absolutePath: 'C:/project/Word.docx', relativePath: 'Word.docx', ext: '.docx', kind: 'docx', token: 'file', size: 12 } };

function Harness() {
  const [state, update] = useReducer(appReducer, { ...initialState, workspaceRoot: 'C:/project', activeSessionId: 'A' });
  dispatch = update;
  useWorkArea(state.workspaceRoot, state.activeSessionId, update);
  const active = state.preview.tabs.find(tab => tab.id === state.preview.activeTabId);
  return <div data-kind={active?.kind}>{active?.title || 'empty'}</div>;
}

beforeEach(async () => {
  saved = undefined;
  vi.mocked(desktop.preview.onPresentation).mockImplementation(callback => { listener = callback; return () => {}; });
  vi.mocked(desktop.preview.restorePresentation).mockImplementation(async sessionId => { if (sessionId === 'A' && saved) listener(saved); return { ok: true }; });
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => { root.render(<Harness />); });
});
afterEach(async () => { await act(async () => root.unmount()); container.remove(); vi.clearAllMocks(); });
afterAll(() => { dom.window.close(); vi.unstubAllGlobals(); });

it.each(['remote closure', 'local closure'])('restores Word after a queued passive %s in another conversation', async kind => {
  saved = word;
  await act(async () => listener(word));
  expect(container.textContent).toBe('Word.docx');
  await act(async () => dispatch({ type: 'chat/load', sessionId: 'B', chat: [] }));
  const closure: WorkAreaPresentation = kind === 'remote closure'
    ? { kind: 'browser-closed', sessionId: 'A', workspaceRoot: 'C:/project', order: 3, browserId: 'older', reveal: false }
    : { ...word, order: 3, reveal: false, descriptor: { ...word.descriptor!, name: 'older.html', absolutePath: 'C:/project/older.html', kind: 'html', token: 'older' } };
  await act(async () => listener(closure));
  await act(async () => dispatch({ type: 'chat/load', sessionId: 'A', chat: [] }));
  expect(container.textContent).toBe('Word.docx');
});

it('explains a missing historical file when the current conversation cannot restore its result', async () => {
  vi.mocked(desktop.preview.restorePresentation).mockResolvedValue({ ok: false, error: '文件已移动或删除' });
  await act(async () => dispatch({ type: 'chat/load', sessionId: 'B', chat: [] }));
  expect(appNotice).toHaveBeenCalledWith('上次结果暂时无法打开', expect.stringContaining('文件已移动或删除'), 'info');
});

it('reports an IPC recovery failure without an unhandled rejection', async () => {
  vi.mocked(desktop.preview.restorePresentation).mockRejectedValue(new Error('恢复连接已断开'));
  await act(async () => dispatch({ type: 'chat/load', sessionId: 'B', chat: [] }));
  expect(appNotice).toHaveBeenCalledWith('上次结果暂时无法打开', expect.stringContaining('恢复连接已断开'), 'info');
});

it('does not show a late restoration error after the user has selected another conversation', async () => {
  let rejectRecovery: (error: Error) => void = () => {};
  vi.mocked(desktop.preview.restorePresentation).mockImplementation(sessionId => sessionId === 'B'
    ? new Promise((_resolve, reject) => { rejectRecovery = reject; })
    : Promise.resolve({ ok: true }));
  await act(async () => dispatch({ type: 'chat/load', sessionId: 'B', chat: [] }));
  await act(async () => dispatch({ type: 'chat/load', sessionId: 'C', chat: [] }));
  await act(async () => rejectRecovery(new Error('旧会话恢复失败')));
  expect(appNotice).not.toHaveBeenCalled();
});

it('ignores an older file presentation that would replace the same newer live result', async () => {
  await act(async () => listener({ kind: 'browser', sessionId: 'A', workspaceRoot: 'C:/project', browserId: 'live', path: 'C:/project/index.html', order: 5 }));
  await act(async () => listener({ ...word, order: 4, descriptor: { ...word.descriptor!, absolutePath: 'C:/project/index.html', name: 'index.html', kind: 'html' } }));
  expect(container.querySelector('[data-kind]')?.getAttribute('data-kind')).toBe('live');
});

it('keeps the original recovery reason and adds an actionable regeneration hint', async () => {
  vi.mocked(desktop.preview.restorePresentation).mockResolvedValue({ ok: false, error: 'ENOENT: missing result.docx' });
  await act(async () => dispatch({ type: 'chat/load', sessionId: 'B', chat: [] }));
  const notice = vi.mocked(appNotice).mock.calls.at(-1);
  expect(notice?.[1]).toContain('ENOENT');
  expect(notice?.[1]).toContain('重新生成');
});
