'use strict';

function escapeHtml(value) {
  return String(value ?? '').replace(/[&<>"']/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char]);
}

function previewPage(kind, { url = '', detail = '', delay = 0, attempt = 0 } = {}) {
  let host = '';
  try { const parsed = new URL(url); host = parsed.protocol === 'yoycode-preview:' ? decodeURIComponent(parsed.pathname.split('/').at(-1)) : parsed.host; } catch {}
  const title = kind === 'waiting' ? '正在准备预览' : kind === 'retry' ? '正在恢复连接' : kind === 'crashed' ? '页面意外停止' : kind === 'stopped' ? '已停止加载' : '暂时无法打开页面';
  const hint = kind === 'retry' ? `${Math.ceil(delay / 1000)} 秒后重试 · 第 ${attempt} 次` : kind === 'error' || kind === 'crashed' ? '可点击上方刷新按钮重试，或输入其他网址。' : kind === 'waiting' ? '页面准备好后会自动显示' : '可点击上方刷新按钮继续。';
  return 'data:text/html;charset=utf-8,' + encodeURIComponent(`<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="color-scheme" content="light dark"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; img-src data:; base-uri 'none'; form-action 'none'"><title>${escapeHtml(title)}</title><style>
  :root{color-scheme:light dark;--bg:#f7f7f6;--fg:#333;--muted:#777;--dot:#ddd;--tile:#fff;--line:#e2e2df}@media(prefers-color-scheme:dark){:root{--bg:#191919;--fg:#ddd;--muted:#92928e;--dot:#30302e;--tile:#242423;--line:#363634}}
  *{box-sizing:border-box}body{margin:0;min-height:100vh;display:grid;place-items:center;background:radial-gradient(var(--dot) .7px,transparent .8px) 0 0/16px 16px,var(--bg);color:var(--fg);font:14px/1.6 system-ui,sans-serif;-webkit-app-region:no-drag}.card{max-width:min(440px,85vw);padding:24px;text-align:center}.icon{display:grid;place-items:center;width:48px;height:48px;margin:0 auto 18px;border:1px solid var(--line);border-radius:12px;background:var(--tile)}svg{width:24px;height:24px}h1{margin:0 0 6px;font-size:14px;font-weight:500}p{margin:4px 0;color:var(--muted);font-size:12px;overflow-wrap:anywhere}.host{margin-top:14px}.detail{max-height:6em;overflow:auto;font-family:ui-monospace,monospace}</style></head><body data-preview-page="${kind}"><main class="card"><div class="icon"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" aria-hidden="true"><rect x="3" y="4" width="18" height="13" rx="2"/><path d="M8 21h8M12 17v4"/></svg></div><h1>${escapeHtml(title)}</h1><p>${escapeHtml(hint)}</p><p class="host">${escapeHtml(host)}</p><p class="detail">${escapeHtml(detail).slice(0, 2048)}</p></main></body></html>`);
}

function retryDecision(code, count, held, starting) {
  if (code === -102 && starting && held < 12) return { retry: true, held: true, delay: Math.min(1000 * 2 ** held, 5000) };
  if (starting && code === -102 && held >= 12) return { retry: false };
  return [-7, -21, -100, -101, -102, -118].includes(code) && count < 5
    ? { retry: true, held: false, delay: 1000 * 2 ** count } : { retry: false };
}

const SAMPLE_PAGE_COLORS = `(() => {
  const opaque = el => { if (!el) return ''; const c = getComputedStyle(el).backgroundColor; return /^rgb\\(\\s*\\d+\\s*,\\s*\\d+\\s*,\\s*\\d+\\s*\\)$/.test(c) || /^rgba\\([^)]*,\\s*1\\s*\\)$/.test(c) ? c : ''; };
  const base = opaque(document.body) || opaque(document.documentElement);
  const at = y => { let el = document.elementFromPoint(Math.floor(innerWidth / 2), y); while(el) { if (/^(CANVAS|VIDEO|IMG|IFRAME|SVG|EMBED|OBJECT)$/.test(el.tagName) || getComputedStyle(el).backgroundImage !== 'none') return ''; const c = opaque(el); if(c) return c; el = el.parentElement; } return base; };
  return JSON.stringify({top:at(1),bottom:at(Math.max(0,innerHeight-2)),body:base,w:innerWidth,h:innerHeight});
})()`;

function parsePageColors(raw) {
  if (typeof raw !== 'string' || raw.length > 512) return null;
  let value;
  try { value = JSON.parse(raw); } catch { return null; }
  if (!value || !Number.isInteger(value.w) || !Number.isInteger(value.h) || value.w < 1 || value.h < 1) return null;
  const valid = color => {
    if (typeof color !== 'string') return false;
    const m = /^rgba?\(\s*(\d{1,3})\s*,\s*(\d{1,3})\s*,\s*(\d{1,3})\s*(?:,\s*(1|0?\.\d+)\s*)?\)$/.exec(color);
    return !!m && m.slice(1, 4).every(c => +c <= 255) && (m[4] === undefined || +m[4] >= .99);
  };
  const top = valid(value.top) ? value.top : valid(value.body) ? value.body : null;
  const bottom = valid(value.bottom) ? value.bottom : valid(value.body) ? value.body : null;
  if (!top && !bottom) return null;
  return { top: top || bottom, bottom: bottom || top };
}

module.exports = { previewPage, retryDecision, SAMPLE_PAGE_COLORS, parsePageColors };
