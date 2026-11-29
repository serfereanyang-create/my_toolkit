'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

// Uses the existing light production-App fixture. Agent events below are an
// explicitly synthetic display fixture; real tool dispatch is checked elsewhere.
module.exports = async function workbenchDesignChecks(c) {
  const { appWindow, evaluate, waitFor, settle, capture, check, fixture } = c;
  const output = path.resolve(__dirname, '../out/workbench-redesign-20261122');
  fs.mkdirSync(output, { recursive: true });
  const q = selector => `document.querySelector(${JSON.stringify(selector)})`;
  const click = async selector => { await evaluate(`${q(selector)}.click()`); await settle(); };
  const input = 'textarea[aria-label="输入任务或问题"]';
  const samples = [];
  const record = async (name, run) => {
    const ok = await check(`WORKBENCH ${name}`, run);
    assert.equal(ok, true, name);
  };
  const screenshot = async name => {
    const tag = 'workbench-' + name;
    await capture(tag);
    fs.copyFileSync(path.join(__dirname, '../out/app-review', tag + '.png'), path.join(output, name + '.png'));
  };
  async function geometry(name) {
    const result = await evaluate(`(() => {
      const rect = n => {if(!n)return null;const r=n.getBoundingClientRect();return {x:r.x,y:r.y,width:r.width,height:r.height,right:r.right,bottom:r.bottom}};
      const visible = n => n.getClientRects().length && getComputedStyle(n).visibility!=='hidden' && n.getBoundingClientRect().width>0;
      return {name:${JSON.stringify(name)},width:innerWidth,theme:document.documentElement.dataset.theme,mode:${q('.chat-shell')}.dataset.auxMode,
        overflow:document.documentElement.scrollWidth>innerWidth,
        header:rect(${q('.main-header')}),heading:rect(${q('.main-heading')}),composer:rect(${q('.composer')}),
        preview:rect(${q('.preview-sidebar')}),reading:rect(${q('.stream-inner')}),
        controls:[...${q('.composer-bar')}.querySelectorAll('button')].filter(visible).map(n=>({...rect(n),label:n.getAttribute('aria-label')}))};
    })()`);
    samples.push(result);
    return result;
  }
  try {
    appWindow.setSize(1440, 900); await settle();
    await click('.rail-primary-new');
    await waitFor(`${q(input)} !== null`, 'redesigned composer');
    await record('new task has a clear starting surface and working suggestions', async () => {
      assert.equal(await evaluate(`${q('.chat-welcome-title')}.textContent`), '想做点什么？');
      assert.equal(await evaluate('document.querySelectorAll(".chat-welcome-chip").length'), 3);
      await click('.chat-welcome-chip');
      assert.equal(await evaluate(`${q(input)}.value`), '梳理这个项目的结构');
      assert.equal(await evaluate('document.documentElement.dataset.theme'), 'light');
    });
    await screenshot('new-task-1440');
    await record('task header and right-aligned controls remain usable at narrow widths', async () => {
      for (const width of [1440, 1000, 800, 640]) {
        appWindow.setSize(width, 900); await settle();
        const s = await geometry('new-task-' + width);
        assert.equal(s.overflow, false); assert.ok(s.heading.width > 80);
        assert.ok(s.composer.bottom < 901);
        for (const r of s.controls) assert.ok(r.x >= s.composer.x - 1 && r.right <= s.composer.right + 1, r.label);
        for(let i=0;i<s.controls.length;i++) for(let j=i+1;j<s.controls.length;j++) {
          const a=s.controls[i],b=s.controls[j];
          assert.equal(a.x < b.right-1 && a.right > b.x+1 && a.y < b.bottom-1 && a.bottom > b.y+1, false, JSON.stringify([a,b]));
        }
      }
    });
    appWindow.setSize(1440, 900); await settle();
    // Send through the existing local mock CLI so the request card has a real
    // onSend -> IPC -> session lifecycle, then add synthetic presentation events.
    await evaluate('window.workbenchEvents=[];window.workbenchUnsubscribe=window.zcodeDesktop.agent.onEvent(e=>window.workbenchEvents.push(e));undefined');
    await click('button[aria-label="发送消息"]');
    await waitFor(`${q('.msg-user')} !== null && !${q('.composer-stop')}`, 'mock request completes');
    const id = await evaluate('window.workbenchEvents.find(e=>e.type==="turn_start")?.sessionId');
    assert.ok(id, 'local mock emits a session ID');
    const event = payload => appWindow.webContents.send('agent.event', { ...payload, sessionId: id, workspaceRoot: fixture });
    event({ type: 'turn_start' });
    event({ type: 'tool_start', tool: 'read_file', toolCallId: 'workbench-display-read', input: { path: 'src/session.ts' } });
    event({ type: 'tool_result', tool: 'read_file', toolCallId: 'workbench-display-read', ok: true, output: 'export const tokenVersion = 2;', durationMs: 22 });
    event({ type: 'assistant_message', text: '# 让工作区回到工作本身\n\n导航、对话与作品各有位置。执行过程沿着时间线展开，完成的内容保留在右侧。\n\n## 这次的设计\n\n| 区域 | 作用 |\n| --- | --- |\n| 导航 | 切换项目与任务 |\n| 对话 | 交代需求，跟进过程 |\n| 工作面板 | 查看文件和网页 |\n\n### 下一步\n\n继续发送任务，或者在旁边打开已有文件。' });
    event({ type: 'turn_done', status: 'ok' });
    await waitFor('document.body.textContent.includes("让工作区回到工作本身") && !document.querySelector(".composer-stop")', 'synthetic design reply');
    await record('request, execution, and reply have separate visual hierarchy', async () => {
      assert.equal(await evaluate(`${q('.request-caption')}.textContent`), '你的任务');
      assert.equal(await evaluate(`${q('.reply-caption')} !== null`), true);
      assert.equal(await evaluate(`${q('.turn-summary')} !== null`), true);
      assert.equal(await evaluate(`${q('.workspace-breadcrumb')}.textContent.includes('fixture')`), true);
      assert.equal(await evaluate(`${q('.main-title')}.textContent === 'fixture'`), false);
      assert.equal(await evaluate(`${q('.task-status')} !== null`), false);
    });
    // Keep the final report visible in captures even if viewport resizing has
    // correctly suspended automatic following while the fixture was running.
    const showReply = async () => {
      await evaluate(`(() => {const stream=${q('.stream')};stream.scrollTop=stream.scrollHeight;})()`);
      await settle();
    };
    await showReply();
    await screenshot('conversation-1440');
    const file = path.join(fixture, 'src/workbench-result.txt');
    fs.writeFileSync(file, '工作区设计说明\n\n01  清晰的项目与任务导航\n02  独立的对话与执行时间线\n03  可拉伸的文档工作面板\n\n这里显示真实文件内容。\n');
    const descriptor = await evaluate('window.zcodeDesktop.preview.describe("src/workbench-result.txt")');
    appWindow.webContents.send('preview.presentation', { kind: 'file', sessionId: id, workspaceRoot: fixture, order: Date.now(), descriptor });
    await waitFor(`${q('.task-text-preview')}?.textContent.includes('这里显示真实文件内容')`, 'real file preview');
    await record('work panel title and document reflect the real open file', async () => {
      assert.equal(await evaluate(`${q('.sidebar-apps-header strong')}.textContent`), 'workbench-result.txt');
      assert.equal(await evaluate(`${q('.output-panel-count')}.textContent`), '1');
    });
    for (const width of [1440, 1000, 800]) {
      appWindow.setSize(width, 900); await settle();
      await showReply();
      await record('result canvas at ' + width, async () => {
        const s = await geometry('result-' + width); assert.equal(s.overflow, false);
        assert.ok(s.preview.width >= 320);
        if(s.mode==='docked') assert.ok(s.composer.right <= s.preview.x + 1);
        else assert.ok(Math.abs(s.preview.width-s.width) < 2);
      });
      await screenshot('result-' + width);
    }
    appWindow.setSize(1440, 900); await settle();
    await record('closing the result returns the intact conversation', async () => {
      await click('button[aria-label="关闭预览栏"]');
      assert.equal(await evaluate(`${q('.preview-sidebar')} !== null`), false);
      assert.equal(await evaluate('document.body.textContent.includes("让工作区回到工作本身")'), true);
      assert.equal(await evaluate(`${q('.main')}.inert`), false);
    });
    await record('removed UI stays removed', async () => {
      for (const selector of ['.workspace-tools-panel', '.toast-layer', '.pet-widget', '.conversation-notes', '.result-window'])
        assert.equal(await evaluate(`${q(selector)} !== null`), false, selector);
    });
    for(const key of ['Home', 'reset', 'End']) {
      await record('help menu stays readable with rail ' + key, async () => {
        await evaluate(key === 'reset'
          ? `${q('.rail-resize-handle')}.dispatchEvent(new MouseEvent('dblclick',{bubbles:true}))`
          : `${q('.rail-resize-handle')}.dispatchEvent(new KeyboardEvent('keydown',{key:${JSON.stringify(key)},bubbles:true}))`);
        await settle();
        await c.click('.rail-foot-anchor > button');
        await waitFor(`${q('.help-menu')} !== null`, 'help menu');
        const menu = await evaluate(`(() => {
          const r=n=>{const b=n.getBoundingClientRect();return {x:b.x,right:b.right,y:b.y,bottom:b.bottom,width:b.width,height:b.height,scroll:n.scrollWidth,client:n.clientWidth}};
          const m=${q('.help-menu')};return {menu:r(m),rail:r(${q('.rail')}),rows:[...m.querySelectorAll('button')].map(r),focus:m.contains(document.activeElement)};
        })()`);
        assert.ok(menu.menu.x >= menu.rail.x && menu.menu.right <= menu.rail.right);
        assert.ok(menu.menu.y > 40 && menu.menu.width > 160);assert.equal(menu.focus, true);
        for (let i=0;i<menu.rows.length;i++) {
          const row=menu.rows[i]; assert.ok(row.scroll<=row.client+1);assert.ok(row.bottom<=menu.menu.bottom);
          if(i)assert.ok(menu.rows[i-1].bottom<=row.y+1);
        }
        await c.sendKey({type:'keyDown',key:'Tab',code:'Tab',windowsVirtualKeyCode:9});
        assert.equal(await evaluate(`${q('.help-menu')}.contains(document.activeElement)`), true);
        await c.sendKey({type:'keyDown',key:'Escape',code:'Escape',windowsVirtualKeyCode:27});await settle();
        assert.equal(await evaluate(`${q('.help-menu')} !== null`), false);
        assert.equal(await evaluate(`${q('.rail-foot-anchor > button')}===document.activeElement`), true);
      });
    }
    await record('macOS selector retains native button spacing in the CSS cascade', async () => {
      const platform=await evaluate(`${q('.window-toolbar')}.getAttribute('data-platform')`);
      try {
        await evaluate(`${q('.window-toolbar')}.setAttribute('data-platform','darwin')`);
        assert.equal(await evaluate(`getComputedStyle(${q('.window-toolbar')}).paddingLeft`), '78px');
        assert.ok(await evaluate(`(() => { const toolbar=${q('.window-toolbar')}, nav=${q('.window-navigation')}; return nav.getBoundingClientRect().left >= parseFloat(getComputedStyle(toolbar).paddingLeft) - 1; })()`));
      } finally {
        await evaluate(platform === null ? `${q('.window-toolbar')}.removeAttribute('data-platform')` : `${q('.window-toolbar')}.setAttribute('data-platform',${JSON.stringify(platform)})`);
      }
    });
  } finally {
    await evaluate('window.workbenchUnsubscribe?.();undefined').catch(() => {});
    fs.writeFileSync(path.join(output, 'design-geometry.json'), JSON.stringify(samples, null, 2));
  }
};
