'use strict';

const assert = require('node:assert/strict');

module.exports = async ({ appWindow, evaluate, waitFor, capture, check, sendKey, settle }) => {
  await appWindow.webContents.debugger.sendCommand('Emulation.setFocusEmulationEnabled', { enabled: true });
  const activate = async (selector) => {
    await evaluate(`document.querySelector(${JSON.stringify(selector)}).focus()`);
    await sendKey({ type: 'keyDown', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, text: '\r' });
    await sendKey({ type: 'keyUp', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 });
    await settle();
  };
  await check('Tab、反向 Tab 与空格遵循侧栏顺序', async () => {
    await evaluate('document.querySelector(".rail-workspace").focus()');
    const tab = async (modifiers = 0) => {
      await sendKey({ type: 'keyDown', key: 'Tab', code: 'Tab', windowsVirtualKeyCode: 9, modifiers });
      await sendKey({ type: 'keyUp', key: 'Tab', code: 'Tab', windowsVirtualKeyCode: 9, modifiers });
      await settle();
    };
    const order = ['.rail-primary-new', '.rail-primary-row:not(.rail-primary-new)', '.rail-view[aria-label="新标签页"]', '.rail-view[aria-label="对话"]'];
    for (const selector of order) {
      await tab();
      assert.equal(await evaluate(`document.activeElement === document.querySelector(${JSON.stringify(selector)})`), true, `Tab reaches ${selector}`);
    }
    for (const selector of [...order.slice(0, -1)].reverse()) {
      await tab(8);
      assert.equal(await evaluate(`document.activeElement === document.querySelector(${JSON.stringify(selector)})`), true, `Shift+Tab reaches ${selector}`);
    }
    await tab();
    await sendKey({ type: 'keyDown', key: ' ', code: 'Space', windowsVirtualKeyCode: 32, text: ' ' });
    await sendKey({ type: 'keyUp', key: ' ', code: 'Space', windowsVirtualKeyCode: 32 });
    await waitFor('!!document.querySelector(".search-panel")', 'Space activates search');
  });
  for (const [label, surface] of [['新标签页', '.newtab-page'], ['对话', '.composer']]) {
    await check(`侧栏键盘打开${label}的真实页面`, async () => {
      const selector = `.rail-view[aria-label="${label}"]`;
      await activate(selector);
      await waitFor(`!!document.querySelector(${JSON.stringify(surface)})`, `${label} page`);
      assert.equal(await evaluate(`document.querySelector(${JSON.stringify(selector)}).getAttribute('aria-pressed')`), 'true');
    });
  }
  await check('文件与电脑操控不再作为常驻工作区入口', async () => {
    assert.deepEqual(await evaluate('[...document.querySelectorAll(".rail-view")].map(button => button.getAttribute("aria-label"))'), ['新标签页', '对话']);
  });
  await check('会话历史默认收成一行并可整体折叠', async () => {
    assert.equal(await evaluate('document.querySelector(".rail-history-toggle")?.textContent.includes("最近")'), true);
    assert.equal(await evaluate('document.querySelector(".rail-history-toggle")?.getAttribute("aria-expanded")'), 'true');
    assert.equal(await evaluate('document.querySelector(".rail-convo-title")?.getBoundingClientRect().height <= 24'), true);
    await evaluate('document.querySelector(".rail-history-toggle").click()');
    await settle();
    assert.equal(await evaluate('document.querySelector(".rail-history-toggle")?.getAttribute("aria-expanded")'), 'false');
    assert.equal(await evaluate('document.querySelector("#session-sidebar-history-list")'), null);
    await evaluate('document.querySelector(".rail-history-toggle").click()');
    await settle();
    assert.equal(await evaluate('document.querySelector(".rail-history-toggle")?.getAttribute("aria-expanded")'), 'true');
  });
  await check('顶部不显示 Git 分支状态条', async () => {
    assert.equal(await evaluate('!!document.querySelector(".git-capsule-branches")'), false);
    assert.equal(await evaluate('!!document.querySelector(".git-capsule-branch")'), false);
  });
  await check('移除常驻文件入口后仍能从新建页打开真实文件树', async () => {
    await activate('.rail-view[aria-label="新标签页"]');
    await waitFor('!!document.querySelector(".newtab-page")', 'new tab for files');
    await activate('[data-newtab-action="files"]');
    await waitFor('!!document.querySelector(".file-tree")', 'files from new tab');
    assert.equal(await evaluate('!!document.querySelector(".newtab-page")'), false);
  });
  await check('搜索与新对话仍能通过键盘进入', async () => {
    await activate('.rail-primary-row:not(.rail-primary-new)');
    await waitFor('!!document.querySelector(".search-panel")', 'search page');
    assert.equal(await evaluate('document.querySelector(".rail-primary-row:not(.rail-primary-new)").getAttribute("aria-pressed")'), 'true');
    await activate('.rail-primary-new');
    await waitFor('!!document.querySelector(".composer textarea")', 'new conversation');
    await capture('navigation-light');
  });
  await check('小窗口大字号下导航与历史可滚动，底部操作固定', async () => {
    const originalSize = appWindow.getContentSize();
    const minimumSize = appWindow.getMinimumSize();
    appWindow.setMinimumSize(0, 0);
    appWindow.setContentSize(1000, 560);
    await evaluate('document.documentElement.style.setProperty("--fs-base", "18px"); document.documentElement.dataset.theme = "dark"');
    try {
      await settle();
      for (const selector of ['.rail-view:last-child', '.rail-history .rail-session:last-child .rail-convo']) {
        await evaluate(`document.querySelector(${JSON.stringify(selector)}).focus()`);
        await settle();
        const bounds = await evaluate(`(() => {
          const target = document.querySelector(${JSON.stringify(selector)}).getBoundingClientRect();
          const scroll = document.querySelector('.rail-scroll').getBoundingClientRect();
          const footer = document.querySelector('.rail-foot').getBoundingClientRect();
          return { top: target.top, bottom: target.bottom, scrollTop: scroll.top, scrollBottom: scroll.bottom, footerTop: footer.top, footerBottom: footer.bottom, height: innerHeight };
        })()`);
        assert.ok(bounds.top >= bounds.scrollTop - 1 && bounds.bottom <= bounds.scrollBottom + 1, JSON.stringify(bounds));
        assert.ok(bounds.scrollBottom <= bounds.footerTop + 1 && bounds.footerBottom <= bounds.height + 1, JSON.stringify(bounds));
      }
      await capture('navigation-short-dark');
    } finally {
      await evaluate('document.documentElement.style.removeProperty("--fs-base"); document.documentElement.dataset.theme = "light"; document.querySelector(".rail-scroll").scrollTop = 0');
      appWindow.setContentSize(...originalSize);
      appWindow.setMinimumSize(...minimumSize);
    }
  });
};
