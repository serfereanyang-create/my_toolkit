'use strict';

const assert = require('node:assert/strict');

/**
 * The former workspace-tools drawer is intentionally absent from the product
 * UI. Its skills, review, reflection, audit and subagent services remain
 * available to the autonomous CLI/IPC runtime.
 */
module.exports = async function workspaceToolsChecks({ evaluate, check }) {
  await check('自主 Agent 能力不显示工具侧栏', async () => {
    assert.equal(await evaluate('!!document.querySelector(".workspace-tools-panel")'), false);
    assert.equal(await evaluate('!!document.querySelector(".main-topbar-panel-button")'), false);
    assert.equal(await evaluate('!!document.querySelector("[aria-label=\\"工作区工具面板\\"]")'), false);
    assert.equal(await evaluate('!!document.querySelector("[aria-label=\\"查看侧栏\\"]")'), false);
  });
  await check('命令面板和快捷键不再暴露工具侧栏', async () => {
    assert.equal(await evaluate('!!document.querySelector("[data-command-id=\\"panels.workspacetools\\"]")'), false);
    assert.equal(await evaluate('document.body.textContent.includes("切换工作区工具")'), false);
  });
  return { ok: true, mode: 'workspace-tools-ui-removed', checks: 2 };
};
