'use strict';
const assert = require('node:assert/strict');

module.exports = async function composerDesignChecks(context) {
  const { appWindow, evaluate, click, waitFor, check, sendKey, insertText, settle, capture } = context;
  const input = 'textarea[aria-label="输入任务或问题"]';
  const pane = () => evaluate(`document.querySelector('.composer-stack')?.getAttribute('data-active-pane')`);
  const menuCount = () => evaluate(`document.querySelectorAll('.composer-stack > .plugin-menu, .composer-stack > .model-menu, .composer-stack > .thinking-menu, .composer-stack > .context-menu, .composer-stack > .mention-picker, .composer-command-pane').length`);
  const key = async (key, code, windowsVirtualKeyCode, extra = {}) => {
    await sendKey({ type: 'keyDown', key, code, windowsVirtualKeyCode, ...extra });
    await sendKey({ type: 'keyUp', key, code, windowsVirtualKeyCode, ...extra });
    await settle();
  };
  const replaceInput = async text => {
    await evaluate(`(() => {
      const field = document.querySelector(${JSON.stringify(input)});
      field.focus();
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set.call(field, ${JSON.stringify(text)});
      field.dispatchEvent(new Event('input', { bubbles: true }));
    })()`);
    await settle();
  };
  appWindow.setSize(1200, 800);
  await settle();
  await click('.rail button[aria-label="对话"]');
  await waitFor(`Boolean(document.querySelector(${JSON.stringify(input)}))`, 'real Composer');

  await check('COMPOSER a repeated trigger closes its pane and switching leaves one menu', async () => {
    await click('.composer-access');
    assert.equal(await pane(), 'approval');
    await click('.composer-access');
    assert.equal(await pane(), null);
    await click('.composer-access');
    await click('.composer-model');
    assert.equal(await pane(), 'model');
    assert.equal(await menuCount(), 1);
    await click('.composer-effort');
    assert.equal(await pane(), 'thinking');
    assert.equal(await menuCount(), 1);
    await key('Escape', 'Escape', 27);
    assert.equal(await pane(), null);
    assert.equal(await evaluate(`document.activeElement?.classList.contains('composer-effort')`), true);
  });

  await check('COMPOSER slash commands stay above the input and filter without stealing focus', async () => {
    await replaceInput('');
    await evaluate(`document.querySelector(${JSON.stringify(input)}).focus()`);
    await insertText('/git');
    await waitFor(`document.querySelector('.composer-command-pane') && document.querySelector('.composer-stack')?.dataset.activePane === 'slash'`, 'inline slash picker');
    assert.equal(await evaluate(`document.activeElement === document.querySelector(${JSON.stringify(input)})`), true);
    assert.equal(await evaluate(`Boolean(document.querySelector('.slash-menu-backdrop'))`), false);
    const rows = await evaluate(`Array.from(document.querySelectorAll('.composer-command-pane .slash-menu-command'), node => node.textContent)`);
    assert.ok(rows.length > 0);
    assert.ok(rows.includes('/git status'));
    assert.equal(await evaluate(`Array.from(document.querySelectorAll('.composer-command-pane .slash-menu-item')).every(row => row.textContent.toLowerCase().includes('git'))`), true);
    const bounds = await evaluate(`(() => { const menu=document.querySelector('.composer-command-pane').getBoundingClientRect(); const composer=document.querySelector('.composer').getBoundingClientRect(); return { top:menu.top, bottom:menu.bottom, composerTop:composer.top }; })()`);
    assert.ok(bounds.top >= 0 && bounds.bottom <= bounds.composerTop, JSON.stringify(bounds));
    await capture('codex-ui-inline-commands');
  });

  await check('COMPOSER Tab fills the highlighted command and preserves the unsent draft', async () => {
    const messages = await evaluate(`document.querySelectorAll('.msg-user').length`);
    await key('ArrowDown', 'ArrowDown', 40);
    const selected = await evaluate(`document.querySelector('.composer-command-pane .slash-menu-item.active .slash-menu-command')?.textContent`);
    await key('Tab', 'Tab', 9);
    assert.equal(await pane(), null);
    assert.equal(await evaluate(`document.querySelector(${JSON.stringify(input)}).value`), `${selected} `);
    assert.equal(await evaluate(`document.querySelectorAll('.msg-user').length`), messages);
    assert.equal(await evaluate(`document.activeElement === document.querySelector(${JSON.stringify(input)})`), true);
    await replaceInput('/help');
    await key('Enter', 'Enter', 13);
    assert.equal(await evaluate(`document.querySelector(${JSON.stringify(input)}).value`), '/help ');
    assert.equal(await evaluate(`document.querySelectorAll('.msg-user').length`), messages);
  });

  await check('COMPOSER Escape dismisses inline commands and modified Enter remains a newline', async () => {
    await replaceInput('/git');
    await key('Escape', 'Escape', 27);
    assert.equal(await pane(), null);
    assert.equal(await evaluate(`document.querySelector(${JSON.stringify(input)}).value`), '/git');
    await replaceInput('/help');
    await key('Enter', 'Enter', 13, { modifiers: 8, text: '\r', unmodifiedText: '\r' });
    assert.ok((await evaluate(`document.querySelector(${JSON.stringify(input)}).value`)).includes('\n'));
    assert.equal(await evaluate(`Boolean(document.querySelector('.toast-layer'))`), false);
  });

  await check('COMPOSER status omits an unknown rate and labels draft counts as estimates', async () => {
    await replaceInput('界面验证草稿');
    assert.equal(await evaluate(`Boolean(document.querySelector('.composer-shortcut'))`), false);
    assert.equal(await evaluate(`Boolean(document.querySelector('.composer-rate'))`), false);
    assert.match(await evaluate(`document.querySelector('.composer-budget')?.textContent`), /约.*词元/);
    assert.doesNotMatch(await evaluate(`document.querySelector('.composer-footer').textContent`), /unknown|NaN|…\s*tok\/s/);
    await capture('codex-ui-composer');
    await replaceInput('');
    assert.equal(await evaluate(`Boolean(document.querySelector('.composer-shortcut'))`), false);
    assert.equal(await evaluate(`Boolean(document.querySelector('.composer-footer'))`), false);
  });

  await check('SHORTCUTS conflicts stay unsaved and a function-key binding executes after reload', async () => {
    const original = await evaluate('window.zcodeDesktop.keybindings.get()');
    const functionKey = Array.from({ length: 7 }, (_, index) => `F${index + 6}`)
      .find(candidate => !Object.values(original).some(value => value.toUpperCase() === candidate));
    assert.ok(functionKey, 'an unused function key is required without overwriting existing bindings');
    const functionKeyCode = 111 + Number(functionKey.slice(1));
    try {
      await click('.rail-item.rail-settings');
      await waitFor(`Boolean(document.querySelector('.settings-view'))`, 'settings view');
      await evaluate(`Array.from(document.querySelectorAll('.settings-nav-item')).find(node => node.textContent.trim() === '键盘快捷键').click()`);
      await waitFor(`document.querySelector('.settings-page-title')?.textContent.trim() === '键盘快捷键'`, 'shortcut settings');
      await evaluate(`(() => {
        const row = Array.from(document.querySelectorAll('.setting-row')).find(node => node.querySelector('.setting-row-title')?.textContent === '打开设置');
        row.querySelector('.sc-chip').setAttribute('data-ui-shortcut', 'settings');
      })()`);
      await waitFor(`document.querySelector('[data-ui-shortcut="settings"]')?.disabled === false`, 'loaded shortcut controls');
      // This settings page scrolls internally. Activate the exact production
      // control, then use native keyboard events for capture and dispatch.
      await evaluate(`document.querySelector('[data-ui-shortcut="settings"]').click()`);
      await settle();
      assert.equal(await evaluate(`document.querySelector('.sc-chip.capturing')?.closest('.setting-row')?.querySelector('.setting-row-title')?.textContent`), '打开设置');
      await key('n', 'KeyN', 78, { modifiers: 2 });
      assert.match(await evaluate(`document.querySelector('.sc-capture-text')?.textContent`), /新建聊天|同一键位/);
      assert.deepEqual(await evaluate('window.zcodeDesktop.keybindings.get()'), original);
      await key(functionKey, functionKey, functionKeyCode);
      const captureError = await evaluate(`document.querySelector('.sc-capture-text[role="alert"]')?.textContent`);
      assert.equal(captureError, undefined, captureError);
      await waitFor(`(async () => (await window.zcodeDesktop.keybindings.get()).settings === ${JSON.stringify(functionKey)})()`, 'persisted function-key shortcut');
      const denied = await evaluate(`window.zcodeDesktop.keybindings.set('settings', 'Ctrl+W')`);
      assert.equal(denied.ok, false);
      assert.equal((await evaluate('window.zcodeDesktop.keybindings.get()')).settings, functionKey);
      await context.reload();
      await waitFor(`Boolean(document.querySelector('.chat-shell'))`, 'App after shortcut reload');
      await settle();
      await key(functionKey, functionKey, functionKeyCode);
      await waitFor(`Boolean(document.querySelector('.settings-view'))`, 'function key dispatched to the real settings view');
    } finally {
      const restored = await evaluate(`window.zcodeDesktop.keybindings.set('settings', ${JSON.stringify(original.settings ?? null)})`);
      assert.equal(restored.ok, true, restored.error);
      await evaluate(`window.dispatchEvent(new Event('zcode:keybindings-changed'))`);
    }
  });
};
