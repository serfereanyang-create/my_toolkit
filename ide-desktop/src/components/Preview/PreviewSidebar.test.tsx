import { act } from 'react';
import type { Root } from 'react-dom/client';
import { createRequire } from 'node:module';
import { afterAll, afterEach, beforeEach, expect, it, vi } from 'vitest';
import { PreviewSidebar } from './PreviewSidebar';
import { desktop } from '../../lib/ipc';
import type { PreviewFileDescriptor, PreviewTab } from '../../types';
import type { CurrentTaskFiles } from '../../lib/taskFiles';

vi.mock('../../lib/ipc', () => ({ desktop: { preview: { pick: vi.fn(), stopPreview: vi.fn() } } }));
vi.mock('./DocxPreview', () => ({ DocxPreview: ({ tab }: { tab: PreviewTab }) => <div data-document={tab.id}>{tab.descriptor.token}</div> }));
const { JSDOM } = createRequire(import.meta.url)('jsdom');
const dom = new JSDOM('<html><body></body></html>', { url: 'http://localhost' });
vi.stubGlobal('window', dom.window);
vi.stubGlobal('document', dom.window.document);
vi.stubGlobal('navigator', dom.window.navigator);
vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
const { createRoot } = await import('react-dom/client');
let root: Root;
let container: HTMLDivElement;
const dispatch = vi.fn();

function result(name = '进展.docx', token = 'first-token'): PreviewTab {
  return {
    id: name, title: name, kind: 'docx', status: 'ready', zoom: 1, fitWidth: true,
    descriptor: { absolutePath: `C:/project/${name}`, relativePath: name, name, ext: '.docx', kind: 'docx', size: 200, token },
  };
}

async function render(tabs: PreviewTab[], activeTabId: string | null = tabs[0]?.id ?? null, taskFiles: CurrentTaskFiles | null = null, onOpenTaskFile?: (file: CurrentTaskFiles['files'][number]) => void) {
  await act(async () => root.render(<PreviewSidebar open width={300} tabs={tabs} activeTabId={activeTabId} layout="single" dispatch={dispatch} workspaceRoot="C:/project" taskFiles={taskFiles} onOpenTaskFile={onOpenTaskFile} />));
}

async function addResult() {
  await act(async () => container.querySelector<HTMLButtonElement>('[aria-label="添加小窗应用"]')!.click());
  expect(container.querySelector('.sidebar-launcher')).not.toBeNull();
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(desktop.preview.pick).mockResolvedValue({ ok: false, canceled: true });
  vi.mocked(desktop.preview.stopPreview).mockResolvedValue({ ok: true });
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});
afterEach(async () => { await act(async () => root.unmount()); container.remove(); });
afterAll(() => { dom.window.close(); vi.unstubAllGlobals(); });

it('shows a newly generated document when the empty result area was already open', async () => {
  await render([]);
  expect(container.querySelector('.sidebar-launcher')).not.toBeNull();
  await render([result()]);
  expect(container.querySelector('.sidebar-launcher')).toBeNull();
  expect(container.querySelector('[data-document]')?.textContent).toBe('first-token');
});

for (const key of ['Enter', ' ']) {
  it(`returns from the add-result page to the current tab with ${JSON.stringify(key)}`, async () => {
    await render([result()]);
    await addResult();
    const active = container.querySelector<HTMLElement>('[role="tab"]')!;
    await act(async () => active.dispatchEvent(new window.KeyboardEvent('keydown', { key, bubbles: true })));
    expect(container.querySelector('.sidebar-launcher')).toBeNull();
    expect(container.querySelector('[data-document]')).not.toBeNull();
    expect(dispatch).toHaveBeenCalledWith({ type: 'preview/activate', id: '进展.docx' });
  });
}

it('shows a republished result with the same tab identity and a new file token', async () => {
  await render([result()]);
  await addResult();
  await render([result('进展.docx', 'updated-token')]);
  expect(container.querySelector('.sidebar-launcher')).toBeNull();
  expect(container.querySelector('[data-document]')?.textContent).toBe('updated-token');
  expect(desktop.preview.stopPreview).toHaveBeenCalledWith('first-token');
});

it('shows a refreshed revision without requiring a new tab', async () => {
  await render([result()]);
  await addResult();
  await render([{ ...result(), revision: 1 }]);
  expect(container.querySelector('.sidebar-launcher')).toBeNull();
  expect(desktop.preview.stopPreview).not.toHaveBeenCalled();
});

it('keeps the explicitly opened launcher during ordinary tab status updates', async () => {
  await render([result()]);
  await addResult();
  await render([{ ...result(), status: 'loading' }]);
  expect(container.querySelector('.sidebar-launcher')).not.toBeNull();
});

it('opens every file returned by the generic multiselect picker', async () => {
  const files: PreviewFileDescriptor[] = [result('预算.docx').descriptor as PreviewFileDescriptor, result('报告.docx', 'second-token').descriptor as PreviewFileDescriptor];
  vi.mocked(desktop.preview.pick).mockResolvedValue({ ok: true, files });
  await render([]);
  await act(async () => container.querySelector<HTMLButtonElement>('[aria-label="打开文件"]')!.click());
  expect(desktop.preview.pick).toHaveBeenCalledWith('file');
  const opened = dispatch.mock.calls.map(([action]) => action).filter(action => action.type === 'preview/open');
  expect(opened.map(action => action.tab.descriptor)).toEqual(files);
});

it('keeps the launcher available after file selection is canceled', async () => {
  await render([]);
  await act(async () => container.querySelector<HTMLButtonElement>('[aria-label="打开文件"]')!.click());
  expect(dispatch).not.toHaveBeenCalled();
  expect(container.querySelector('.sidebar-launcher')).not.toBeNull();
});

it('shows current task files in the sidebar and exposes quick locate actions', async () => {
  const taskFiles: CurrentTaskFiles = {
    id: 'task-1', title: '生成报告', running: false,
    files: [{ path: 'src/report.ts', name: 'report.ts', source: 'changed', added: 12, removed: 2 }],
  };
  const onOpenTaskFile = vi.fn();
  await render([], null, taskFiles, onOpenTaskFile);
  expect(container.querySelector('[aria-label="当前任务文件快速定位"]')).not.toBeNull();
  expect(container.querySelector('.task-files-sidebar-heading')?.textContent).toContain('已编辑 1 个文件');
  await act(async () => container.querySelector<HTMLButtonElement>('[aria-label="快速定位 report.ts"]')!.click());
  expect(onOpenTaskFile).toHaveBeenCalledWith(taskFiles.files[0]);
});
