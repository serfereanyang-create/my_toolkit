/*
 * task-font-probe — 任务板阶段标题（.task-board-stage-head > small）字号实测。
 *
 * 为什么不用 npm run a11y 的输出：a11y 的 font-size 规则只报"计算值 < 10px"，
 * 不说明这个值是怎么来的。9.17px 并不是 styles.css 里写死的数字 —— 父级
 * `.task-board-stage-head` 是 11px（--fs-2 = max(10px, 14px - 3px)），而 UA 样式表
 * 对 <small> 默认 `font-size: smaller`，Chromium 在 11px 上按 5/6 得到 9.1667px。
 * 所以本探针同时记录：计算值、父级计算值、CDP 匹配到的样式来源、行高与盒子尺寸，
 * 并在改动前后各截一张该行区域的图做视觉对照。
 *
 * 用法：
 *   electron scripts/task-font-probe.cjs --label=before
 *   electron scripts/task-font-probe.cjs --label=after
 * 输出：out/task-font-probe/<label>.json 与每阶段一张 png。窗口不显示。
 */
require('./lib/probe-guard.cjs');

const { app, BrowserWindow } = require('electron');
const fs = require('node:fs');
const path = require('node:path');

const root = path.resolve(__dirname, '..');
const argv = process.argv.slice(2);
const option = (name, fallback) => {
  const hit = argv.find((argument) => argument.startsWith(`--${name}=`));
  return hit ? hit.slice(name.length + 3) : fallback;
};
const label = option('label', 'run');
const outDir = path.join(root, 'out', 'task-font-probe');
fs.mkdirSync(outDir, { recursive: true });

const VIEWPORT = { width: 1440, height: 960 };
const STAGES = ['active', 'detail', 'waiting'];
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

app.disableHardwareAcceleration();
app.on('window-all-closed', () => {});

let window;
const evaluate = (expression) => window.webContents.executeJavaScript(expression, true);
const settle = () => evaluate('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))');

/* 在渲染进程里跑：对每个 .task-board-stage-head 取自己、<small>、同行的 <span>
 * 的排版数据，外加盒模型。返回纯 JSON。 */
const MEASURE = String.raw`(() => {
  const round = (n) => Math.round(n * 1000) / 1000;
  const read = (el) => {
    if (!el) return null;
    const style = getComputedStyle(el);
    const box = el.getBoundingClientRect();
    return {
      text: (el.textContent || '').trim(),
      fontSize: style.fontSize,
      fontFamily: style.fontFamily.split(',')[0].trim(),
      fontWeight: style.fontWeight,
      lineHeight: style.lineHeight,
      letterSpacing: style.letterSpacing,
      textTransform: style.textTransform,
      width: round(box.width),
      height: round(box.height),
      top: round(box.top),
      bottom: round(box.bottom),
    };
  };
  const heads = [...document.querySelectorAll('.task-board-stage-head')];
  return heads.map((head, index) => {
    const small = head.querySelector('small');
    const span = head.querySelector('span');
    const headBox = head.getBoundingClientRect();
    const smallBox = small ? small.getBoundingClientRect() : null;
    return {
      index,
      text: (head.textContent || '').trim(),
      head: read(head),
      span: read(span),
      small: read(small),
      // 计数块相对标题行：是否溢出、是否撑高
      smallInsideHead: smallBox ? smallBox.bottom <= headBox.bottom + 0.5 && smallBox.top >= headBox.top - 0.5 : null,
      headPaddingBox: headBox.height,
      smallContentBox: smallBox ? { width: round(smallBox.width), height: round(smallBox.height) } : null,
    };
  });
})()`;

/* CDP：把 <small> 上生效的样式来源打出来。UA 规则会以 origin "user-agent"
 * 出现，作者规则是 "regular" —— 这是"9.17px 来自哪儿"的直接证据。 */
async function matchedStyles() {
  const debuggerApi = window.webContents.debugger;
  const report = { available: false, matched: null, error: null };
  try {
    debuggerApi.attach('1.3');
    report.available = true;
    await debuggerApi.sendCommand('DOM.enable');
    await debuggerApi.sendCommand('CSS.enable');
    const doc = await debuggerApi.sendCommand('DOM.getDocument', { depth: -1 });
    const found = await debuggerApi.sendCommand('DOM.querySelector', { nodeId: doc.root.nodeId, selector: '.task-board-stage-head small' });
    if (!found.nodeId) throw new Error('no .task-board-stage-head small in DOM');
    const styles = await debuggerApi.sendCommand('CSS.getMatchedStylesForNode', { nodeId: found.nodeId });
    const write = (rule) => rule ? {
      origin: rule.origin,
      selector: (rule.selectorList?.text || '').trim(),
      properties: (rule.style?.cssProperties || [])
        .filter((property) => /^font-size$/.test(property.name))
        .map((property) => `${property.name}: ${property.value}${property.disabled ? ' (!)' : ''}`),
      styleSheetId: rule.styleSheetId,
    } : null;
    report.matched = {
      inline: write(styles.inlineStyle),
      attributes: (styles.attributesStyle ? [write(styles.attributesStyle)].filter(Boolean) : []),
      inherited: (styles.inherited || []).map((entry) => ({ nodeId: entry.nodeId, inline: write(entry.inlineStyle), matched: (entry.matchedCSSRules || []).map((item) => write(item.rule)).filter(Boolean) })).filter((entry) => entry.matched.length || entry.inline),
      matched: (styles.matchedCSSRules || []).map((item) => write(item.rule)).filter(Boolean),
    };
  } catch (error) {
    report.error = error && error.message ? error.message : String(error);
  } finally {
    try { debuggerApi.detach(); } catch { /* not attached */ }
  }
  return report;
}

app.whenReady().then(async () => {
  const { createServer } = require('vite');
  const previewPlugin = {
    name: 'task-font-probe',
    configureServer(vite) {
      vite.middlewares.use('/__a11y-audit/tasks', async (request, response, next) => {
        try {
          const html = await vite.transformIndexHtml('/__a11y-audit/tasks', '<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"></head><body><div id="root"></div><script type="module" src="/scripts/task-board-preview.tsx"></script></body></html>');
          response.setHeader('Content-Type', 'text/html; charset=utf-8');
          response.end(html);
        } catch (error) { next(error); }
      });
    },
  };
  const server = await createServer({ root, plugins: [previewPlugin], server: { host: '127.0.0.1', port: 0, strictPort: false }, clearScreen: false });
  await server.listen();
  const port = server.httpServer.address().port;

  window = new BrowserWindow({
    show: false,
    width: VIEWPORT.width,
    height: VIEWPORT.height,
    webPreferences: { contextIsolation: true, nodeIntegration: false, sandbox: true, backgroundThrottling: false, partition: 'task-font-probe' },
  });

  await window.loadURL(`http://127.0.0.1:${port}/__a11y-audit/tasks`);
  for (let attempt = 0; attempt < 300; attempt += 1) {
    if (await evaluate('document.documentElement.dataset.previewReady === "true"')) break;
    await sleep(100);
  }

  const result = { label, viewport: VIEWPORT, stages: {}, matchedStyles: null };
  for (const stage of STAGES) {
    await evaluate(`window.taskBoardPreview.stage(${JSON.stringify(stage)})`);
    await settle();
    await sleep(150);
    result.stages[stage] = await evaluate(MEASURE);

    // 截图：第一行阶段标题的区域，前后对比行高有没有变。
    const box = await evaluate(`(() => {
      const head = document.querySelector('.task-board-stage-head');
      if (!head) return null;
      const rect = head.getBoundingClientRect();
      const stageEl = head.closest('.task-board-stage');
      const stageRect = stageEl ? stageEl.getBoundingClientRect() : rect;
      return { x: Math.max(0, Math.floor(stageRect.left) - 6), y: Math.max(0, Math.floor(rect.top) - 6), width: Math.ceil(stageRect.width) + 12, height: Math.ceil(rect.height) + 12 };
    })()`);
    if (box) {
      const image = await window.webContents.capturePage(box);
      fs.writeFileSync(path.join(outDir, `${label}-${stage}.png`), image.toPNG());
    }
  }

  // 匹配样式放在 active 态（首个 stage head 存在）之后取。
  result.matchedStyles = await matchedStyles();

  const jsonPath = path.join(outDir, `${label}.json`);
  fs.writeFileSync(jsonPath, `${JSON.stringify(result, null, 2)}\n`);
  console.log(JSON.stringify({
    label,
    json: jsonPath,
    summary: result.stages.active.map((row) => ({ text: row.text, head: row.head.fontSize, small: row.small && row.small.fontSize, smallHeight: row.small && row.small.height, headHeight: row.head.height })),
    matched: result.matchedStyles,
  }, null, 2));
  await server.close();
  window.destroy();
  app.quit();
});
