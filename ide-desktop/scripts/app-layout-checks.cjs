'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
module.exports = async function layoutChecks(c) {
  const {appWindow,evaluate,waitFor,settle,check,capture,fixture}=c;
  const output=path.resolve(__dirname,'../out/layout-refactor-20261122');
  const baseline=process.argv.includes('--layout-baseline'), phase=baseline?'before':'after',samples=[];
  const q=s=>'document.querySelector('+JSON.stringify(s)+')';
  async function snapshot(label) {
    const s=await evaluate('(() => {const r=n=>{if(!n)return null;const b=n.getBoundingClientRect();return {left:b.left,right:b.right,top:b.top,bottom:b.bottom,width:b.width,height:b.height}};const shell='+q('.chat-shell')+';return {label:'+JSON.stringify(label)+',viewport:innerWidth,tracks:getComputedStyle(shell).gridTemplateColumns,drawer:shell.dataset.narrow,mode:shell.dataset.auxMode,main:r('+q('.main')+'),rail:r('+q('.rail')+'),preview:r('+q('.preview-sidebar')+'),reading:r('+q('.stream-inner')+'),composer:r('+q('.composer')+'),overflow:document.documentElement.scrollWidth>innerWidth,controls:[...'+q('.main-topbar')+'.querySelectorAll("button")].filter(n=>n.getClientRects().length).map(r)}})()');
    samples.push(s);return s;
  }
  async function size(w) {appWindow.setSize(w,860);await settle();}
  async function shot(name) {const tag='layout-'+phase+'-'+name;await capture(tag);fs.copyFileSync(path.resolve(__dirname,'../out/app-review',tag+'.png'),path.join(output,phase+'-'+name+'.png'));}
  async function domClick(s) {await evaluate(q(s)+'.click()');await settle();}
  async function drag(selector,dx) {
    const p=await evaluate('(() => {const r='+q(selector)+'.getBoundingClientRect();return {x:r.left+r.width/2,y:r.top+Math.min(140,r.height/2)}})()');
    for(const [type,x,buttons] of [['mousePressed',p.x,1],['mouseMoved',p.x+dx,1],['mouseReleased',p.x+dx,0]])await appWindow.webContents.debugger.sendCommand('Input.dispatchMouseEvent',{type,button:'left',buttons,clickCount:1,x,y:p.y});await settle();
  }
  try {
    await size(1440);
    await domClick('.rail-primary-new');await waitFor(q('textarea[aria-label="输入任务或问题"]')+' !== null','layout composer');
    const id='sess_20261122150000_'+Date.now().toString(16).slice(-8);
    const event=p=>appWindow.webContents.send('agent.event',{...p,sessionId:id,workspaceRoot:fixture});
    event({type:'turn_start'});event({type:'assistant_message',text:'# 工作区布局重构\n\n让对话、文件和网页各有位置。输出栏打开后，正文和输入区共享同一条阅读边界。\n\n## 调研与执行\n\n| 模块 | 状态 |\n| --- | --- |\n| 左侧导航 | 可拉伸 |\n| 中央对话 | 保持可读 |\n| 右侧输出 | 按需展开 |\n\n后续消息仍然保留当前上下文。'});event({type:'turn_done',status:'ok'});
    await waitFor(q('.msg-assistant')+'?.textContent.includes("工作区布局重构")','synthetic layout report');
    for(const w of [1440,1000,800]) {await size(w);const s=await snapshot('closed-'+w);if(!baseline)await check('LAYOUT closed '+w,async()=>{assert.ok(s.main.width>=560);assert.equal(s.overflow,false);});}
    await size(1440);fs.writeFileSync(path.join(fixture,'src/layout-result.txt'),'工作区预览\n\n打开结果时保留对话。\n拖动分隔线调整宽度。\n');
    const descriptor=await evaluate('window.zcodeDesktop.preview.describe("src/layout-result.txt")');
    const present=()=>appWindow.webContents.send('preview.presentation',{kind:'file',sessionId:id,workspaceRoot:fixture,order:Date.now(),descriptor});
    present();await waitFor(q('.preview-sidebar')+' !== null','production output pane');
    for(const w of [1920,1440,1280,1100,1000,900,800,640,600]) {
      await size(w);const s=await snapshot('open-'+w);
      if(!baseline)await check('LAYOUT open '+w,async()=>{assert.equal(s.overflow,false);assert.ok(s.preview.width>=320);if(s.mode==='overlay'){assert.ok(Math.abs(s.preview.width-s.viewport)<2);assert.ok(s.main.width>=560);}else{assert.ok(s.main.width>=559);assert.ok(s.main.right<=s.preview.left+1);assert.ok(s.preview.right<=s.viewport+1);assert.ok(s.composer.right<=s.preview.left+1);assert.ok(s.reading.right<=s.preview.left+1);}for(let i=0;i<s.controls.length;i++)for(let j=i+1;j<s.controls.length;j++){const a=s.controls[i],b=s.controls[j];assert.equal(a.left<b.right-1&&a.right>b.left+1&&a.top<b.bottom-1&&a.bottom>b.top+1,false,'header buttons overlap');}});
      if([1440,1000,800].includes(w))await shot('open-'+w);
    }
    if(baseline)return;
    await size(1000);await check('LAYOUT drawer dismisses with Escape and restores focus',async()=>{
      await c.click('.window-navigation button[aria-label="切换侧栏"]');assert.equal(await evaluate(q('.rail')+'.getAttribute("role")'),'dialog');assert.equal(await evaluate(q('.main')+'.inert'),true);
      await c.sendKey({type:'keyDown',key:'Escape',code:'Escape',windowsVirtualKeyCode:27});await c.sendKey({type:'keyUp',key:'Escape',code:'Escape',windowsVirtualKeyCode:27});await settle();assert.equal(await evaluate(q('.main')+'.inert'),false);assert.equal(await evaluate('document.activeElement?.getAttribute("aria-label")'),'切换侧栏');
    });
    await size(800);await check('LAYOUT overlay focus and Escape',async()=>{
      assert.equal(await evaluate(q('.main')+'.inert'),true);assert.equal(await evaluate(q('.preview-sidebar')+'.getAttribute("aria-modal")'),'true');assert.equal(await evaluate(q('.preview-sidebar')+'.contains(document.activeElement)'),true);
      await c.sendKey({type:'keyDown',key:'Escape',code:'Escape',windowsVirtualKeyCode:27});await c.sendKey({type:'keyUp',key:'Escape',code:'Escape',windowsVirtualKeyCode:27});await settle();assert.equal(await evaluate(q('.preview-sidebar')+' !== null'),false);assert.equal(await evaluate(q('.main')+'.inert'),false);
    });
    await size(1440);present();await settle();
    await check('LAYOUT preview drag and double click reset',async()=>{const before=await snapshot('drag-start');await drag('.preview-resize-handle',-60);const after=await snapshot('drag-end');assert.ok(Math.abs(after.preview.width-before.preview.width-60)<3,JSON.stringify({before,after}));await evaluate(q('.preview-resize-handle')+'.dispatchEvent(new MouseEvent("dblclick",{bubbles:true}))');await settle();const reset=await snapshot('reset');assert.ok(Math.abs(reset.preview.width-(reset.viewport-reset.rail.width)*.45)<3);});
    await check('LAYOUT width survives renderer reload',async()=>{const before=await snapshot('pre-reload');await c.reload();await waitFor(q('.rail-primary-new')+' !== null','reloaded layout');await domClick('.rail-primary-new');event({type:'turn_start'});event({type:'turn_done',status:'ok'});present();await waitFor(q('.preview-sidebar')+' !== null','reopened preview after reload');await settle();const after=await snapshot('post-reload');assert.ok(Math.abs(before.preview.width-after.preview.width)<2);assert.ok(after.preview.width>=320);});
    await shot('final');
    await check('LAYOUT maximum navigation width never consumes the conversation',async()=>{
      await domClick('.preview-sidebar button[aria-label="关闭预览栏"]');
      await evaluate(q('.rail-resize-handle')+'.focus()');
      await c.sendKey({type:'keyDown',key:'End',code:'End',windowsVirtualKeyCode:35});await settle();
      assert.equal(await evaluate(q('.rail-resize-handle')+'.getAttribute("aria-valuenow")'),'480');
      await size(1000);const narrow=await snapshot('rail480-1000');assert.equal(narrow.drawer,'true');assert.ok(narrow.main.width>=560);
      present();await settle();const split=await snapshot('rail480-preview1000');assert.ok(split.main.width>=560);assert.ok(split.preview.width>=320);
      await size(1600);await domClick('.preview-sidebar button[aria-label="关闭预览栏"]');
      await evaluate(q('.rail-resize-handle')+'.dispatchEvent(new MouseEvent("dblclick",{bubbles:true}))');await settle();assert.equal(await evaluate(q('.rail-resize-handle')+'.getAttribute("aria-valuenow")'),'232');
    });
    await check('LAYOUT font size 20 keeps both content regions and controls within bounds',async()=>{
      await evaluate('document.documentElement.style.setProperty("--fs-base","20px")');
      present();await size(1000);const s=await snapshot('font20');assert.ok(s.main.width>=560);assert.ok(s.composer.right<=s.preview.left+1);for(const b of s.controls){assert.ok(b.left>=s.main.left);assert.ok(b.right<=s.main.right+1);}
      await evaluate('document.documentElement.style.removeProperty("--fs-base")');
    });
    await check('LAYOUT inspector uses a visible overlay in narrow windows',async()=>{
      await size(1440);await domClick('.preview-sidebar button[aria-label="关闭预览栏"]');await domClick('.git-capsule-seg');await waitFor(q('.inspector')+' !== null','real inspector');await size(800);
      const r=await evaluate('(() => {const node='+q('.inspector')+', r=node.getBoundingClientRect();return {x:r.x,width:r.width,modal:node.getAttribute("aria-modal"),viewport:innerWidth}})()');assert.equal(r.x,0);assert.ok(Math.abs(r.width-r.viewport)<2);assert.equal(r.modal,'true');
      await c.sendKey({type:'keyDown',key:'Escape',code:'Escape',windowsVirtualKeyCode:27});await settle();assert.equal(await evaluate(q('.inspector')+' !== null'),false);
    });

    await check('LAYOUT opening an auxiliary overlay closes the navigation modal',async()=>{
      await size(640);await waitFor(q('.chat-shell')+'.dataset.narrow === "true"','narrow navigation mode');await c.click('.window-navigation button[aria-label="切换侧栏"]');await waitFor(q('.chat-shell')+'.dataset.drawerOpen === "true"','navigation drawer open');
      await c.sendKey({type:'keyDown',key:'s',code:'KeyS',modifiers:3,windowsVirtualKeyCode:83});await c.sendKey({type:'keyUp',key:'s',code:'KeyS',modifiers:3,windowsVirtualKeyCode:83});
      await waitFor(q('.side-chat-panel')+' !== null','auxiliary overlay from drawer');await settle();assert.equal(await evaluate(q('.chat-shell')+'.dataset.drawerOpen'),'false');assert.equal(await evaluate(q('.main')+'.inert'),true);
      assert.equal(await evaluate(q('.side-chat-panel')+'.contains(document.activeElement)'),true);
      await c.sendKey({type:'keyDown',key:'Escape',code:'Escape',windowsVirtualKeyCode:27});await settle();assert.equal(await evaluate(q('.side-chat-panel')+' !== null'),false);assert.equal(await evaluate(q('.main')+'.inert'),false);
    });
  } finally {fs.writeFileSync(path.join(output,phase+'-geometry.json'),JSON.stringify(samples,null,2));}
};
