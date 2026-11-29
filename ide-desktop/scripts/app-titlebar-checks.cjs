'use strict';
const assert = require('node:assert/strict');
const { Menu } = require('electron');

module.exports = async function titlebarChecks({ appWindow, evaluate, click, waitFor, check, capture, settle, reload }) {
  const originalPopup = Menu.prototype.popup;
  let popup;
  // Keep native menus from stealing the user's desktop focus. The menu is
  // still built by production main IPC, with real Electron MenuItem callbacks.
  Menu.prototype.popup = function(options) { popup = { menu: this, options }; };
  const originalSettings = await evaluate('window.zcodeDesktop.settings.get()');
  const originalSize = appWindow.getContentSize();
  const minimumSize = appWindow.getMinimumSize();
  async function openMenu(id) {
    popup = null;
    await click(`[data-window-menu="${id}"]`);
    assert.ok(popup, `${id} reaches the main-process native menu`);
    assert.equal(popup.options.window, appWindow);
    return popup.menu;
  }
  async function runMenu(id, label) {
    const menu = await openMenu(id);
    const item = menu.items.find(item => item.label === label);
    assert.ok(item, `${id}: ${label}`);
    item.click(item, appWindow, {});
    await settle();
  }
  try {
    await check('Titlebar replaces the native brand title with navigation and four menus', async () => {
      assert.equal(appWindow.reviewWindowOptions.titleBarStyle, 'hidden');
      assert.equal(appWindow.reviewWindowOptions.titleBarOverlay.height, 38);
      assert.equal(appWindow.isMinimizable(), true);
      assert.equal(appWindow.isMaximizable(), true);
      assert.equal(appWindow.isClosable(), true);
      assert.deepEqual(await evaluate('[...document.querySelectorAll(".window-menus button")].map(button => button.textContent)'), ['文件', '编辑', '视图', '帮助']);
      assert.equal(await evaluate('document.querySelector(".window-toolbar").textContent.includes("YOYcode")'), false);
      const bounds = await evaluate(`(() => {
        const toolbar = document.querySelector('.window-toolbar');
        const header = toolbar.getBoundingClientRect();
        const content = document.querySelector('.chat-shell').getBoundingClientRect();
        return { top: header.top, height: header.height, contentTop: content.top, bottom: content.bottom, viewport: innerHeight,
          drag: getComputedStyle(toolbar).webkitAppRegion, buttonDrag: getComputedStyle(toolbar.querySelector('button')).webkitAppRegion };
      })()`);
      assert.equal(bounds.top, 0);
      // Chromium may round CSS pixels at the current Windows display scale.
      assert.ok(Math.abs(bounds.height - 38) < 0.5, JSON.stringify(bounds));
      assert.equal(bounds.contentTop, bounds.height);
      assert.ok(bounds.bottom <= bounds.viewport + 1, JSON.stringify(bounds));
      assert.equal(bounds.drag, 'drag');
      assert.equal(bounds.buttonDrag, 'no-drag');
      await capture('titlebar-light');
    });
    await check('Titlebar back and forward navigate real application views', async () => {
      await click('.rail-view[aria-label="新标签页"]');
      await waitFor('!!document.querySelector(".newtab-page")', 'new tab for history');
      await click('.rail-view[aria-label="对话"]');
      await waitFor('!!document.querySelector(".composer")', 'chat for history');
      await click('.window-toolbar button[aria-label="后退"]');
      await waitFor('!!document.querySelector(".newtab-page")', 'back to new tab');
      await click('.window-toolbar button[aria-label="前进"]');
      await waitFor('!!document.querySelector(".composer")', 'forward to chat');
      assert.equal(await evaluate('document.querySelector(".window-toolbar button[aria-label=前进]").disabled'), true);
    });
    await check('Titlebar sidebar button collapses and restores the real sidebar', async () => {
      await click('.window-toolbar button[aria-label="切换侧栏"]');
      assert.equal(await evaluate('getComputedStyle(document.querySelector(".rail")).display'), 'none');
      await click('.window-toolbar button[aria-label="切换侧栏"]');
      assert.notEqual(await evaluate('getComputedStyle(document.querySelector(".rail")).display'), 'none');
    });
    await check('Titlebar menu commands reach existing app features through native Menu and IPC', async () => {
      await runMenu('file', '新建标签页');
      await waitFor('!!document.querySelector(".newtab-page")', 'file menu new tab');
      const edit = await openMenu('edit');
      assert.deepEqual(edit.items.filter(item => item.type !== 'separator').map(item => item.role), ['undo', 'redo', 'cut', 'copy', 'paste', 'selectall']);
      await runMenu('view', '搜索');
      await waitFor('!!document.querySelector(".search-panel")', 'view menu search');
      await runMenu('help', '键盘快捷键');
      await waitFor('document.querySelector(".settings-page-title")?.textContent.includes("快捷键")', 'help menu shortcuts settings');
      assert.equal(await evaluate('document.querySelectorAll(".window-toolbar").length'), 1);
      await click('.window-toolbar button[aria-label="后退"]');
      await waitFor('!!document.querySelector(".search-panel")', 'back from settings');
    });
    await check('Titlebar fits a small window and sidebar drawer starts below it', async () => {
      appWindow.setMinimumSize(0, 0);
      appWindow.setContentSize(640, 600);
      await settle();
      await click('.window-toolbar button[aria-label="切换侧栏"]');
      await waitFor('document.querySelector(".chat-shell")?.dataset.drawerOpen === "true"', 'small window drawer');
      const bounds = await evaluate(`(() => {
        const rail = document.querySelector('.rail').getBoundingClientRect();
        const toolbar = document.querySelector('.window-toolbar').getBoundingClientRect();
        const menus = document.querySelector('.window-menus').getBoundingClientRect();
        return { railTop: rail.top, headerBottom: toolbar.bottom, menuRight: menus.right, width: innerWidth, scrollWidth: document.documentElement.scrollWidth };
      })()`);
      assert.equal(bounds.railTop, bounds.headerBottom);
      assert.ok(bounds.menuRight <= bounds.width - 138, JSON.stringify(bounds));
      assert.ok(bounds.scrollWidth <= bounds.width, JSON.stringify(bounds));
      await capture('titlebar-small');
      await click('.rail-drawer-scrim');
    });
    await check('Titlebar remains available after reload and in the dark theme', async () => {
      appWindow.setContentSize(...originalSize);
      await evaluate('window.zcodeDesktop.settings.set({ preferences: { theme: "dark" } })');
      await reload();
      await waitFor('!!document.querySelector(".rail") && document.documentElement.dataset.theme === "dark"', 'dark app reload');
      assert.equal(await evaluate('document.querySelectorAll(".window-menus button").length'), 4);
      await capture('titlebar-dark');
    });
  } finally {
    Menu.prototype.popup = originalPopup;
    appWindow.setContentSize(...originalSize);
    appWindow.setMinimumSize(...minimumSize);
    await evaluate(`window.zcodeDesktop.settings.set(${JSON.stringify(originalSettings)})`);
  }
};
