'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const { app } = require('electron');

module.exports = async function ({ appWindow, evaluate, click, waitFor, settle, check, fixture, reload }) {
  const output = path.resolve(__dirname, '../out/browser-performance-review');
  fs.mkdirSync(output, { recursive: true });
  const baseline = process.argv.includes('--baseline');
  appWindow.showInactive();
  appWindow.moveTop();
  const metrics = { baseline, windowVisible: appWindow.isVisible(), gpu: app.getGPUFeatureStatus(), samples: [], requests: [] };
  const sockets = new Set();
  const server = http.createServer((req, res) => {
    metrics.requests.push(req.url);
    if (req.url === '/favicon.ico') { res.writeHead(204); res.end(); return; }
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(`<!doctype html><meta charset="utf-8"><title>侧栏小网页 ${req.url}</title><style>body{background:#f7f7f5;color:#242424;font:16px system-ui;margin:24px}input{padding:8px}a{display:block;margin:16px 0}</style><h1>侧栏小网页</h1><p>本地页面，无外部资源。</p><input id="draft" value="保留输入"><a href="/second">下一页</a><script>window.framesSeen=0;function frame(){window.framesSeen++;requestAnimationFrame(frame)}requestAnimationFrame(frame)</script>`);
  });
  server.on('connection', socket => { sockets.add(socket); socket.once('close', () => sockets.delete(socket)); });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
  const guests = () => appWindow.contentView.children.filter(view => view.webContents && !view.webContents.isDestroyed());
  const input = async (selector, value) => {
    await evaluate(`(() => { const el=document.querySelector(${JSON.stringify(selector)});Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(el,${JSON.stringify(value)});el.dispatchEvent(new Event('input',{bubbles:true})); })()`);
    await settle();
  };
  async function open(url) {
    assert.equal(await evaluate('!!document.querySelector(".preview-sidebar")'), true, 'open a result before adding browser tabs');
    if (!await evaluate('!!document.querySelector(".sidebar-launcher")')) await evaluate('document.querySelector("button[aria-label=添加小窗应用]").click()');
    await input('#sidebar-app-url', url);
    await evaluate('document.querySelector(".sidebar-url-form").requestSubmit()');
    await waitFor(`document.querySelector('.sidebar-browser-address input')?.value === ${JSON.stringify(url)}`, 'sidepane address');
    await waitFor('!!document.querySelector("button[aria-label=刷新预览]")', 'loaded browser');
    return guests().find(view => view.webContents.getURL() === url);
  }
  async function sample(label, view, ms = 1000) {
    const probe = '({frames:window.framesSeen,visibility:document.visibilityState,draft:document.querySelector("#draft")?.value})';
    const before = await view.webContents.executeJavaScript(probe);
    const start = performance.now();
    await sleep(ms);
    const after = await view.webContents.executeJavaScript(probe);
    const value = { label, bounds: view.getBounds(), elapsedMs: performance.now() - start, frames: after.frames - before.frames, documentVisibility: after.visibility, draft: after.draft };
    metrics.samples.push(value);
    return value;
  }
  const originalBounds = new Map();
  const boundsCalls = [];
  const wrap = view => {
    if (originalBounds.has(view)) return;
    const original = view.setBounds;
    originalBounds.set(view, original);
    view.setBounds = function (rect) { boundsCalls.push({ id: view.webContents.id, ...rect }); return original.call(this, rect); };
  };
  try {
    // Open through the same file-result path as normal users; no alternate UI.
    fs.writeFileSync(path.join(fixture, 'sidebar-performance.html'), '<!doctype html><title>侧栏验证</title><p>侧栏验证</p>');
    await reload();
    await waitFor('!!document.querySelector(".rail")', 'fixture reload');
    await click('.rail button[aria-label="新标签页"]');
    await waitFor('!!document.querySelector(".newtab-page")', 'new tab');
    await click('[data-newtab-action="files"]');
    await waitFor('!!document.querySelector(".file-tree")', 'files');
    await waitFor('Array.from(document.querySelectorAll(".file-tree button")).some(b=>b.textContent.trim()==="sidebar-performance.html")', 'fixture HTML in file tree');
    await evaluate('[...document.querySelectorAll(".file-tree button")].find(b=>b.textContent.trim()==="sidebar-performance.html").click()');
    await waitFor('!!document.querySelector(".preview-sidebar")', 'result sidebar');
    const first = await open(base + '/first');
    assert.ok(first, 'first real native view'); wrap(first);
    await first.webContents.executeJavaScript('document.querySelector("#draft").value="测试输入保留"');
    await sample('active-first', first);
    const beforeBounds = boundsCalls.length;
    // A capture-phase scroll listener receives scrolls from the conversation
    // too, even though the fixed sidebar rectangle does not change.
    await evaluate('new Promise(resolve=>{let n=0;function tick(){document.dispatchEvent(new Event("scroll",{bubbles:true}));if(++n<60)requestAnimationFrame(tick);else resolve()}requestAnimationFrame(tick)})');
    await settle();
    metrics.unchangedScrollNativeBounds = boundsCalls.length - beforeBounds;
    const second = await open(base + '/second');
    assert.ok(second && second !== first); wrap(second);
    await sleep(500);
    const hidden = await sample('inactive-first', first);
    const active = await sample('active-second', second);
    if (!baseline) await check('PERFORMANCE inactive browser is natively hidden and stops animation', async () => {
      assert.equal(hidden.documentVisibility, 'hidden');
      assert.ok(hidden.frames <= 2, JSON.stringify(hidden));
      assert.ok(active.frames >= 5, JSON.stringify(active));
    });
    await evaluate('document.querySelectorAll(".preview-tab")[1].click()');
    await waitFor(`document.querySelector('.sidebar-browser-address input')?.value === ${JSON.stringify(base + '/first')}`, 'restored first');
    await sleep(250);
    const restored = await sample('restored-first', first);
    await check('PERFORMANCE tab switch preserves URL, input and a single load', async () => {
      assert.equal(restored.draft, '测试输入保留');
      assert.equal(metrics.requests.filter(url => url === '/first').length, 1);
      assert.ok(restored.frames >= 5, JSON.stringify(restored));
    });
    await check('PERFORMANCE repeated unchanged rectangles do not reach native layout', async () => {
      const before = boundsCalls.length;
      const id = await evaluate('document.querySelector(".preview-tab.active").dataset.previewTabId');
      const rect = first.getBounds();
      await evaluate(`Promise.all(Array.from({length:100},()=>window.zcodeDesktop.preview.setPaneBounds(${JSON.stringify('sidebar-')}+${JSON.stringify(id)},${JSON.stringify(rect)})))`);
      metrics.repeatedBoundsNativeCalls = boundsCalls.length - before;
      if (!baseline) { assert.equal(metrics.repeatedBoundsNativeCalls, 0); assert.equal(metrics.unchangedScrollNativeBounds, 0); }
    });
    // Record main UI frame gaps during the same preview lifecycle.
    metrics.mainFrames = await evaluate('new Promise(resolve=>{const gaps=[];let last=performance.now();function tick(now){gaps.push(now-last);last=now;if(gaps.length<90)requestAnimationFrame(tick);else resolve({count:gaps.length,max:Math.max(...gaps),over50:gaps.filter(g=>g>50).length})}requestAnimationFrame(tick)})');
    await evaluate('document.querySelector("button[aria-label=关闭预览栏]").click()');
    await sleep(250);
    const closed = await sample('sidebar-closed', first);
    if (!baseline) await check('PERFORMANCE closing the sidebar stops its native page', async () => { assert.equal(closed.documentVisibility, 'hidden'); assert.ok(closed.frames <= 2, JSON.stringify(closed)); });
    metrics.processes = app.getAppMetrics().map(({pid,type,cpu,memory})=>({pid,type,cpu,memory}));
  } finally {
    for (const [view, original] of originalBounds) view.setBounds = original;
    for (const socket of sockets) socket.destroy();
    await new Promise(resolve => server.close(resolve));
    fs.writeFileSync(path.join(output, baseline ? 'performance-before.json' : 'performance-after.json'), JSON.stringify(metrics, null, 2));
    console.log(JSON.stringify(metrics, null, 2));
  }
};
