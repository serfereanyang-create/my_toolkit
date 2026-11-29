import { act, StrictMode, type ComponentProps } from 'react';
import type { Root } from 'react-dom/client';
import { createRequire } from 'node:module';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { desktop } from '../../lib/ipc';
import type { DesktopSettings } from '../../types';
import { WorktreesSettings } from './WorktreesSettings';

const mocks = vi.hoisted(() => ({
  list: vi.fn(), create: vi.fn(), archive: vi.fn(), restore: vi.fn(), reveal: vi.fn(), legacyList: vi.fn(),
}));

vi.mock('../../lib/ipc', () => ({ desktop: {
  worktrees: { list: mocks.list, create: mocks.create, archive: mocks.archive, restore: mocks.restore, reveal: mocks.reveal },
  git: { worktrees: mocks.legacyList },
} }));
vi.mock('./GeneralSettings', () => ({ GeneralSettings: () => null }));
vi.mock('./AppearanceSettings', () => ({ AppearanceSettings: () => null }));
vi.mock('./PersonalizeSettings', () => ({ PersonalizeSettings: () => null }));
vi.mock('./ShortcutsSettings', () => ({ ShortcutsSettings: () => null }));
vi.mock('./PluginsSettings', () => ({ PluginsSettings: () => null }));
vi.mock('./BrowserSettings', () => ({ BrowserSettings: () => null }));
vi.mock('./ComputerSettings', () => ({ ComputerSettings: () => null }));
vi.mock('./HooksSettings', () => ({ HooksSettings: () => null }));
vi.mock('./ConnectionsSettings', () => ({ ConnectionsSettings: () => null }));
vi.mock('./GitSettings', () => ({ GitSettings: () => null }));
vi.mock('./EnvironmentSettings', () => ({ EnvironmentSettings: () => null }));
vi.mock('./ArchivedSettings', () => ({ ArchivedSettings: () => null }));
vi.mock('./ModelSettings', () => ({ ModelSettings: () => null }));
vi.mock('./UsageSettings', () => ({ UsageSettings: () => null }));

const { JSDOM } = createRequire(import.meta.url)('jsdom');
const dom = new JSDOM('<html><body></body></html>', { url: 'http://localhost' });
vi.stubGlobal('window', dom.window);
vi.stubGlobal('document', dom.window.document);
vi.stubGlobal('navigator', dom.window.navigator);
vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
const { createRoot } = await import('react-dom/client');
const { SettingsView } = await import('./SettingsView');

type Props = ComponentProps<typeof WorktreesSettings>;
type ListResult = Awaited<ReturnType<typeof desktop.worktrees.list>>;
type Entry = ListResult['worktrees'][number];

function entry(id: string, patch: Partial<Entry> = {}): Entry {
  return {
    id, name: id, path: `C:\\trees\\${id}`, head: 'abcdef1234567890', branch: null,
    detached: true, locked: false, prunable: false, current: false, managed: true,
    status: 'active', ...patch,
  };
}

function list(worktrees: Entry[] = [], patch: Partial<ListResult> = {}): ListResult {
  return { ok: true, repositoryRoot: 'C:\\repo', currentPath: 'C:\\repo', rootDirectory: 'C:\\trees', worktrees, ...patch };
}

function deferred<Result>() {
  let resolve!: (result: Result) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<Result>((accept, decline) => { resolve = accept; reject = decline; });
  return { promise, resolve, reject };
}

let root: Root | null;
let container: HTMLDivElement;
let props: Props;

async function render(patch: Partial<Props> = {}) {
  props = { ...props, ...patch };
  await act(async () => root!.render(<WorktreesSettings {...props} />));
}

function button(label: string): HTMLButtonElement {
  const found = [...container.querySelectorAll<HTMLButtonElement>('button')]
    .find((element) => (element.getAttribute('aria-label') || element.textContent?.trim()) === label);
  if (!found) throw new Error(`Missing button: ${label}`);
  return found;
}

function nameInput(): HTMLInputElement {
  return container.querySelector<HTMLInputElement>('.worktrees-name-field input')!;
}

async function inputValue(input: HTMLInputElement, value: string) {
  await act(async () => {
    Object.getOwnPropertyDescriptor(dom.window.HTMLInputElement.prototype, 'value')!.set!.call(input, value);
    input.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
  });
}

async function click(label: string) {
  await act(async () => button(label).click());
}

async function unmount() {
  await act(async () => root?.unmount());
  root = null;
}

beforeEach(() => {
  for (const mock of Object.values(mocks)) mock.mockReset();
  mocks.list.mockResolvedValue(list());
  mocks.create.mockResolvedValue({ ok: true, entry: entry('new') });
  mocks.archive.mockResolvedValue({ ok: true, entry: entry('tree', { status: 'archived' }) });
  mocks.restore.mockResolvedValue({ ok: true, entry: entry('tree') });
  mocks.reveal.mockResolvedValue({ ok: true });
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  props = { prefs: {}, savePref: vi.fn(), workspaceRoot: 'C:\\repo', onOpenWorktree: vi.fn().mockResolvedValue(undefined) };
});

afterEach(async () => {
  if (root) await unmount();
  container.remove();
  vi.restoreAllMocks();
});

afterAll(() => {
  dom.window.close();
  vi.unstubAllGlobals();
});

describe('worktree loading and recovery', () => {
  it('announces initial loading without a false empty state and uses the managed API', async () => {
    const pending = deferred<ListResult>();
    mocks.list.mockReturnValue(pending.promise);
    await render();
    expect(container.querySelector('[role="status"]')?.textContent).toContain('正在读取');
    expect(container.textContent).not.toContain('暂无活动工作树');
    expect(button('刷新工作树').disabled).toBe(true);
    expect(button('创建工作树').disabled).toBe(true);
    expect(mocks.list).toHaveBeenCalledTimes(1);
    expect(mocks.legacyList).not.toHaveBeenCalled();
    await act(async () => pending.resolve(list()));
    expect(container.textContent).toContain('暂无活动工作树');
    expect(container.textContent).toContain('暂无已归档工作树');
  });

  it.each([true, false])('shows a non-repository state when ok is %s', async (ok) => {
    mocks.list.mockResolvedValue(list([], { ok, notRepo: true }));
    await render();
    expect(container.textContent).toContain('当前工作区不是 Git 仓库');
    expect(container.textContent).not.toContain('暂无活动工作树');
    expect(container.querySelector('[role="alert"]')).toBeNull();
    await inputValue(nameInput(), 'new');
    expect(button('创建工作树').disabled).toBe(true);
  });

  it.each(['reject', 'failure'])('shows a readable initial %s and retries without inventing rows', async (mode) => {
    if (mode === 'reject') mocks.list.mockRejectedValueOnce(new Error('connection lost'));
    else mocks.list.mockResolvedValueOnce(list([entry('invalid')], { ok: false, error: 'connection lost' }));
    await render();
    expect(container.querySelector('[role="alert"]')?.textContent).toContain('connection lost');
    expect(container.querySelector('.worktrees-list')).toBeNull();
    expect(container.textContent).not.toContain('暂无活动工作树');
    mocks.list.mockResolvedValue(list([entry('recovered')]));
    await click('重试');
    expect(container.textContent).toContain('recovered');
    expect(container.querySelector('[role="alert"]')).toBeNull();
  });

  it('retains and marks the last list across a failed refresh and a pending retry', async () => {
    mocks.list.mockResolvedValueOnce(list([entry('last-good')]));
    await render();
    const refresh = deferred<ListResult>();
    mocks.list.mockReturnValueOnce(refresh.promise);
    await click('刷新工作树');
    expect(container.textContent).toContain('last-good');
    expect(container.textContent).toContain('正在刷新');
    await act(async () => refresh.resolve(list([], { ok: false, error: 'repository busy' })));
    expect(container.textContent).toContain('last-good');
    expect(container.textContent).toContain('列表可能已过期');
    expect(button('归档 last-good').disabled).toBe(true);
    const retry = deferred<ListResult>();
    mocks.list.mockReturnValueOnce(retry.promise);
    await click('重试');
    expect(container.textContent).toContain('last-good');
    expect(container.textContent).toContain('repository busy');
    expect(button('重试').disabled).toBe(true);
    await act(async () => retry.resolve(list([entry('fresh')])));
    expect(container.textContent).toContain('fresh');
    expect(container.textContent).not.toContain('last-good');
    expect(container.textContent).not.toContain('列表可能已过期');
  });

  it('blocks refresh and form reentry in the same event turn', async () => {
    await render();
    await inputValue(nameInput(), 'new');
    const pending = deferred<ListResult>();
    mocks.list.mockReturnValue(pending.promise);
    await act(async () => {
      button('刷新工作树').click();
      button('刷新工作树').click();
      container.querySelector('form')!.dispatchEvent(new dom.window.Event('submit', { bubbles: true, cancelable: true }));
    });
    expect(mocks.list).toHaveBeenCalledTimes(2);
    expect(mocks.create).not.toHaveBeenCalled();
    await act(async () => pending.resolve(list()));
  });

  it('separates active and archived rows and exposes full long paths and state badges', async () => {
    const path = `C:\\${'very-long-directory\\'.repeat(20)}tree`;
    mocks.list.mockResolvedValue(list([
      entry('current', { current: true, branch: 'main', detached: false, path }),
      entry('locked', { locked: true, prunable: true }),
      entry('saved', { status: 'archived' }),
    ]));
    await render();
    const activeSection = container.querySelector('[aria-label="活动工作树"]')!;
    const archivedSection = container.querySelector('[aria-label="已归档工作树"]')!;
    expect(activeSection.querySelectorAll('li')).toHaveLength(2);
    expect(archivedSection.querySelectorAll('li')).toHaveLength(1);
    expect(activeSection.textContent).toContain('当前工作区');
    expect(activeSection.textContent).toContain('已锁定');
    expect(activeSection.textContent).toContain('main');
    expect(activeSection.textContent).toContain('分离 HEAD');
    expect(activeSection.textContent).toContain('abcdef1');
    expect([...activeSection.querySelectorAll('.worktrees-path')].some((element) => element.textContent === path && element.getAttribute('title') === path)).toBe(true);
    expect(button('恢复 saved').disabled).toBe(false);
  });
});

describe('worktree operations', () => {
  it('creates once with a trimmed name, reloads, and reports cleanup accurately', async () => {
    await render();
    expect(button('创建工作树').disabled).toBe(true);
    await inputValue(nameInput(), '   ');
    await act(async () => container.querySelector('form')!.dispatchEvent(new dom.window.Event('submit', { bubbles: true, cancelable: true })));
    expect(mocks.create).not.toHaveBeenCalled();
    await inputValue(nameInput(), '  修复登录  ');
    const pending = deferred<Awaited<ReturnType<typeof desktop.worktrees.create>>>();
    mocks.create.mockReturnValue(pending.promise);
    await act(async () => {
      button('创建工作树').click();
      container.querySelector('form')!.dispatchEvent(new dom.window.Event('submit', { bubbles: true, cancelable: true }));
      button('刷新工作树').click();
    });
    expect(mocks.create).toHaveBeenCalledTimes(1);
    expect(mocks.create).toHaveBeenLastCalledWith({ name: '修复登录' });
    expect(nameInput().disabled).toBe(true);
    expect(mocks.list).toHaveBeenCalledTimes(1);
    mocks.list.mockResolvedValue(list([entry('修复登录')]));
    await act(async () => pending.resolve({ ok: true, entry: entry('修复登录'), cleanup: { archived: ['old'], skipped: [{ id: 'dirty', reason: 'dirty' }] } }));
    expect(mocks.list).toHaveBeenCalledTimes(2);
    expect(nameInput().value).toBe('');
    expect(container.textContent).toContain('自动归档 1 个，跳过 1 个');
    expect(button('打开 修复登录').disabled).toBe(false);
  });

  it.each(['reject', 'failure'])('keeps the name and list after a create %s', async (mode) => {
    mocks.list.mockResolvedValue(list([entry('existing')]));
    if (mode === 'reject') mocks.create.mockRejectedValueOnce(new Error('invalid directory'));
    else mocks.create.mockResolvedValueOnce({ ok: false, error: 'invalid directory' });
    await render();
    await inputValue(nameInput(), 'new');
    await click('创建工作树');
    expect(nameInput().value).toBe('new');
    expect(container.textContent).toContain('existing');
    expect(container.querySelector('[role="alert"]')?.textContent).toContain('invalid directory');
    expect(mocks.list).toHaveBeenCalledTimes(1);
    expect(button('创建工作树').disabled).toBe(false);
  });

  it('opens through the supplied callback once and handles its rejection', async () => {
    const pending = deferred<void>();
    const onOpenWorktree = vi.fn().mockReturnValue(pending.promise);
    mocks.list.mockResolvedValue(list([entry('external', { managed: false })]));
    await render({ onOpenWorktree });
    await act(async () => { button('打开 external').click(); button('打开 external').click(); });
    expect(onOpenWorktree).toHaveBeenCalledTimes(1);
    expect(onOpenWorktree).toHaveBeenLastCalledWith('C:\\trees\\external');
    expect(button('定位 external').disabled).toBe(true);
    await act(async () => pending.reject(new Error('open failed')));
    expect(container.querySelector('[role="alert"]')?.textContent).toContain('open failed');
    expect(button('打开 external').disabled).toBe(false);
    expect(mocks.list).toHaveBeenCalledTimes(1);
  });

  it('disables opening when no callback is available and still allows reveal', async () => {
    mocks.list.mockResolvedValue(list([entry('tree')]));
    await render({ onOpenWorktree: undefined });
    expect(button('打开 tree').disabled).toBe(true);
    await click('定位 tree');
    expect(mocks.reveal).toHaveBeenCalledTimes(1);
    expect(mocks.reveal).toHaveBeenLastCalledWith('tree');
  });

  it.each(['reject', 'failure'])('handles a reveal %s and allows another attempt', async (mode) => {
    mocks.list.mockResolvedValue(list([entry('tree')]));
    if (mode === 'reject') mocks.reveal.mockRejectedValueOnce(new Error('path unavailable'));
    else mocks.reveal.mockResolvedValueOnce({ ok: false, error: 'path unavailable' });
    await render();
    await click('定位 tree');
    expect(container.querySelector('[role="alert"]')?.textContent).toContain('path unavailable');
    await click('定位 tree');
    expect(mocks.reveal).toHaveBeenCalledTimes(2);
    expect(container.querySelector('[role="alert"]')).toBeNull();
  });

  it('forbids current or locked archives and gives external rows only open and reveal', async () => {
    mocks.list.mockResolvedValue(list([
      entry('current', { current: true }), entry('locked', { locked: true }), entry('external', { managed: false }),
    ]));
    await render();
    expect(button('归档 current').disabled).toBe(true);
    expect(button('归档 current').title).toContain('当前');
    expect(button('归档 locked').disabled).toBe(true);
    expect(button('归档 locked').title).toContain('锁定');
    expect(() => button('归档 external')).toThrow();
    expect(() => button('恢复 external')).toThrow();
    await click('归档 current');
    await click('归档 locked');
    await click('打开 external');
    await click('定位 external');
    expect(mocks.archive).not.toHaveBeenCalled();
    expect(props.onOpenWorktree).toHaveBeenCalledWith('C:\\trees\\external');
    expect(mocks.reveal).toHaveBeenCalledWith('external');
  });

  it('forbids archiving a prunable managed row before sending IPC', async () => {
    mocks.list.mockResolvedValue(list([entry('prunable', { prunable: true })]));
    await render();
    expect(button('归档 prunable').disabled).toBe(true);
    expect(button('归档 prunable').title).toContain('不可用');
    await click('归档 prunable');
    expect(mocks.archive).not.toHaveBeenCalled();
  });

  it('archives and restores managed rows by id and reloads both lists', async () => {
    const tree = entry('tree');
    const saved = entry('tree', { status: 'archived' });
    mocks.list.mockResolvedValueOnce(list([tree]));
    await render();
    const archive = deferred<Awaited<ReturnType<typeof desktop.worktrees.archive>>>();
    mocks.archive.mockReturnValueOnce(archive.promise);
    await act(async () => { button('归档 tree').focus(); button('归档 tree').click(); button('归档 tree').click(); });
    expect(mocks.archive).toHaveBeenCalledTimes(1);
    expect(mocks.archive).toHaveBeenLastCalledWith('tree');
    mocks.list.mockResolvedValueOnce(list([saved]));
    await act(async () => archive.resolve({ ok: true, entry: saved }));
    expect(container.querySelector('[aria-label="已归档工作树"]')?.textContent).toContain('tree');
    expect(() => button('打开 tree')).toThrow();
    expect(() => button('定位 tree')).toThrow();
    expect(document.activeElement).toBe(button('刷新工作树'));
    mocks.list.mockResolvedValueOnce(list([tree]));
    await click('恢复 tree');
    expect(mocks.restore).toHaveBeenCalledTimes(1);
    expect(mocks.restore).toHaveBeenLastCalledWith('tree');
    expect(button('打开 tree').disabled).toBe(false);
    expect(mocks.list).toHaveBeenCalledTimes(3);
  });

  it.each(['archive', 'restore'] as const)('retains a row when %s is refused by the backend', async (kind) => {
    mocks.list.mockResolvedValue(list([entry('tree', { status: kind === 'restore' ? 'archived' : 'active' })]));
    mocks[kind].mockResolvedValueOnce({ ok: false, error: '目录包含文件，拒绝操作' });
    await render();
    await click(`${kind === 'restore' ? '恢复' : '归档'} tree`);
    expect(container.querySelector('[role="alert"]')?.textContent).toContain('目录包含文件，拒绝操作');
    expect(container.querySelector('.worktrees-entry-name')?.textContent).toBe('tree');
    expect(mocks.list).toHaveBeenCalledTimes(1);
  });

  it('keeps the successful mutation if its list refresh fails and requires refreshing before another mutation', async () => {
    mocks.list.mockResolvedValueOnce(list([entry('tree')]));
    await render();
    mocks.list.mockRejectedValueOnce(new Error('reload unavailable'));
    await click('归档 tree');
    expect(container.textContent).toContain('已归档，可从快照恢复');
    expect(container.textContent).toContain('reload unavailable');
    expect(button('恢复 tree').disabled).toBe(true);
    expect(container.textContent).toContain('列表可能已过期');
    mocks.list.mockResolvedValueOnce(list([entry('tree', { status: 'archived' })]));
    await click('重试');
    expect(button('恢复 tree').disabled).toBe(false);
    expect(mocks.archive).toHaveBeenCalledTimes(1);
  });
});

describe('worktree lifecycle isolation', () => {
  it.each(['success', 'reject'])('ignores an old workspace list %s after the new list finishes', async (outcome) => {
    const oldList = deferred<ListResult>();
    const newList = deferred<ListResult>();
    mocks.list.mockReturnValueOnce(oldList.promise).mockReturnValueOnce(newList.promise);
    await render();
    await render({ workspaceRoot: 'C:\\other' });
    await act(async () => newList.resolve(list([entry('new-workspace')], { currentPath: 'C:\\other', repositoryRoot: 'C:\\other' })));
    await act(async () => {
      if (outcome === 'success') oldList.resolve(list([entry('old-workspace')]));
      else oldList.reject(new Error('old-workspace error'));
    });
    expect(container.textContent).toContain('new-workspace');
    expect(container.textContent).not.toContain('old-workspace');
    expect(container.querySelector('[role="alert"]')).toBeNull();
  });

  it('clears cached rows immediately on a workspace change, including when the new load fails', async () => {
    mocks.list.mockResolvedValueOnce(list([entry('old-workspace')]));
    await render();
    const newList = deferred<ListResult>();
    mocks.list.mockReturnValueOnce(newList.promise);
    await render({ workspaceRoot: 'C:\\other' });
    expect(container.textContent).not.toContain('old-workspace');
    expect(container.textContent).toContain('正在读取');
    await act(async () => newList.reject(new Error('new load failed')));
    expect(container.textContent).not.toContain('old-workspace');
    expect(container.textContent).not.toContain('保留上次读取的数据');
  });

  it.each(['create', 'archive', 'restore', 'reveal', 'open'] as const)('ignores a late %s completion after switching workspaces', async (kind) => {
    const pending = deferred<{ ok: boolean; entry?: Entry }>();
    mocks.list.mockResolvedValueOnce(list([entry('old-tree', { status: kind === 'restore' ? 'archived' : 'active' })]));
    if (kind === 'open') props.onOpenWorktree = vi.fn().mockReturnValue(pending.promise);
    else mocks[kind].mockReturnValueOnce(pending.promise);
    await render();
    if (kind === 'create') await inputValue(nameInput(), 'old-name');
    await click(kind === 'create' ? '创建工作树' : `${{ archive: '归档', restore: '恢复', reveal: '定位', open: '打开' }[kind]} old-tree`);
    mocks.list.mockResolvedValueOnce(list([entry('new-tree')], { currentPath: 'C:\\other' }));
    await render({ workspaceRoot: 'C:\\other' });
    await inputValue(nameInput(), 'new-name');
    await act(async () => pending.resolve({ ok: true, entry: entry('old-result') }));
    expect(nameInput().value).toBe('new-name');
    expect(container.textContent).toContain('new-tree');
    expect(container.textContent).not.toContain('old-result');
    expect(container.textContent).not.toContain('已创建工作树');
    expect(mocks.list).toHaveBeenCalledTimes(2);
  });

  it.each(['refresh', 'create', 'archive', 'restore', 'reveal', 'open'] as const)('ignores a late %s rejection after unmount', async (kind) => {
    const pending = deferred<never>();
    const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    if (kind === 'refresh') mocks.list.mockReturnValueOnce(pending.promise);
    else {
      mocks.list.mockResolvedValueOnce(list([entry('tree', { status: kind === 'restore' ? 'archived' : 'active' })]));
      if (kind === 'open') props.onOpenWorktree = vi.fn().mockReturnValue(pending.promise);
      else mocks[kind].mockReturnValueOnce(pending.promise);
    }
    await render();
    if (kind === 'create') await inputValue(nameInput(), 'new');
    if (kind !== 'refresh') await click(kind === 'create' ? '创建工作树' : `${{ archive: '归档', restore: '恢复', reveal: '定位', open: '打开' }[kind]} tree`);
    await unmount();
    await act(async () => pending.reject(new Error('late failure')));
    expect(mocks.list).toHaveBeenCalledTimes(1);
    expect(errors).not.toHaveBeenCalled();
  });

  it('does not let a StrictMode effect replay release the newer request', async () => {
    const oldList = deferred<ListResult>();
    const newList = deferred<ListResult>();
    mocks.list.mockReturnValueOnce(oldList.promise).mockReturnValueOnce(newList.promise);
    await act(async () => root!.render(<StrictMode><WorktreesSettings {...props} /></StrictMode>));
    expect(mocks.list).toHaveBeenCalledTimes(2);
    await act(async () => oldList.resolve(list([entry('discarded')])));
    expect(container.textContent).not.toContain('discarded');
    expect(button('刷新工作树').disabled).toBe(true);
    await act(async () => newList.resolve(list([entry('current')])));
    expect(button('刷新工作树').disabled).toBe(false);
    expect(container.querySelector('.worktrees-entry-name')?.textContent).toBe('current');
  });
});

describe('worktree settings integration and accessibility', () => {
  it('labels fields and persists only the owned preference keys with honest cleanup text', async () => {
    await render({ prefs: { worktreeRoot: 'D:\\existing', worktreeAutoDelete: true, worktreeKeepLimit: 15 } });
    const rootInput = container.querySelector<HTMLInputElement>('input[aria-label="工作树根目录"]')!;
    expect(rootInput.value).toBe('D:\\existing');
    await inputValue(rootInput, 'D:\\new-root');
    await click('自动归档旧工作树');
    const limitInput = container.querySelector<HTMLInputElement>('input[aria-label="保留的工作树数量"]')!;
    await inputValue(limitInput, '8');
    expect(props.savePref).toHaveBeenCalledWith({ worktreeRoot: 'D:\\new-root' });
    expect(props.savePref).toHaveBeenCalledWith({ worktreeAutoDelete: false });
    expect(props.savePref).toHaveBeenCalledWith({ worktreeKeepLimit: 8 });
    await inputValue(limitInput, '0');
    await inputValue(limitInput, '101');
    await inputValue(limitInput, '1.5');
    expect(props.savePref).toHaveBeenCalledTimes(3);
    const label = container.querySelector<HTMLLabelElement>('.worktrees-name-field label')!;
    expect(label.htmlFor).toBe(nameInput().id);
    expect(document.getElementById(nameInput().getAttribute('aria-describedby')!)?.textContent).toContain('C:\\trees');
    for (const text of ['干净、非当前且未锁定', '有修改、未跟踪或被忽略文件', '外部工作树不会自动处理', 'HEAD 快照', '不新建分支']) expect(container.textContent).toContain(text);
    expect(container.textContent).not.toContain('自动删除');
  });

  it('passes workspace and open callback through SettingsView and merges preference changes', async () => {
    const settings = { preferences: { unrelated: 'keep', worktreeKeepLimit: 12 } } as unknown as DesktopSettings;
    const onSave = vi.fn();
    const onOpenWorktree = vi.fn().mockResolvedValue(undefined);
    mocks.list.mockResolvedValueOnce(list([entry('tree')]));
    const viewProps = { settings, onBack: vi.fn(), onSave, onSaveKey: vi.fn(), initialPage: 'worktrees' as const, workspaceRoot: 'C:\\repo', onOpenWorktree };
    await act(async () => root!.render(<SettingsView {...viewProps} />));
    await click('打开 tree');
    expect(onOpenWorktree).toHaveBeenCalledTimes(1);
    expect(onOpenWorktree).toHaveBeenLastCalledWith('C:\\trees\\tree');
    await click('自动归档旧工作树');
    expect(onSave).toHaveBeenCalledWith({ preferences: { unrelated: 'keep', worktreeKeepLimit: 12, worktreeAutoDelete: false } });
    mocks.list.mockResolvedValueOnce(list([entry('other')]));
    await act(async () => root!.render(<SettingsView {...viewProps} workspaceRoot="C:\\other" />));
    expect(container.querySelector('.worktrees-entry-name')?.textContent).toBe('other');
    expect(mocks.list).toHaveBeenCalledTimes(2);
  });

  it('moves the content selection when settings search filters the active page', async () => {
    const settings = { preferences: {} } as unknown as DesktopSettings;
    const viewProps = { settings, onBack: vi.fn(), onSave: vi.fn(), onSaveKey: vi.fn(), initialPage: 'general' as const };
    await act(async () => root!.render(<SettingsView {...viewProps} />));
    const search = container.querySelector<HTMLInputElement>('input[aria-label="搜索设置项"]')!;
    await inputValue(search, 'Git');
    await act(async () => search.dispatchEvent(new dom.window.Event('change', { bubbles: true })));
    const git = [...container.querySelectorAll<HTMLButtonElement>('.settings-nav-item')]
      .find((item) => item.textContent?.includes('Git'));
    expect(git?.classList.contains('active')).toBe(true);
  });
});
