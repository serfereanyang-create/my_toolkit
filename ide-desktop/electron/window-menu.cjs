// JavaScript (CommonJS), Electron main process.
'use strict';

// ipcMain permits one invoke handler per channel. Ownership is scoped to the
// injected ipcMain so an old window's cleanup cannot retire a newer window.
const registrations = new WeakMap();

function registerWindowMenu({ ipcMain, Menu, window }) {
  registrations.get(ipcMain)?.();

  const webContents = window.webContents;
  let active = true;
  const isLive = () => active && !window.isDestroyed() && !webContents.isDestroyed();

  function cleanup() {
    if (!active) return;
    active = false;
    window.removeListener('closed', cleanup);
    if (registrations.get(ipcMain) === cleanup) {
      ipcMain.removeHandler('window.menu');
      registrations.delete(ipcMain);
    }
  }

  function action(label, name) {
    return {
      label,
      click: () => {
        if (isLive()) webContents.send('window.menuAction', name);
      },
    };
  }

  // Native roles can have default shortcuts even with no accelerator specified.
  // Leave shortcut registration to the application's customizable keybindings.
  function role(label, name) {
    return { label, role: name, registerAccelerator: false };
  }

  function templateFor(menu) {
    switch (menu) {
      case 'file':
        return [
          action('新建对话', 'new-chat'),
          action('新建标签页', 'new-tab'),
          action('打开工作区', 'open-workspace'),
          action('快速打开文件', 'quick-open'),
          action('设置', 'settings'),
          role('关闭窗口', 'close'),
        ];
      case 'edit':
        return [
          role('撤销', 'undo'),
          role('重做', 'redo'),
          role('剪切', 'cut'),
          role('复制', 'copy'),
          role('粘贴', 'paste'),
          role('全选', 'selectAll'),
        ];
      case 'view':
        return [
          action('切换侧栏', 'toggle-sidebar'),
          action('终端', 'toggle-terminal'),
          action('浏览器', 'toggle-browser'),
          action('搜索', 'search'),
          action('命令面板', 'palette'),
          role('全屏', 'togglefullscreen'),
        ];
      case 'help':
        return [
          action('键盘快捷键', 'shortcuts'),
          action('关于', 'show-about'),
        ];
      default:
        throw new Error('Invalid window menu ID');
    }
  }

  // Renderer contract: invoke('window.menu', menuId, { x, y }), in CSS pixels.
  ipcMain.handle('window.menu', async (event, menuId, request) => {
    if (!isLive()
      || event?.sender !== webContents
      || !event.senderFrame
      || event.senderFrame !== webContents.mainFrame) {
      throw new Error('Window menu requires the current window main frame');
    }
    if (!request || typeof request !== 'object' || Array.isArray(request)
      || Object.keys(request).some(key => !['x', 'y'].includes(key))) {
      throw new Error('Invalid window menu request');
    }
    const { x, y } = request;
    if (!Number.isFinite(x) || !Number.isFinite(y)) {
      throw new Error('Window menu coordinates must be finite numbers');
    }
    const template = templateFor(menuId);
    const zoom = webContents.getZoomFactor();
    const { width, height } = window.getContentBounds();
    if (!Number.isFinite(zoom) || zoom <= 0
      || !Number.isFinite(width) || width < 1
      || !Number.isFinite(height) || height < 1) {
      throw new Error('Invalid window menu content geometry');
    }
    // popup coordinates are window-relative DIP. Zoom converts CSS pixels;
    // the owning window supplies the screen origin, with no device scale factor.
    const position = (value, size) =>
      Math.min(Math.floor(size) - 1, Math.max(0, Math.round(value * zoom)));
    const popupMenu = Menu.buildFromTemplate(template);
    popupMenu.popup({
      window,
      x: position(x, width),
      y: position(y, height),
    });
    return { ok: true };
  });
  registrations.set(ipcMain, cleanup);
  window.once('closed', cleanup);
  return cleanup;
}

module.exports = { registerWindowMenu };
