'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { createServer } = require('node:http');

/*
 * Composer 上下文入口，对着真实的 Electron 窗口跑。
 *
 * 两件单测证明不了的事：
 *   1. 上下文入口默认不遮挡主对话，点击后才打开弹出卡片；
 *   2. 数字是**真的**——界面上显示的已用 token 必须等于 provider 这次真的报告的
 *      值，而不是某个估算或者占位。
 *
 * 所以这里起一个本地 SSE provider，回包里带上 usage（prompt_tokens=40000），
 * 跑一个真回合，然后打开 Composer 的上下文卡片核对真实词元和缓存信息。
 */

const PROMPT_TOKENS = 40_000;

module.exports = async function runContextChecks(context) {
  const { evaluate, waitFor, capture, check, fixture, reload, settle } = context;
  const output = path.join(__dirname, '..', 'out', 'context-review', 'app');
  fs.mkdirSync(output, { recursive: true });
  const original = await evaluate('window.zcodeDesktop.settings.get()');

  const server = createServer((request, response) => {
    request.on('data', () => {});
    request.on('end', () => {
      response.writeHead(200, { 'content-type': 'text/event-stream' });
      response.write(`data: ${JSON.stringify({ choices: [{ delta: { content: '上下文检查：这一轮回一句短的。' } }] })}\n\n`);
      response.write(`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: PROMPT_TOKENS, completion_tokens: 12, total_tokens: PROMPT_TOKENS + 12 } })}\n\n`);
      response.end('data: [DONE]\n\n');
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));

  const input = 'textarea[aria-label="输入任务或问题"]';
  const submit = async (text) => {
    await evaluate(`(() => { const field = document.querySelector(${JSON.stringify(input)}); Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set.call(field, ${JSON.stringify(text)}); field.dispatchEvent(new Event('input', { bubbles: true })); })()`);
    await settle();
    await evaluate(`document.querySelector('button[aria-label="发送消息"]').click()`);
    await settle();
  };

  try {
    const provider = {
      id: 'context-fixture', type: 'custom', label: 'Context fixture', apiFormat: 'openai-chat',
      baseUrl: `http://127.0.0.1:${server.address().port}`, model: 'fixture', models: [{ id: 'fixture' }],
    };
    await evaluate(`window.zcodeDesktop.secrets.setApiKey('context-fixture', 'test-only')`);
    await evaluate(`window.zcodeDesktop.settings.set(${JSON.stringify({ ...original, activeProviderId: provider.id, providers: [...original.providers.filter(item => item.id !== provider.id), provider], recentWorkspaces: [fixture], preferences: { ...original.preferences, 'gen.sendShortcut': 'enter', 'gen.turnNotify': 'never', 'gen.permissionNotify': false } })})`);
    await reload();
    await waitFor('!!document.querySelector(".rail-primary-new")', 'context fixture workspace');

    const entry = await check('CONTEXT Composer 显示上下文入口，默认不展开', async () => {
      const state = await evaluate(`(() => {
        const button = document.querySelector('.composer-context');
        return {
          present: Boolean(button),
          expanded: button?.getAttribute('aria-expanded') === 'true',
          popup: Boolean(document.querySelector('.context-menu')),
        };
      })()`);
      fs.writeFileSync(path.join(output, 'context-panel-state.json'), JSON.stringify(state, null, 2));
      assert.equal(state.present, true, 'Composer 没有上下文入口');
      assert.equal(state.expanded, false, '上下文卡片不应默认展开');
      assert.equal(state.popup, false, '上下文卡片不应默认显示');
      await capture('context-composer-empty');
    });
    assert.equal(entry, true, '上下文入口闸');

    await evaluate(`document.querySelector('.rail-primary-new').click()`);
    await waitFor(`!!document.querySelector(${JSON.stringify(input)})`, 'chat composer');
    await submit('检查上下文面板');
    await waitFor('document.body.textContent.includes("上下文检查")', 'finished fixture reply');
    await waitFor('!!document.querySelector(".composer-context")', '上下文入口');

    await check('CONTEXT Composer 卡片显示真实 usage 与缓存数据', async () => {
      await evaluate('document.querySelector(".composer-context")?.click()');
      await waitFor('!!document.querySelector(".context-menu")', '上下文弹出卡片');
      const text = await evaluate('document.querySelector(".context-menu")?.textContent || ""');
      assert.match(text, /上下文容量/);
      assert.match(text, /缓存命中率/);
      assert.match(text, /4万/);
      assert.match(text, /缓存命中率未提供/);
      await capture('context-composer-filled');
      await evaluate('document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }))');
      await waitFor('!document.querySelector(".context-menu")', '关闭上下文卡片');
    });

    await check('CONTEXT 右侧栏复现容量网格与明细', async () => {
      await evaluate('document.querySelector(".git-capsule-context")?.click()');
      await waitFor('!!document.querySelector("[data-context-sidebar]")', '上下文右侧栏');
      const panel = await evaluate('document.querySelector("[data-context-sidebar]")?.textContent || ""');
      assert.match(panel, /Context window/);
      assert.match(panel, /占用明细/);
      assert.match(panel, /缓存与压缩/);
      assert.equal(await evaluate('document.querySelectorAll("[data-context-grid] .context-grid-cell").length'), 100);
      const geometry = await evaluate(`(() => {
        const rect = (selector) => {
          const node = document.querySelector(selector);
          if (!node) return null;
          const box = node.getBoundingClientRect();
          return { left: box.left, right: box.right, width: box.width, height: box.height };
        };
        return {
          viewport: innerWidth,
          inspector: rect('.inspector'),
          context: rect('[data-context-sidebar]'),
          grid: rect('[data-context-grid]'),
          cell: rect('[data-context-grid] .context-grid-cell'),
        };
      })()`);
      fs.writeFileSync(path.join(output, 'context-inspector-geometry.json'), JSON.stringify(geometry, null, 2));
      assert.ok(geometry.inspector && geometry.inspector.width <= 480.5, JSON.stringify(geometry));
      assert.ok(geometry.grid && geometry.grid.width <= 240.5, JSON.stringify(geometry));
      assert.ok(geometry.cell && geometry.cell.width <= 18.5 && geometry.cell.height <= 18.5, JSON.stringify(geometry));
      await capture('context-inspector');
    });
  } finally {
    await evaluate(`window.zcodeDesktop.settings.set(${JSON.stringify(original)})`).catch(() => undefined);
    await reload().catch(() => undefined);
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
};
