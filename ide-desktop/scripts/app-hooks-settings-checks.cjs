'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

module.exports = async function appHooksSettingsChecks(context) {
  const { evaluate, click, waitFor, check, fixture, sendKey, insertText, settle } = context;

  async function replaceInput(selector, value) {
    await click(selector);
    const keyEvent = { code: 'KeyA', key: 'A', windowsVirtualKeyCode: 65, modifiers: 2 };
    await sendKey({ type: 'keyDown', ...keyEvent });
    await sendKey({ type: 'keyUp', ...keyEvent });
    await insertText(value);
    await sendKey({ type: 'keyDown', code: 'Tab', key: 'Tab', windowsVirtualKeyCode: 9 });
    await sendKey({ type: 'keyUp', code: 'Tab', key: 'Tab', windowsVirtualKeyCode: 9 });
  }

  const hooksPage = await evaluate(`(() => {
    if (!document.querySelector('.settings-view')) {
      document.querySelector('.rail-item.rail-settings')?.click();
    }
    return true;
  })()`);
  assert.equal(hooksPage, true, '钩子导航不存在');
  await waitFor('Boolean(document.querySelector(".settings-view"))', 'settings view before hooks navigation');
  const hooksNav = await evaluate(`(() => {
    const item = [...document.querySelectorAll('.settings-nav-item')].find((node) => node.textContent.trim() === '钩子');
    if (!item) return false;
    item.click();
    return true;
  })()`);
  assert.equal(hooksNav, true, '钩子导航不存在');
  await waitFor('document.querySelector(".settings-page-title")?.textContent.trim() === "钩子"', 'hooks settings page');

  const command = 'node -e "require(\'fs\').writeFileSync(\'.aicode/hook-marker.txt\', process.env.AICODE_HOOK_PHASE)"';
  const marker = path.join(fixture, '.aicode', 'hook-marker.txt');
  fs.rmSync(marker, { force: true });

  await check('Hooks settings edits and validates a real workspace command', async () => {
    const input = '.hooks-phase-card input.settings-text-field';
    assert.equal(await evaluate(`Boolean(document.querySelector(${JSON.stringify(input)}))`), true);
    await replaceInput(input, command);
    const toggle = 'button[aria-label="启用工具生命周期钩子"]';
    await evaluate(`document.querySelector(${JSON.stringify(toggle)})?.focus()`);
    await sendKey({ type: 'keyDown', key: ' ', code: 'Space', windowsVirtualKeyCode: 32, text: ' ' });
    await sendKey({ type: 'keyUp', key: ' ', code: 'Space', windowsVirtualKeyCode: 32 });
    await waitFor(`document.querySelector(${JSON.stringify(toggle)})?.getAttribute('aria-checked') === "true"`, 'master hooks toggle');
    await click('button.settings-action-btn:not(.primary)');
    await waitFor(`document.body.innerText.includes(${JSON.stringify('配置检查通过')})`, 'hook validation notice');
  });

  await check('Hooks settings persists through IPC into .aicode/hooks.json', async () => {
    await click('button.settings-action-btn.primary');
    await waitFor(`document.body.innerText.includes(${JSON.stringify('已保存并应用')})`, 'hook save notice');
    const file = path.join(fixture, '.aicode', 'hooks.json');
    assert.equal(fs.existsSync(file), true);
    const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
    assert.equal(saved.enabled, true);
    assert.equal(saved.beforeTool.command, command.replace(/\\'/g, "'"));
    assert.equal(saved.beforeTool.enabled, true);
  });

  await check('Built CLI reads the saved hook and executes beforeTool', async () => {
    const { createConfiguredHooks } = await import('../../cli/dist/src/hooks/config.js');
    const hooks = createConfiguredHooks(fixture);
    await hooks.beforeTool({ tool: 'model_settings_fixture', input: { ok: true } });
    assert.equal(fs.readFileSync(marker, 'utf8'), 'beforeTool');
  });
};
