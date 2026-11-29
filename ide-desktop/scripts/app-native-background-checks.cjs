'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const crypto = require('node:crypto');
const { spawn } = require('node:child_process');
const sharp = require('sharp');

module.exports = async function nativeBackgroundChecks({ appWindow, evaluate, waitFor, settle, check, capture, fixture, reload }) {
  const output = path.resolve(__dirname, '../out/autonomy-reliability-review/native-agent');
  fs.mkdirSync(output, { recursive: true });
  const nonce = `${Date.now()}-${process.pid}`;
  const statePath = path.join(output, `state-${nonce}.json`), stopPath = statePath + '.stop';
  const originalSettings = await evaluate('window.zcodeDesktop.settings.get()');
  const records = [], calls = [], providerImages = new Set(), sockets = new Set();
  let child, closed = false, stopping = false, stderr = '', step = 0;
  const value = 'Agent native verified 你好';
  const readState = () => { try { return JSON.parse(fs.readFileSync(statePath, 'utf8')); } catch { return null; } };
  async function poll(probe, label, timeout = 12000) { const start = Date.now(); while (Date.now() - start < timeout) { const value = await probe(); if (value) return value; if (closed) throw new Error('Fixture closed: '+stderr); await new Promise(resolve => setTimeout(resolve, 50)); } throw new Error('Timed out: '+label); }
  const record = async (name, action) => { const ok = await check(`NATIVE AGENT ${name}`, action); records.push({ name, ok }); assert.equal(ok, true, name); };
  let window;
  const server = http.createServer((req, res) => {
    let text = ''; req.on('data', data => { text += data; }); req.on('end', () => {
      void (async () => {
        const payload = JSON.parse(text);
        for (const message of payload.messages || []) for (const part of Array.isArray(message.content) ? message.content : []) {
          const url = part.type === 'image_url' ? part.image_url?.url : '';
          if (typeof url === 'string' && url.startsWith('data:image/png;base64,')) providerImages.add(crypto.createHash('sha256').update(Buffer.from(url.split(',')[1], 'base64')).digest('hex'));
        }
        const current = ++step; assert.ok(current <= 7, 'No silent retry in the native fixture');
        const available = new Set((payload.tools || []).map(tool => tool.function?.name));
        for (const name of ['background_native_window_screenshot','background_native_elements','background_native_fill','background_native_press']) assert.ok(available.has(name), `Missing native capability ${name}`);
        assert.equal(available.has('computer_activate'), false, 'background-only task has no foreground activation tool');
        const events = await evaluate('window.nativeAgentEvents || []');
        const failures = events.filter(event => event.type === 'tool_result' && event.ok === false);
        assert.deepEqual(failures.map(event => ({ tool: event.tool, output: event.output })), []);
        const lastTree = events.filter(event => event.type === 'tool_result' && event.tool === 'background_native_elements').at(-1)?.data?.elements;
        let action;
        if (current === 1 || current === 6) action = { name: 'background_native_window_screenshot', input: { window } };
        else if (current === 2 || current === 4) action = { name: 'background_native_elements', input: { window } };
        else if (current === 3) {
          const field = lastTree?.find(element => (element.patterns?.includes('Value') || element.win32?.kind === 'edit') && !element.password && (!element.readOnly || element.win32?.readOnly === false));
          assert.ok(field, 'Use an editable identity from the real control tree');
          action = { name: 'background_native_fill', input: { window, index: field.index, expected: field.name, value } };
        } else if (current === 5) {
          const button = lastTree?.find(element => element.name === 'Apply value'); assert.ok(button);
          action = { name: 'background_native_press', input: { window, index: button.index, expected: button.name } };
        }
        calls.push({ request: current, action: action?.name, modelImageHashes: [...providerImages] });
        if (stopping || res.destroyed) return res.end();
        const delta = action ? { tool_calls: [{ index: 0, id: `native-${current}`, type: 'function', function: { name: action.name, arguments: JSON.stringify(action.input) } }] } : { content: 'NATIVE_BACKGROUND_DONE' };
        res.writeHead(200, { 'Content-Type': 'text/event-stream' }); res.end(`data: ${JSON.stringify({ choices: [{ delta, finish_reason: action ? 'tool_calls' : 'stop' }] })}\n\ndata: [DONE]\n\n`);
      })().catch(error => { if (!res.headersSent) res.writeHead(500, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ error: { message: error.message } })); });
    });
  });
  server.on('connection', socket => { sockets.add(socket); socket.on('close', () => sockets.delete(socket)); });
  try {
    child = spawn('powershell.exe',['-NoProfile','-NonInteractive','-ExecutionPolicy','Bypass','-WindowStyle','Hidden','-File',path.resolve(__dirname,'../tests/fixtures/native-background.ps1'),'-StatePath',statePath,'-StopPath',stopPath],{windowsHide:true,stdio:['ignore','ignore','pipe']});
    child.stderr.on('data', chunk => { stderr = (stderr + chunk).slice(-8000); }); child.once('close',()=>{closed=true}); child.once('error',error=>{closed=true;stderr+=error.message});
    const before = await poll(readState,'owned native fixture'); window = before.title;
    assert.equal(before.onScreen,false); assert.equal(before.focused,false);
    await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
    const provider={id:'native-capture-fixture',type:'custom',label:'Native capture fixture',apiFormat:'openai-chat',baseUrl:`http://127.0.0.1:${server.address().port}`,model:'fixture',models:[{id:'fixture'}]};
    await evaluate('window.zcodeDesktop.secrets.setApiKey("native-capture-fixture","test-only")');
    await evaluate(`window.zcodeDesktop.settings.set(${JSON.stringify({...originalSettings,approval:'auto',activeProviderId:provider.id,providers:[...originalSettings.providers.filter(item=>item.id!==provider.id),provider],recentWorkspaces:[fixture],preferences:{...originalSettings.preferences,theme:'light',computerExecutionMode:'background',taskExecutionMode:'auto','gen.turnNotify':'never','gen.permissionNotify':false}})})`);
    await reload(); await waitFor('!!document.querySelector(".rail-primary-new")','native fixture composer');
    await evaluate(`window.zcodeDesktop.messageQueue.save(${JSON.stringify(fixture)},{messages:[],pausedSessions:[]})`);
    await evaluate('document.querySelector(".rail-primary-new").click()');
    await waitFor('!!document.querySelector("textarea[aria-label=输入任务或问题]")','native input');
    await evaluate('window.nativeAgentEvents=[];window.nativeAgentUnsubscribe=window.zcodeDesktop.agent.onEvent(e=>window.nativeAgentEvents.push(e));undefined');
    await evaluate(`(()=>{const field=document.querySelector('textarea[aria-label="输入任务或问题"]');Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype,'value').set.call(field,${JSON.stringify(`后台操作测试窗口 ${window}。`)});field.dispatchEvent(new Event('input',{bubbles:true}));})()`); await settle();
    await evaluate('document.querySelector("button[aria-label=发送消息]").click()');
    await record('the agent performs its own background capture, native fill, invoke and verification',async()=>{
      await waitFor('window.nativeAgentEvents.some(e=>e.type==="turn_done")','native agent completion');
      const events=await evaluate('window.nativeAgentEvents');
      assert.equal(events.filter(e=>e.type==='tool_result'&&e.ok===false).length,0);
      assert.equal(events.filter(e=>e.type==='tool_result'&&e.ok===true&&e.tool.startsWith('background_native_')).length,6);
      assert.ok(events.some(e=>e.type==='assistant_message'&&e.text.includes('NATIVE_BACKGROUND_DONE')));
      const after=readState(); assert.equal(after.value,value);assert.equal(after.applied,1);assert.equal(after.everForeground,false);assert.equal(after.focused,false);assert.equal(after.onScreen,false);
      records.push({name:'native-state',ok:true,before,after});
    });
    await record('both real PNGs reach the next model request and the final frame appears in the sidebar',async()=>{
      const shots=await evaluate('window.nativeAgentEvents.filter(e=>e.type==="tool_result"&&e.tool==="background_native_window_screenshot"&&e.ok===true)');assert.equal(shots.length,2);
      for(const [index,event] of shots.entries()){
        const image=event.data.computerImage,png=Buffer.from(image.data,'base64');
        const relative=path.relative(fixture,image.path);assert.ok(relative&&!relative.startsWith('..')&&!path.isAbsolute(relative));assert.deepEqual(fs.readFileSync(image.path),png);
        const hash=crypto.createHash('sha256').update(png).digest('hex');assert.ok(providerImages.has(hash));
        const pixels=await sharp(png).removeAlpha().raw().toBuffer();const color=index?[30,150,80]:[180,30,40];let count=0;
        for(let i=0;i<pixels.length;i+=3)if(color.every((v,c)=>Math.abs(v-pixels[i+c])<8))count++;assert.ok(count>2000);
        fs.writeFileSync(path.join(output,index?'after.png':'before.png'),png);
      }
      await waitFor('document.querySelector(".preview-sidebar .image-preview-img")?.naturalWidth>300','actual native PNG in result pane');
      await capture('native-agent-background-result');
    });
  } finally {
    stopping=true;
    const events=await evaluate('window.nativeAgentEvents || []').catch(()=>[]);
    fs.writeFileSync(path.join(output,'results.json'),JSON.stringify({records,calls,providerImageHashes:[...providerImages],passed:records.filter(r=>r.name!=='native-state').length===2&&records.every(r=>r.ok),events:events.map(e=>({...e,data:e.data?.computerImage?{...e.data,computerImage:{...e.data.computerImage,data:`[${e.data.computerImage.data.length} base64 chars]`}}:e.data})),stderr},null,2));
    await evaluate('window.nativeAgentUnsubscribe?.();undefined').catch(()=>{});
    await evaluate(`window.zcodeDesktop.settings.set(${JSON.stringify(originalSettings)})`).catch(()=>{});
    for(const socket of sockets)socket.destroy();if(server.listening)await new Promise(resolve=>server.close(resolve));
    fs.writeFileSync(stopPath,'stop');if(child&&!closed)await Promise.race([new Promise(resolve=>child.once('close',resolve)),new Promise(resolve=>setTimeout(resolve,3000))]);if(child&&!closed)child.kill();
  }
};
