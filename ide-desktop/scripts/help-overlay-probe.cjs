'use strict';
process.on('uncaughtException', (e) => { console.error(e); process.exit(1); });
process.on('unhandledRejection', (e) => { console.error(e); process.exit(1); });
require('./lib/probe-guard.cjs');

/*
 * help-overlay-probe.cjs — instrumented audit of HelpOverlay focus behaviour.
 *
 * Drives scripts/help-overlay-preview.tsx (the real HelpOverlay + real dialog
 * CSS) in a hidden Electron window, moving focus with real CDP key events.
 *
 * What it answers, row by row:
 *   aria     — role / aria-modal / aria-labelledby actually present, plus the
 *              computed accessible name from Chromium's own AX tree
 *   open     — where document.activeElement lands after opening
 *   tab      — 6× Tab / 6× Shift+Tab, always inside the overlay?
 *   esc      — closes, and hands focus back to the trigger?
 *   repeat   — 3× open→Esc, is the focus target stable?
 *   nested   — help + ConfirmDialog stacked: does Esc close only the top one?
 *   stacking — is `position: fixed` actually fixed where the app renders it?
 *
 * Every measurement is printed as a row; nothing is inferred from source.
 */

const { app, BrowserWindow } = require('electron');
const fs = require('node:fs');
const path = require('node:path');

const root = path.resolve(__dirname, '..');
const output = path.join(root, 'out', 'help-overlay-review');
fs.mkdirSync(output, { recursive: true });
app.setPath('userData', path.join(output, 'profile'));
app.disableHardwareAcceleration();
app.on('window-all-closed', () => {});

let server;
let win;
let code = 0;
const results = [];
const record = (area, check, pass, detail) => results.push({ area, check, pass, detail });

const evaluate = (expression) => win.webContents.executeJavaScript(expression, true);
const settle = () => evaluate('new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)))');
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const INSTRUMENT = String.raw`
window.__hx = (() => {
  const journal = [];
  document.addEventListener('focusin', (event) => {
    const el = event.target;
    journal.push((el && el.tagName ? el.tagName.toLowerCase() : '?')
      + (el && el.id ? '#' + el.id : '')
      + (el && typeof el.className === 'string' && el.className ? '.' + el.className.trim().split(/\s+/).join('.') : '')
      + (el === document.body ? ' (body)' : ''));
    if (journal.length > 60) journal.shift();
  }, true);
  document.addEventListener('focusout', () => {
    journal.push('focusout');
    if (journal.length > 60) journal.shift();
  }, true);
  const name = (el) => {
    if (!el) return 'null';
    if (el === document.body) return 'body';
    if (el === document.documentElement) return 'html';
    const label = el.getAttribute('aria-label') || el.getAttribute('title')
      || (el.textContent || '').trim().replace(/\s+/g, ' ').slice(0, 30) || '(无名)';
    const role = el.getAttribute('role');
    return (role ? role + ' ' : '') + el.tagName.toLowerCase() + ' "' + label + '"'
      + (el.id ? '#' + el.id : '');
  };
  const overlay = () => document.querySelector('.help-overlay');
  /* every ancestor property that creates a containing block for fixed
     descendants - the reason a position:fixed overlay can stop being
     viewport-anchored. */
  const CONTAINING = ['transform', 'filter', 'perspective', 'contain', 'containerType', 'willChange', 'backdropFilter'];
  return {
    name,
    journal: () => journal.slice(),
    clearJournal: () => { journal.length = 0; },
    active: () => name(document.activeElement),
    activeId: () => (document.activeElement && document.activeElement.id) || '',
    activeClass: () => (document.activeElement && typeof document.activeElement.className === 'string'
      ? document.activeElement.className : ''),
    activeIsBody: () => document.activeElement === document.body || document.activeElement === null,
    inside: () => {
      const el = overlay();
      return !!(el && document.activeElement && el.contains(document.activeElement));
    },
    overlayOpen: () => !!overlay(),
    aria: () => {
      const el = overlay();
      if (!el) return null;
      return {
        role: el.getAttribute('role'),
        modal: el.getAttribute('aria-modal'),
        labelledby: el.getAttribute('aria-labelledby'),
        label: el.getAttribute('aria-label'),
        tabIndex: el.tabIndex,
      };
    },
    /* containing-block chain between the overlay and <html> */
    containers: () => {
      const el = overlay();
      const hits = [];
      for (let node = el && el.parentElement, depth = 1; node && depth < 12; node = node.parentElement, depth += 1) {
        const cs = getComputedStyle(node);
        for (const property of CONTAINING) {
          const value = cs[property];
          if (value && value !== 'none' && value !== 'normal' && value !== 'auto') {
            hits.push(property + '=' + value + ' on ' + name(node));
          }
        }
      }
      return hits;
    },
    /* does the overlay actually occupy the viewport, and is the card the thing
       painted at the viewport centre? */
    coverage: () => {
      const el = overlay();
      if (!el) return null;
      const rect = el.getBoundingClientRect();
      const hit = document.elementFromPoint(Math.round(window.innerWidth / 2), Math.round(window.innerHeight / 2));
      const card = document.querySelector('.help-overlay-card');
      return {
        rect: { x: Math.round(rect.x), y: Math.round(rect.y), w: Math.round(rect.width), h: Math.round(rect.height) },
        viewport: { w: window.innerWidth, h: window.innerHeight },
        coversViewport: rect.x <= 0 && rect.y <= 0 && rect.width >= window.innerWidth && rect.height >= window.innerHeight,
        centreIsCard: !!(card && hit && card.contains(hit)),
        position: getComputedStyle(el).position,
        zIndex: getComputedStyle(el).zIndex,
      };
    },
    /* visible Tab stops inside the overlay, in the same order the hook sorts
       them (DOM order of the documented selector) */
    stops: () => {
      const el = overlay();
      if (!el) return [];
      return [...el.querySelectorAll('button, a[href], input, textarea, select, [tabindex]')]
        .filter((node) => node.tabIndex >= 0 && !node.matches(':disabled') && node.getClientRects().length > 0)
        .map((node) => name(node));
    },
    closerCount: () => (document.querySelectorAll('.help-overlay').length),
    /* a fixed element inside a transformed ancestor is no longer viewport-
       anchored; prove the instrument can see that, so a "no container" reading
       below is not just the instrument being blind. */
    selfTest() {
      const host = document.createElement('div');
      host.style.cssText = 'transform: translateZ(0); position: absolute; left: 0; top: 0; width: 10px; height: 10px;';
      const inner = document.createElement('div');
      inner.style.cssText = 'position: fixed; inset: 0;';
      host.appendChild(inner);
      document.body.appendChild(host);
      const captured = inner.getBoundingClientRect().width <= 10;
      host.remove();
      const free = document.createElement('div');
      free.style.cssText = 'position: fixed; inset: 0;';
      document.body.appendChild(free);
      const anchored = free.getBoundingClientRect().width >= window.innerWidth;
      free.remove();
      return { captured, anchored };
    },
  };
})();
true;
`;

async function key(keyName, virtualKey, modifiers = 0, text) {
  const params = {
    type: text ? 'keyDown' : 'rawKeyDown', key: keyName, code: keyName === ' ' ? 'Space' : keyName,
    windowsVirtualKeyCode: virtualKey, nativeVirtualKeyCode: virtualKey, modifiers,
  };
  if (text) params.text = text;
  await win.webContents.debugger.sendCommand('Input.dispatchKeyEvent', params);
  await win.webContents.debugger.sendCommand('Input.dispatchKeyEvent', {
    type: 'keyUp', key: keyName, code: keyName === ' ' ? 'Space' : keyName,
    windowsVirtualKeyCode: virtualKey, nativeVirtualKeyCode: virtualKey, modifiers,
  });
  await settle();
}
const pressTab = (shift = false) => key('Tab', 9, shift ? 8 : 0);
const pressEsc = () => key('Escape', 27);

async function reset() {
  await evaluate('window.helpPreview.closeHelp()');
  await evaluate('window.helpPreview.closeConfirm()');
  await settle();
  await sleep(60);
}

async function openAndMeasure(area, opener = 'opener') {
  const openedFocus = await evaluate(`(() => {
    const el = ${opener === 'opener'
      ? 'document.getElementById("help-opener")'
      : 'document.querySelector(".help-overlay .help-overlay-tabs button[aria-selected=\\"false\\"]")'};
    el.focus();
    el.click();
    return window.__hx.name(el);
  })()`);
  await settle();
  await sleep(60);
  const active = await evaluate('window.__hx.active()');
  const inside = await evaluate('window.__hx.inside()');
  record(area, '打开后焦点在浮层内', inside, `触发者 ${openedFocus} → activeElement ${active}`);
  return { openedFocus, active, inside };
}

app.whenReady().then(async () => {
  try {
    const { createServer } = require('vite');
    server = await createServer({
      root,
      cacheDir: path.join(output, 'vite'),
      plugins: [{
        name: 'help-overlay-review',
        configureServer(vite) {
          vite.middlewares.use('/__help', async (_request, response, next) => {
            try {
              response.setHeader('Content-Type', 'text/html; charset=utf-8');
              response.end(await vite.transformIndexHtml('/__help',
                '<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"></head>'
                + '<body><div id="root"></div><script type="module" src="/scripts/help-overlay-preview.tsx"></script></body></html>'));
            } catch (error) { next(error); }
          });
        },
      }],
      server: { host: '127.0.0.1', port: 0 },
      clearScreen: false,
    });
    await server.listen();

    win = new BrowserWindow({
      show: false, width: 1280, height: 900, webPreferences: {
        sandbox: true, contextIsolation: true, nodeIntegration: false,
        backgroundThrottling: false, offscreen: true, partition: 'help-overlay-review',
      },
    });
    const consoleErrors = [];
    win.webContents.on('console-message', (_event, level, message) => {
      if (level >= 3) consoleErrors.push(message);
    });

    await win.loadURL(`http://127.0.0.1:${server.httpServer.address().port}/__help`);
    await win.webContents.insertCSS('* { transition: none !important; animation: none !important; }');
    for (let attempt = 0; attempt < 200; attempt += 1) {
      if (await evaluate('document.documentElement.dataset.helpPreviewReady === "true"')) break;
      await sleep(50);
    }
    if (await evaluate('document.documentElement.dataset.helpPreviewReady') !== 'true') {
      throw new Error(`fixture never became ready${consoleErrors.length ? ': ' + consoleErrors.join(' | ') : ''}`);
    }

    win.webContents.debugger.attach('1.3');
    await win.webContents.debugger.sendCommand('Emulation.setFocusEmulationEnabled', { enabled: true });
    await evaluate(INSTRUMENT);

    /* ── 0. instrument self-test ─────────────────────────────────────────── */
    const selfTest = await evaluate('window.__hx.selfTest()');
    record('仪器', '能区分「fixed 被祖先捕获 / 仍锚定视口」', selfTest.captured === true && selfTest.anchored === true,
      `transform 容器内 width≤10=${selfTest.captured}，无容器铺满=${selfTest.anchored}`);
    record('仪器', '页面有焦点（键盘事件可落地）', await evaluate('document.hasFocus()'),
      String(await evaluate('document.hasFocus()')));

    /* ── 1. aria / structure inventory ───────────────────────────────────── */
    await reset();
    await evaluate('document.getElementById("help-opener").focus()');
    await evaluate('document.getElementById("help-opener").click()');
    await settle(); await sleep(60);

    const aria = await evaluate('window.__hx.aria()');
    record('aria', 'role="dialog"', aria && aria.role === 'dialog', `role=${aria && aria.role}`);
    record('aria', 'aria-modal="true"', aria && aria.modal === 'true', `aria-modal=${aria && aria.modal}`);
    record('aria', 'aria-labelledby 指向标题', !!(aria && aria.labelledby), `aria-labelledby=${aria && aria.labelledby}`);
    record('aria', '可访问名（有 aria-label 或 labelledby）', !!(aria && (aria.label || aria.labelledby)),
      `aria-label=${JSON.stringify(aria && aria.label)}，labelledby=${aria && aria.labelledby}`);

    /* Chromium's own AX tree: what a screen reader would be handed. */
    let axName = '(未取到)';
    try {
      const doc = await win.webContents.debugger.sendCommand('DOM.getDocument', { depth: 1 });
      const found = await win.webContents.debugger.sendCommand('DOM.querySelector', { nodeId: doc.root.nodeId, selector: '.help-overlay' });
      if (found.nodeId) {
        const tree = await win.webContents.debugger.sendCommand('Accessibility.getPartialAXTree', { nodeId: found.nodeId, fetchRelatives: false });
        const node = tree.nodes && tree.nodes[0];
        axName = node ? `${node.role && node.role.value} / name="${node.name && node.name.value}" / modal=${node.properties && node.properties.some((p) => p.name === 'modal' && p.value.value === true)}` : '(无节点)';
      }
    } catch (error) { axName = `(AX 查询失败: ${error.message})`; }
    record('aria', 'Chromium AX 树中的角色与名称', /dialog/.test(axName) && /name="[^"]+"/.test(axName), axName);

    const containers = await evaluate('window.__hx.containers()');
    record('定位', '无祖先创建 fixed 包含块（探针 fixture 内）', containers.length === 0,
      containers.length ? containers.join(' ; ') : '无（fixture 无 transform/filter/contain）');

    const coverage = await evaluate('window.__hx.coverage()');
    record('定位', '浮层铺满视口且中心命中卡片', !!(coverage && coverage.coversViewport && coverage.centreIsCard),
      `rect=${JSON.stringify(coverage && coverage.rect)} viewport=${JSON.stringify(coverage && coverage.viewport)} position=${coverage && coverage.position} z=${coverage && coverage.zIndex} centreIsCard=${coverage && coverage.centreIsCard}`);

    /* ── 2. initial focus ────────────────────────────────────────────────── */
    const initial = await evaluate('window.__hx.active()');
    record('初始焦点', '打开后焦点在浮层内', await evaluate('window.__hx.inside()'), `activeElement ${initial}`);
    record('初始焦点', '落点是关闭按钮（closeRef）', await evaluate('window.__hx.activeClass().includes("help-overlay-close")'), initial);
    const stops = await evaluate('window.__hx.stops()');
    record('初始焦点', '浮层内可见 Tab 停靠点', Array.isArray(stops) && stops.length > 0,
      `${stops.length} 个：${stops.map((s) => s.replace(/^button "/, '').replace(/"$/, '')).join(' / ')}`);

    /* ── 3. Tab / Shift+Tab containment ──────────────────────────────────── */
    const walk = async (shift, times) => {
      const seen = [];
      let escapedTo = null;
      for (let i = 0; i < times; i += 1) {
        await pressTab(shift);
        const inside = await evaluate('window.__hx.inside()');
        seen.push(await evaluate('window.__hx.active()'));
        if (!inside) { escapedTo = seen.at(-1); break; }
      }
      return { seen, escapedTo };
    };
    const forward = await walk(false, 6);
    record('Tab', 'Tab ×6 始终在浮层内', forward.escapedTo === null,
      forward.escapedTo ? `第 ${forward.seen.length} 次逃到 ${forward.escapedTo}` : forward.seen.join(' → '));
    const backward = await walk(true, 6);
    record('Tab', 'Shift+Tab ×6 始终在浮层内', backward.escapedTo === null,
      backward.escapedTo ? `第 ${backward.seen.length} 次逃到 ${backward.escapedTo}` : backward.seen.join(' → '));

    const cycleComplete = new Set([...forward.seen, ...backward.seen]);
    record('Tab', '循环覆盖全部停靠点', stops.every((stop) => cycleComplete.has(stop)),
      `走到的停靠点 ${cycleComplete.size}/${stops.length}`);

    /* ── 4. Escape + focus return ────────────────────────────────────────── */
    await reset();
    await openAndMeasure('Esc');
    await pressEsc();
    const closed = !(await evaluate('window.__hx.overlayOpen()'));
    record('Esc', 'Esc 关闭浮层', closed, closed ? '已关闭' : '仍开着');
    const returned = await evaluate('window.__hx.activeId()');
    record('Esc', '关闭后焦点回到触发按钮', returned === 'help-opener', `activeElement#${returned || '(无)'}`);

    /* Escape with focus parked on the overlay root itself (the trap can put
       focus there when no control matches). */
    await reset();
    await evaluate('document.getElementById("help-opener").focus()');
    await evaluate('document.getElementById("help-opener").click()');
    await settle();
    await evaluate('document.querySelector(".help-overlay").focus()');
    await pressEsc();
    record('Esc', '焦点在浮层根节点时 Esc 仍关闭', !(await evaluate('window.__hx.overlayOpen()')),
      (await evaluate('window.__hx.overlayOpen()')) ? '仍开着' : '已关闭');

    /* Backdrop click is the other documented close path. */
    await reset();
    await evaluate('document.getElementById("help-opener").focus()');
    await evaluate('document.getElementById("help-opener").click()');
    await settle();
    await evaluate(`(() => { const el = document.querySelector('.help-overlay'); el.dispatchEvent(new MouseEvent('click', { bubbles: true })); return true; })()`);
    await settle();
    record('遮罩', '点击遮罩关闭', !(await evaluate('window.__hx.overlayOpen()')), '');
    record('遮罩', '点击遮罩后焦点回到触发按钮', (await evaluate('window.__hx.activeId()')) === 'help-opener',
      `activeElement#${await evaluate('window.__hx.activeId()') || '(无)'}`);

    /* ── 5. repeat open→Esc ×3: is the landing spot stable? ──────────────── */
    const rounds = [];
    for (let round = 1; round <= 3; round += 1) {
      await reset();
      await evaluate('document.getElementById("help-opener").focus()');
      await evaluate('document.getElementById("help-opener").click()');
      await settle(); await sleep(60);
      const landed = await evaluate('window.__hx.active()');
      await pressEsc();
      const back = await evaluate('window.__hx.activeId()');
      rounds.push({ round, landed, back, closed: !(await evaluate('window.__hx.overlayOpen()')) });
    }
    record('重复', '3 轮打开落点一致', new Set(rounds.map((r) => r.landed)).size === 1,
      rounds.map((r) => `#${r.round} ${r.landed}`).join(' | '));
    record('重复', '3 轮关闭后都回到触发按钮', rounds.every((r) => r.back === 'help-opener'),
      rounds.map((r) => `#${r.round} #${r.back || '(无)'}`).join(' | '));
    record('重复', '3 轮都确实关闭', rounds.every((r) => r.closed), String(rounds.every((r) => r.closed)));

    /* ── 6. stacked confirmation: Esc must only close the top layer ──────── */
    await reset();
    await evaluate('document.getElementById("help-opener").focus()');
    await evaluate('document.getElementById("help-opener").click()');
    await settle(); await sleep(60);
    await evaluate('window.helpPreview.openConfirm()');
    await settle(); await sleep(80);
    const confirmOpen = await evaluate('!!document.querySelector(".confirm-dialog")');
    record('嵌套', '确认框叠在帮助之上打开', confirmOpen && await evaluate('window.__hx.overlayOpen()'),
      `confirm=${confirmOpen} help=${await evaluate('window.__hx.overlayOpen()')}`);
    record('嵌套', '确认框打开后焦点在确认框内', await evaluate('!!document.querySelector(".confirm-dialog") && document.querySelector(".confirm-dialog").contains(document.activeElement)'),
      await evaluate('window.__hx.active()'));
    await pressEsc();
    const helpStill = await evaluate('window.__hx.overlayOpen()');
    const confirmStill = await evaluate('!!document.querySelector(".confirm-dialog")');
    record('嵌套', 'Esc 只关最上层（确认框），帮助仍在', !confirmStill && helpStill,
      `confirm=${confirmStill} help=${helpStill}`);
    record('嵌套', '确认框关闭后焦点回到帮助内', await evaluate('window.__hx.inside()'), await evaluate('window.__hx.active()'));
    await pressEsc();
    record('嵌套', '再按 Esc 关闭帮助', !(await evaluate('window.__hx.overlayOpen()')), '');
    record('嵌套', '帮助关闭后焦点回到触发按钮', (await evaluate('window.__hx.activeId()')) === 'help-opener',
      `activeElement#${await evaluate('window.__hx.activeId()') || '(无)'}`);

    /* ── 7. "opened twice": a second open call while it is already open ──── */
    await reset();
    await evaluate('document.getElementById("help-opener").focus()');
    await evaluate('document.getElementById("help-opener").click()');
    await settle(); await sleep(60);
    const before = await evaluate('window.__hx.active()');
    await evaluate('document.getElementById("help-opener").click()');
    await settle(); await sleep(60);
    const after = await evaluate('window.__hx.active()');
    record('重复打开', '已打开时再次触发不重建、不丢焦点', before === after && (await evaluate('window.__hx.overlayOpen()')),
      `${before} → ${after}`);
    record('重复打开', '仍然只有一个浮层实例', (await evaluate('window.__hx.closerCount()')) === 1,
      `${await evaluate('window.__hx.closerCount()')} 个 .help-overlay`);

    /* ── 7b. the SHIPPING path: HelpMenu row → overlay, one React commit ───
       Rail keeps `helpOpen`, App keeps `helpOverlay`; picking "帮助" sets both
       in the same click, so HelpMenu unmounts and HelpOverlay mounts together.
       Whatever focus the overlay captures as its "restore target" is the
       menu row, which no longer exists once the overlay closes. */
    await reset();
    await evaluate('window.__hx.clearJournal()');
    await evaluate('window.helpPreview.closeMenu()');
    await evaluate('document.getElementById("rail-help").focus()');
    await evaluate('document.getElementById("rail-help").click()');
    await settle();
    const menuOpen = await evaluate('!!document.querySelector(".help-menu")');
    const menuFocus = await evaluate('window.__hx.active()');
    record('真实入口', '打开 Rail 帮助菜单，焦点移到第一项', menuOpen && /新功能/.test(menuFocus),
      `menu=${menuOpen} focus=${menuFocus}；focus 轨迹 ${(await evaluate('window.__hx.journal()')).join(' → ')}`);
    await evaluate('window.__hx.clearJournal()');

    await evaluate('window.helpPreview.pickMenuHelp()');
    await settle(); await sleep(80);
    const menuGone = !(await evaluate('!!document.querySelector(".help-menu")'));
    record('真实入口', '选「帮助」后菜单卸载、浮层打开', menuGone && (await evaluate('window.__hx.overlayOpen()')),
      `menu 仍在=${!menuGone} overlay=${await evaluate('window.__hx.overlayOpen()')}`);
    record('真实入口', '打开后焦点在浮层内', await evaluate('window.__hx.inside()'),
      `activeElement ${await evaluate('window.__hx.active()')}；focus 轨迹 ${(await evaluate('window.__hx.journal()')).join(' → ')}`);
    await evaluate('window.__hx.clearJournal()');

    await pressEsc();
    await sleep(300);
    record('真实入口', 'Esc 关闭浮层', !(await evaluate('window.__hx.overlayOpen()')),
      `focus 轨迹 ${(await evaluate('window.__hx.journal()')).join(' → ')}`);
    const afterMenuFocus = await evaluate('window.__hx.active()');
    const fellToBody = await evaluate('window.__hx.activeIsBody()');
    record('真实入口', '关闭后焦点没有落到 body', !fellToBody,
      `activeElement ${afterMenuFocus}；focus 轨迹 ${(await evaluate('window.__hx.journal()')).join(' → ')}`);
    record('真实入口', '关闭后焦点回到 Rail 帮助按钮', (await evaluate('window.__hx.activeId()')) === 'rail-help',
      `activeElement#${await evaluate('window.__hx.activeId()') || '(无)'}`);

    /* ── 8. behind-the-overlay elements cannot take focus by click ───────── */
    await reset();
    await evaluate('document.getElementById("help-opener").focus()');
    await evaluate('document.getElementById("help-opener").click()');
    await settle();
    await evaluate('document.getElementById("behind-1").focus()');
    await settle();
    record('焦点夺回', '脚本把焦点移到背后按钮后被抢回浮层', await evaluate('window.__hx.inside()'),
      await evaluate('window.__hx.active()'));

    win.webContents.debugger.detach();
  } catch (error) {
    console.error(error && error.stack ? error.stack : error);
    code = 1;
  } finally {
    const failures = results.filter((row) => !row.pass);
    const width = Math.max(...results.map((row) => row.area.length)) + 2;
    const lines = [`${'区域'.padEnd(width)}${'检查'.padEnd(38)}结果   细节`];
    for (const row of results) {
      lines.push(`${row.area.padEnd(width)}${row.check.padEnd(38)}${row.pass ? 'PASS' : 'FAIL'}   ${row.detail}`);
    }
    console.log(lines.join('\n'));
    console.log(`\nSUMMARY ${results.length - failures.length}/${results.length} PASS`);
    if (failures.length) console.log('FAILED:\n' + failures.map((f) => `  - ${f.area} · ${f.check} · ${f.detail}`).join('\n'));
    fs.writeFileSync(path.join(output, 'results.json'), JSON.stringify(results, null, 2));
    if (failures.length) code = 1;
    try { await server?.close(); } catch { /* already gone */ }
    app.exit(code);
  }
});

setTimeout(() => { console.error('probe timed out'); app.exit(1); }, 180000).unref();
