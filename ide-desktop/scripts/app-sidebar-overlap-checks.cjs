'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

// Production App/IPC/CSS with explicit synthetic layout metadata (+1157,
// running turn and task plan). This verifies geometry, not task execution.
module.exports = async function sidebarOverlapChecks(context) {
  const { appWindow, evaluate, click, waitFor, check, reload, settle, capture, fixture } = context;
  const output = path.join(__dirname, '../out/sidebar-overlap-review');
  fs.mkdirSync(output, { recursive: true });
  const originalSettings = await evaluate('window.zcodeDesktop.settings.get()');
  const gitEnv = { ...process.env };
  for (const key of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_COMMON_DIR', 'GIT_INDEX_FILE']) delete gitEnv[key];
  const git = (...args) => execFileSync('git', args, { cwd: fixture, env: gitEnv, encoding: 'utf8', windowsHide: true, stdio: 'pipe' }).trim();
  assert.equal(JSON.parse(fs.readFileSync(path.join(fixture, '.app-review-owned.json'), 'utf8')).owner, 'yoycode-app-review-v1');
  const originalBranch = git('branch', '--show-current');
  const branch = 'aicode/board-sidebar-layout-long-branch-name-for-narrow-conversation';
  const release = () => appWindow.webContents.send('agent.event', {type:'turn_done',status:'ok',sessionId:layoutSession,workspaceRoot:fixture});
  const samples = [];
  let layoutSession;
  const publishBoard = () => appWindow.webContents.send('agent.event', {
    type: 'task_board_updated', id: 'layout-review-board', boardId: 'layout-review-board', sessionId: layoutSession,
    workspaceRoot: fixture, title: 'Sidebar layout fixture', goal: 'Layout fixture only', status: 'active', runtimeMode: 'executing',
    tasks: [1,2,3,4].map(index=>({id:`layout-${index}`,title:`Layout step ${index}`,status:'pending',dependsOn:[]})),
  });
  function measure() {
    const rect = selector => { const node=document.querySelector(selector);if(!node)return null;const r=node.getBoundingClientRect();return {left:r.left,right:r.right,top:r.top,bottom:r.bottom,width:r.width,height:r.height,scroll:node.scrollWidth,client:node.clientWidth}; };
    return { viewport:innerWidth, main:rect('.main'), header:rect('.main-topbar'), git:rect('.git-capsule'), preview:rect('.preview-sidebar'),
      composer:rect('.composer'), controls:rect('.composer-bar'), footer:rect('.composer-footer'), send:rect('.composer-send:not(.composer-stop)'), stop:rect('.composer-stop'),
      headerButtons:[...document.querySelectorAll('.main-topbar button')].filter(node=>node.getClientRects().length).map(node=>{const r=node.getBoundingClientRect();return {text:node.textContent,left:r.left,right:r.right,top:r.top,bottom:r.bottom,scroll:node.scrollWidth,client:node.clientWidth};}) };
  }
  const snapshot = () => evaluate(`(${measure.toString()})()`);
  const inside = (child, parent) => child && parent && child.left >= parent.left - 1 && child.right <= parent.right + 1 && child.top >= parent.top - 1 && child.bottom <= parent.bottom + 1;
  const intersect = (a,b) => Math.min(a.right,b.right)-Math.max(a.left,b.left)>1 && Math.min(a.bottom,b.bottom)-Math.max(a.top,b.top)>1;
  async function setFont(size) {
    await evaluate(`document.querySelector('.rail-item.rail-settings').click()`);
    await waitFor(`Boolean(document.querySelector('.settings-view'))`, 'appearance settings');
    await evaluate(`Array.from(document.querySelectorAll('.settings-nav-item')).find(node=>node.textContent.trim()==='外观').click()`);
    await waitFor(`Boolean(document.querySelector('input[aria-label="UI 字号"]'))`, 'font size field');
    await evaluate(`(() => {const node=document.querySelector('input[aria-label="UI 字号"]');Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(node,${size});node.dispatchEvent(new Event('input',{bubbles:true}));node.blur();})()`);
    await waitFor(`(async()=> (await window.zcodeDesktop.settings.get()).preferences.uiFontSize===${size})()`, 'persisted font size');
    await evaluate(`document.querySelector('.back-button').click()`);
    await waitFor(`Boolean(document.querySelector('.composer'))`, 'conversation after font change');
  }
  async function showRunningFixture() {
    await waitFor(`document.querySelector('button[aria-label="发送消息"]')?.getAttribute('aria-busy')!=='true'`, 'session ready');
    appWindow.webContents.send('agent.event',{type:'turn_start',sessionId:layoutSession,workspaceRoot:fixture});
    await waitFor(`Boolean(document.querySelector('.composer-stop'))`, 'real running controls');
    publishBoard();await settle();
  }
  try {
    const source = JSON.parse(fs.readFileSync(path.join(fixture, '.aicode/sessions/sess_20261116014856_34c4193d.json'), 'utf8'));
    const id = 'sess_20261116140000_51deba12';
    layoutSession=id;
    const sessionFile = path.join(fixture, '.aicode/sessions', `${id}.json`);
    if (fs.existsSync(sessionFile)) assert.equal(JSON.parse(fs.readFileSync(sessionFile, 'utf8')).sidebarLayoutReview, true);
    const nextRequest=source.messages.findIndex((message,index)=>index>0&&message.role==='user'&&!message.content.startsWith('You are executing one task from an approved project board.'));
    if(nextRequest>0){source.messages=source.messages.slice(0,nextRequest);const cutoff=Date.parse(source.messages.at(-1).createdAt);source.toolCalls=source.toolCalls.filter(call=>Date.parse(call.createdAt)<=cutoff);}
    source.id=id;source.updatedAt=new Date().toISOString();source.sidebarLayoutReview=true;
    for (const call of source.toolCalls || []) if(call.tool==='write_file'&&call.ok&&call.data) {call.data.added=1157;call.data.removed=0;}
    source.taskRuntime.mode='idle';
    fs.writeFileSync(sessionFile, JSON.stringify(source));
    await evaluate(`window.zcodeDesktop.settings.set(${JSON.stringify({...originalSettings,providers:originalSettings.providers.map(row=>row.id===originalSettings.activeProviderId?{...row,model:'deepseek-v4.1-flash'}:row),preferences:{...originalSettings.preferences,uiFontSize:14,reasoningEffort:'high','gen.turnNotify':'never','gen.permissionNotify':false}})})`);
    git('switch','-C',branch);
    // A previous smoke invocation can leave the Chromium profile remembering a
    // different conversation. Clear only that selection before reload so the
    // startup restore cannot race the explicit fixture click below.
    await evaluate('Object.keys(localStorage).filter(key => key.startsWith("yoycode.active-session.v1:")).forEach(key => localStorage.removeItem(key));');
    await reload();
    const row=`.rail-session[data-session-id="${id}"] .rail-convo`;
    await waitFor(`Boolean(document.querySelector(${JSON.stringify(row)}))`, 'layout session');
    await evaluate(`document.querySelector(${JSON.stringify(row)}).click()`);
    await waitFor(`document.querySelector('.rail-session[data-session-id="${id}"]')?.classList.contains('active')`, 'layout session active');
    await waitFor(`document.querySelector('.task-files-trigger b')?.textContent==='2' && document.querySelector('button[aria-label="发送消息"]')?.getAttribute('aria-busy')!=='true'`, 'restored header fixture');
    publishBoard();await settle();
    await click('.task-files-trigger');
    await evaluate(`Array.from(document.querySelectorAll('.task-file-row')).find(node=>node.textContent.includes('task-files-result.txt')).click()`);
    await waitFor(`Boolean(document.querySelector('.preview-sidebar'))`, 'real output sidebar');
    const fonts=process.argv.includes('--overlap-baseline')?[14]:[14,20];
    for(const size of fonts) {
      appWindow.setSize(1440,900);await settle();
      if(size!==14)await setFont(size);
      await showRunningFixture();
      const widths=process.argv.includes('--overlap-baseline')?[1200]:[1000,1200,1440];
      for(const width of widths) {
        appWindow.setSize(width,900);await settle();
        const state=await snapshot();state.font=size;samples.push(state);
        await check(`SIDEBAR HEADER ${width}px font ${size}: all labels stay inside the conversation`,async()=>{
          assert.ok(state.headerButtons.length>=4);
          for(const button of state.headerButtons){assert.ok(inside(button,state.header),JSON.stringify(button));assert.ok(button.scroll<=button.client+1,JSON.stringify(button));}
          for(let a=0;a<state.headerButtons.length;a++)for(let b=a+1;b<state.headerButtons.length;b++)assert.equal(intersect(state.headerButtons[a],state.headerButtons[b]),false,JSON.stringify([state.headerButtons[a],state.headerButtons[b]]));
          assert.ok(state.header.right<=state.preview.left+1);
          assert.ok(state.header.scroll<=state.header.client+1);
        });
        await check(`SIDEBAR COMPOSER ${width}px font ${size}: stop and send stay inside the input`,async()=>{
          assert.ok(inside(state.send,state.composer),JSON.stringify(state));
          assert.ok(inside(state.stop,state.composer),JSON.stringify(state));
          assert.equal(intersect(state.send,state.stop),false);
          assert.ok(state.composer.scroll<=state.composer.client+1);
          assert.ok(state.footer.scroll<=state.footer.client+1);
          assert.ok(state.footer.right<=state.preview.left+1);
        });
        await capture(`sidebar-overlap-${width}-font${size}${process.argv.includes('--overlap-baseline')?'-before':''}`);
      }
      release();
      await waitFor(`!document.querySelector('.composer-stop')`, 'running layout fixture cleared');
    }
  } finally {
    release();
    fs.writeFileSync(path.join(output,process.argv.includes('--overlap-baseline')?'before-bounds.json':'after-bounds.json'),JSON.stringify(samples,null,2));
    await evaluate(`window.zcodeDesktop.settings.set(${JSON.stringify(originalSettings)})`).catch(()=>undefined);
    if(originalBranch)git('switch',originalBranch);
  }
};
