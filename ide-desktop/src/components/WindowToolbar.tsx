import { ArrowLeft, ArrowRight, PanelLeft } from 'lucide-react';
import { desktop, type WindowMenuId } from '../lib/ipc';

const MENUS: Array<{ id: WindowMenuId; label: string }> = [
  { id: 'file', label: '文件' }, { id: 'edit', label: '编辑' },
  { id: 'view', label: '视图' }, { id: 'help', label: '帮助' },
];

export function WindowToolbar({ canGoBack, canGoForward, sidebarOpen, onBack, onForward, onToggleSidebar, onError }: {
  canGoBack: boolean; canGoForward: boolean; sidebarOpen: boolean;
  onBack: () => void; onForward: () => void; onToggleSidebar: () => void;
  onError: (error: unknown) => void;
}) {
  return (
    <header className="window-toolbar" data-platform={desktop?.bootAppearance?.platform} aria-label="窗口工具栏">
      <nav className="window-navigation" aria-label="导航">
        <button type="button" aria-label="后退" title="后退" disabled={!canGoBack} onClick={onBack}><ArrowLeft size={17} /></button>
        <button type="button" aria-label="前进" title="前进" disabled={!canGoForward} onClick={onForward}><ArrowRight size={17} /></button>
        <button type="button" aria-label="切换侧栏" title="切换侧栏" aria-controls="session-sidebar" aria-pressed={sidebarOpen} onClick={onToggleSidebar}><PanelLeft size={17} /></button>
      </nav>
      <nav className="window-menus" aria-label="应用菜单">
        {MENUS.map(menu => <button key={menu.id} type="button" data-window-menu={menu.id} aria-haspopup="menu" disabled={!desktop?.windowMenu}
          onClick={event => {
            const bounds = event.currentTarget.getBoundingClientRect();
            void desktop.windowMenu.open(menu.id, { x: bounds.left, y: bounds.bottom }).catch(onError);
          }}>{menu.label}</button>)}
      </nav>
      <div className="window-toolbar-drag" aria-hidden="true" />
    </header>
  );
}
