'use strict';

const assert = require('node:assert/strict');

module.exports = async function appSidebarResizeChecks(context) {
  const { appWindow, evaluate, waitFor, check, settle, capture } = context;
  await waitFor('Boolean(document.querySelector(".rail-resize-handle"))', 'left sidebar resize handle');

  await check('Left sidebar exposes a real accessible resize separator', async () => {
    const separator = await evaluate(`(() => {
      const node = document.querySelector('.rail-resize-handle');
      return node ? {
        role: node.getAttribute('role'),
        min: node.getAttribute('aria-valuemin'),
        max: node.getAttribute('aria-valuemax'),
        now: node.getAttribute('aria-valuenow'),
        cursor: getComputedStyle(node).cursor,
      } : null;
    })()`);
    assert.deepEqual(separator, { role: 'separator', min: '200', max: '480', now: '232', cursor: 'col-resize' });
  });

  await check('Dragging the left sidebar changes the real grid track and persists', async () => {
    const start = await evaluate(`(() => {
      const node = document.querySelector('.rail-resize-handle');
      const shell = document.querySelector('.chat-shell');
      const bounds = node.getBoundingClientRect();
      return { x: bounds.left + bounds.width / 2, y: bounds.top + 120, width: parseInt(getComputedStyle(shell).getPropertyValue('--rail-w'), 10) };
    })()`);
    const point = { x: start.x, y: start.y };
    await appWindow.webContents.debugger.sendCommand('Input.dispatchMouseEvent', { type: 'mousePressed', button: 'left', buttons: 1, clickCount: 1, ...point });
    await appWindow.webContents.debugger.sendCommand('Input.dispatchMouseEvent', { type: 'mouseMoved', button: 'left', buttons: 1, x: point.x + 96, y: point.y });
    await appWindow.webContents.debugger.sendCommand('Input.dispatchMouseEvent', { type: 'mouseReleased', button: 'left', buttons: 0, clickCount: 1, x: point.x + 96, y: point.y });
    await settle();
    const after = await evaluate(`(() => ({
      now: Number(document.querySelector('.rail-resize-handle')?.getAttribute('aria-valuenow')),
      track: getComputedStyle(document.querySelector('.chat-shell')).gridTemplateColumns.split(' ')[0],
    }))()`);
    assert.equal(after.now, 328);
    assert.equal(Math.round(parseFloat(after.track)), 328);
    assert.equal(await evaluate(`(async () => (await window.zcodeDesktop.settings.get()).preferences?.sidebarWidth)()`), 328);
    await capture('sidebar-resize-wide');
  });

  await check('Keyboard Home and End reach the documented bounds', async () => {
    await evaluate(`document.querySelector('.rail-resize-handle').focus()`);
    await context.sendKey({ type: 'keyDown', key: 'Home', code: 'Home', windowsVirtualKeyCode: 36 });
    await context.sendKey({ type: 'keyUp', key: 'Home', code: 'Home', windowsVirtualKeyCode: 36 });
    await settle();
    assert.equal(await evaluate(`document.querySelector('.rail-resize-handle')?.getAttribute('aria-valuenow')`), '200');
    await context.sendKey({ type: 'keyDown', key: 'End', code: 'End', windowsVirtualKeyCode: 35 });
    await context.sendKey({ type: 'keyUp', key: 'End', code: 'End', windowsVirtualKeyCode: 35 });
    await settle();
    assert.equal(await evaluate(`document.querySelector('.rail-resize-handle')?.getAttribute('aria-valuenow')`), '480');
    assert.equal(await evaluate(`(async () => (await window.zcodeDesktop.settings.get()).preferences?.sidebarWidth)()`), 480);
  });

  await check('Sidebar width survives a renderer reload', async () => {
    await context.reload();
    await waitFor('Boolean(document.querySelector(".rail-resize-handle"))', 'reloaded sidebar resize handle');
    assert.equal(await evaluate(`document.querySelector('.rail-resize-handle')?.getAttribute('aria-valuenow')`), '480');
    assert.equal(Math.round(parseFloat(await evaluate(`getComputedStyle(document.querySelector('.chat-shell')).gridTemplateColumns.split(' ')[0]`))), 480);
  });
};
