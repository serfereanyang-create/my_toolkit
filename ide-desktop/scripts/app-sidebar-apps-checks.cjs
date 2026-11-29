'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const { dialog, shell, webContents } = require('electron');
const JSZip = require('jszip');

module.exports = async function sidebarChecks({ appWindow, evaluate, click, waitFor, capture, check, ownedDirectory, settle }) {
  const finalOnly = process.argv.includes('--sidebar-grid-only');
  const output = path.join(__dirname, '..', 'out', 'sidebar-apps-review');
  fs.mkdirSync(output, { recursive: true });
  const selected = ownedDirectory('sidebar-selected-files');
  const originalDialog = dialog.showOpenDialog;
  const originalOpenPath = shell.openPath;
  const openedPaths = [];
  let resolveOpened;
  const reports = [];
  let selection = [];
  const server = http.createServer((request, response) => {
    response.setHeader('Content-Type', 'text/html; charset=utf-8');
    const url = new URL(request.url, 'http://localhost');
    const name = url.searchParams.get('app') || 'first';
    response.end(`<!doctype html><html><head><title>${name} 小窗</title></head><body style="font:16px system-ui;background:${name === 'first' ? '#e7f1ff' : '#f2ede5'};padding:20px"><h1>${name} 网页应用</h1><input id="draft" value="初始内容"><a href="/?app=${name}&page=next">下一页</a>${url.pathname === '/frame' ? '<p>EMBEDDED_APP_FRAME_READY</p>' : '<iframe src="/frame?app=frame"></iframe>'}</body></html>`);
  });
  async function record(name, action) {
    const passed = await check(`SIDEBAR ${name}`, action);
    reports.push({ name, ok: passed });
    assert.equal(passed, true, name);
  }
  const domClick = selector => evaluate(`document.querySelector(${JSON.stringify(selector)}).click()`);
  async function showLauncher() {
    if (!await evaluate('!!document.querySelector(".preview-sidebar")')) await click('button[aria-label="展开结果栏"]');
    if (!await evaluate('!!document.querySelector(".sidebar-launcher")')) await domClick('button[aria-label="添加小窗应用"]');
    await waitFor('!!document.querySelector(".sidebar-launcher")', 'sidebar launcher');
  }
  async function pick(category, file) {
    await showLauncher();
    selection = [file];
    await domClick('button[aria-label="打开文件"]');
  }
  async function openWeb(url) {
    await showLauncher();
    await evaluate(`(() => { const input = document.querySelector('#sidebar-app-url'); Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(input,${JSON.stringify(url)}); input.dispatchEvent(new Event('input',{bubbles:true})); })()`);
    await evaluate('document.querySelector(".sidebar-url-form").requestSubmit()');
    await waitFor('!!document.querySelector(".sidebar-browser-address")', 'browser address bar');
  }
  const nativeGuests = () => webContents.getAllWebContents().filter(contents => !contents.isDestroyed() && contents.getURL().startsWith(`http://127.0.0.1:${server.address().port}/`));
  async function guest(name) {
    for (let attempt = 0; attempt < 100; attempt += 1) {
      const contents = nativeGuests().find(item => new URL(item.getURL()).searchParams.get('app') === name);
      if (contents && await contents.executeJavaScript('document.readyState').catch(() => '') === 'complete') return contents;
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    assert.fail(`Native ${name} application never loaded`);
  }
  try {
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    dialog.showOpenDialog = async () => ({ canceled: !selection.length, filePaths: selection });
    shell.openPath = async target => { openedPaths.push(target); resolveOpened?.(target); return ''; };
    const docx = path.join(selected, '文档 #1.docx');
    const zip = new JSZip();
    zip.file('[Content_Types].xml', '<?xml version="1.0"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>');
    zip.file('_rels/.rels', '<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>');
    zip.file('word/document.xml', '<?xml version="1.0"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:r><w:t>SIDEBAR_WORD_ACTUAL_DOCUMENT</w:t></w:r></w:p><w:sectPr><w:pgSz w:w="11906" w:h="16838"/></w:sectPr></w:body></w:document>');
    fs.writeFileSync(docx, await zip.generateAsync({ type: 'nodebuffer' }));
    const xlsx = path.join(selected, '预算.xlsx');
    const pptx = path.join(selected, '演示.pptx');
    fs.copyFileSync(path.join(__dirname, '..', 'tests', 'fixtures', 'cli-created.xlsx'), xlsx);
    fs.copyFileSync(path.join(__dirname, '..', 'tests', 'fixtures', 'cli-created.pptx'), pptx);
    const image = path.join(selected, '预览图.png');
    const imageBase64 = await evaluate(`new Promise(resolve => { const canvas=document.createElement('canvas'); canvas.width=640; canvas.height=360; const context=canvas.getContext('2d'); context.fillStyle='#eaf2ff'; context.fillRect(0,0,640,360); context.fillStyle='#1b4f91'; context.font='bold 32px system-ui'; context.fillText('YOYcode preview', 42, 86); context.fillStyle='#ffffff'; context.fillRect(42,126,556,160); context.fillStyle='#6c8fc4'; context.fillRect(72,158,280,16); context.fillRect(72,198,430,16); context.fillRect(72,238,360,16); canvas.toBlob(async blob => { const data=new Uint8Array(await blob.arrayBuffer()); resolve(btoa(String.fromCharCode(...data))); }, 'image/png'); })`);
    fs.writeFileSync(image, Buffer.from(imageBase64, 'base64'));
    const wav = path.join(selected, '音频.wav');
    const samples = 16000;
    const wave = Buffer.alloc(44 + samples * 2);
    wave.write('RIFF'); wave.writeUInt32LE(wave.length - 8, 4); wave.write('WAVEfmt ', 8); wave.writeUInt32LE(16, 16); wave.writeUInt16LE(1, 20); wave.writeUInt16LE(1, 22); wave.writeUInt32LE(8000, 24); wave.writeUInt32LE(16000, 28); wave.writeUInt16LE(2, 32); wave.writeUInt16LE(16, 34); wave.write('data', 36); wave.writeUInt32LE(samples * 2, 40);
    for (let index = 0; index < samples; index += 1) wave.writeInt16LE(Math.round(Math.sin(index * Math.PI * 2 * 220 / 8000) * 300), 44 + index * 2);
    fs.writeFileSync(wav, wave);
    const video = path.join(selected, '视频.webm');
    const videoBase64 = await evaluate(`new Promise((resolve,reject) => { const canvas=document.createElement('canvas');canvas.width=160;canvas.height=100;const context=canvas.getContext('2d');const stream=canvas.captureStream(10);const recorder=new MediaRecorder(stream,{mimeType:'video/webm;codecs=vp8'});const chunks=[];recorder.ondataavailable=event=>chunks.push(event.data);recorder.onerror=reject;recorder.onstop=async()=>{stream.getTracks().forEach(track=>track.stop());const data=new Uint8Array(await new Blob(chunks).arrayBuffer());resolve(btoa(String.fromCharCode(...data)));};let frame=0;const timer=setInterval(()=>{context.fillStyle=frame%2?'#5684dd':'#42aa76';context.fillRect(0,0,160,100);context.fillStyle='#fff';context.fillText('YOY '+frame,20,50);frame++;},100);recorder.start();setTimeout(()=>{clearInterval(timer);recorder.stop();},700);})`);
    fs.writeFileSync(video, Buffer.from(videoBase64, 'base64'));

    if (!finalOnly) {
    await record('global launcher stays compact and keeps generic file/browser entry points', async () => {
      await showLauncher();
      assert.equal(await evaluate('document.querySelectorAll(".sidebar-app-card").length'), 0);
      assert.equal(await evaluate('!!document.querySelector("button[aria-label=打开文件]")'), true);
      assert.match(await evaluate('document.querySelector(".sidebar-launcher").textContent'), /打开网页.*打开文件/s);
      await capture('sidebar-apps-launcher');
    });
    await record('selected external Word document renders and system-open reaches the selected path', async () => {
      await pick('word', docx);
      await waitFor('document.querySelector(".docx-preview-container")?.textContent.includes("SIDEBAR_WORD_ACTUAL_DOCUMENT")', 'real DOCX body');
      const opened = new Promise(resolve => { resolveOpened = resolve; });
      await domClick('.sidebar-external-button');
      let openTimer;
      await Promise.race([opened, new Promise((_, reject) => { openTimer = setTimeout(() => reject(new Error('System open IPC did not reach shell.openPath')), 3000); })]).finally(() => clearTimeout(openTimer));
      assert.equal(openedPaths.at(-1), docx);
      await capture('sidebar-apps-word');
    });
    await record('Excel and PowerPoint load through real parsers and IPC', async () => {
      await pick('excel', xlsx);
      await waitFor('!!document.querySelector(".xlsx-grid td")', 'Excel cells');
      assert.match(await evaluate('document.querySelector(".xlsx-preview").textContent'), /月份|收入/);
      await pick('powerpoint', pptx);
      await waitFor('!!document.querySelector(".pptx-preview")', 'PowerPoint slides');
      assert.ok((await evaluate('document.querySelector(".pptx-preview").textContent')).length > 15);
      await capture('sidebar-apps-powerpoint');
    });
    await record('PNG preview uses a compact solid canvas instead of the checkerboard frame', async () => {
      await pick('file', image);
      await waitFor('document.querySelector(".image-preview-img")?.naturalWidth === 640', 'PNG image');
      const layout = await evaluate(`(() => { const viewport=document.querySelector('.preview-viewport').getBoundingClientRect(); const image=document.querySelector('.image-preview-img').getBoundingClientRect(); const checker=getComputedStyle(document.querySelector('.image-preview-checkerboard')); return { top:image.top, viewportTop:viewport.top, backgroundImage:checker.backgroundImage, imageWidth:image.width, viewportWidth:viewport.width }; })()`);
      assert.equal(layout.backgroundImage, 'none');
      assert.ok(layout.top <= layout.viewportTop + 16, JSON.stringify(layout));
      assert.ok(layout.imageWidth > 300 && layout.imageWidth <= layout.viewportWidth, JSON.stringify(layout));
      await capture('sidebar-apps-image');
    });
    await record('audio decodes, plays, and closes without leaving playback running', async () => {
      await pick('audio', wav);
      await waitFor('document.querySelector("audio")?.readyState >= 1', 'audio metadata');
      assert.equal(await evaluate('document.querySelector("audio").autoplay'), false);
      assert.ok(await evaluate('document.querySelector("audio").duration > 1'));
      await evaluate('window.sidebarAudio = document.querySelector("audio"); window.sidebarAudio.muted=true; window.sidebarAudio.play()');
      await waitFor('window.sidebarAudio.currentTime > .05', 'audio playback progress');
      await domClick('.preview-tab.active .preview-tab-close');
      assert.equal(await evaluate('window.sidebarAudio.paused && !window.sidebarAudio.getAttribute("src")'), true);
    });
    await record('video decodes real frames and exposes playback controls', async () => {
      await pick('video', video);
      await waitFor('document.querySelector("video")?.videoWidth === 160', 'video frame decode');
      assert.equal(await evaluate('document.querySelector("video").controls && !document.querySelector("video").autoplay'), true);
      await evaluate('document.querySelector("video").muted=true; document.querySelector("video").play()');
      await waitFor('document.querySelector("video")?.currentTime > .05', 'video progress');
      await capture('sidebar-apps-video');
    });
    await record('two web applications retain state across switching and run nested web frames', async () => {
      await openWeb(`http://127.0.0.1:${server.address().port}/?app=first`);
      const first = await guest('first');
      await first.executeJavaScript('window.sidebarKept="kept-first"; document.querySelector("#draft").value="用户未提交的草稿"');
      await openWeb(`http://127.0.0.1:${server.address().port}/?app=second`);
      const second = await guest('second');
      assert.notEqual(first.id, second.id);
      assert.notEqual(first.session, second.session);
      await evaluate('Array.from(document.querySelectorAll(".preview-tab")).find(tab=>tab.textContent.includes("first")).click()');
      await settle();
      assert.equal(await first.executeJavaScript('window.sidebarKept'), 'kept-first');
      assert.equal(await first.executeJavaScript('document.querySelector("#draft").value'), '用户未提交的草稿');
      assert.match(await first.executeJavaScript('document.querySelector("iframe").contentDocument.body.textContent'), /EMBEDDED_APP_FRAME_READY/);
      assert.equal(await first.executeJavaScript('typeof window.zcodeDesktop'), 'undefined');
      await capture('sidebar-apps-browser');
    });
    } else {
      await openWeb(`http://127.0.0.1:${server.address().port}/?app=first`);
      await guest('first');
      await openWeb(`http://127.0.0.1:${server.address().port}/?app=second`);
      await guest('second');
    }
    await record('grid displays multiple native windows and close releases only that page', async () => {
      for (let attempt = 0; attempt < 12; attempt += 1) {
        const extraTabs = await evaluate(`Array.from(document.querySelectorAll('.preview-tab')).filter(tab => !/(first|second)/i.test(tab.textContent || '')).map(tab => tab.getAttribute('title') || '')`);
        if (!extraTabs.length) break;
        await evaluate(`(() => { const tab = Array.from(document.querySelectorAll('.preview-tab')).find(item => !/(first|second)/i.test(item.textContent || '')); tab?.querySelector('button')?.click(); })()`);
        await settle();
      }
      await domClick('.preview-tabbar button[aria-pressed]');
      await waitFor('document.querySelectorAll(".preview-grid-native").length === 2', 'two native grid panes');
      const first = await guest('first');
      const second = await guest('second');
      let views = [];
      for (let attempt = 0; attempt < 80; attempt += 1) {
        views = appWindow.contentView.children.filter(view => [first.id, second.id].includes(view.webContents?.id));
        if (views.length === 2 && views.every(view => view.getBounds().width > 0 && view.getBounds().height > 0)) break;
        await new Promise(resolve => setTimeout(resolve, 40));
      }
      assert.equal(views.length, 2);
      const nativeBounds = views.map(view => ({ id: view.webContents?.id, bounds: view.getBounds() }));
      const hostBounds = await evaluate(`([...document.querySelectorAll('.preview-grid-native')].map(node => { const rect=node.getBoundingClientRect(); return { width:rect.width, height:rect.height, top:rect.top, left:rect.left }; }))`);
      assert.ok(views.every(view => view.getBounds().width > 0 && view.getBounds().height > 0), JSON.stringify({ nativeBounds, hostBounds }));
      await capture('sidebar-apps-grid');
      await evaluate('Array.from(document.querySelectorAll(".preview-tab")).find(tab=>tab.textContent.includes("second")).querySelector("button").click()');
      await waitFor('document.querySelectorAll(".preview-tab").length === 1', 'one remaining browser');
      await new Promise(resolve => setTimeout(resolve, 150));
      assert.equal(second.isDestroyed(), true);
      assert.equal(first.isDestroyed(), false);
    });
    await record('workspace switch closes native panes and invalidates picked file grants', async () => {
      const first = await guest('first');
      const nextWorkspace = ownedDirectory('sidebar-next-workspace');
      await evaluate(`window.zcodeDesktop.workspace.setRoot(${JSON.stringify(nextWorkspace)})`);
      assert.equal(first.isDestroyed(), true);
      const result = await evaluate(`window.zcodeDesktop.preview.openExternal(${JSON.stringify(docx)})`);
      assert.equal(result.ok, false);
    });
  } finally {
    dialog.showOpenDialog = originalDialog;
    shell.openPath = originalOpenPath;
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    fs.writeFileSync(path.join(output, finalOnly ? 'production-grid.json' : 'production.json'), JSON.stringify({ reports, passed: reports.length === (finalOnly ? 2 : 9) && reports.every(report => report.ok), openedPaths, selectedFilesOutsideProject: !finalOnly, productionBundle: true, nativePanePixelCapture: 'unverified: hidden parent returned empty pixels; bounded CDP capture timed out; failure logs preserved' }, null, 2));
  }
};
