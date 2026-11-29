'use strict';

/* Injected into the browser WebContentsView. It never receives caller text;
 * every string below is static UI copy, while page values are written through
 * textContent so a hostile page cannot turn an annotation into markup. */

const START = `(() => {
  const KEY = '__yoycodeAnnotation';
  const ROOT_ID = '__yoycode_annotation_root__';
  const old = window[KEY];
  if (old && typeof old.stop === 'function') old.stop();

  const root = document.createElement('div');
  root.id = ROOT_ID;
  root.style.cssText = 'position:fixed;inset:0;z-index:2147483647;pointer-events:none;font-family:system-ui,-apple-system,"Segoe UI",sans-serif;';
  const style = document.createElement('style');
  style.textContent = [
    '#__yoycode_annotation_root__ *{box-sizing:border-box}',
    '.__yoy_anno_prompt{position:fixed;top:18px;left:50%;transform:translateX(-50%);width:min(460px,calc(100vw - 32px));padding:14px 42px 14px 18px;border-radius:18px;background:#1683ff;color:#fff;box-shadow:0 10px 32px rgba(0,0,0,.24);font-weight:650;line-height:1.45;pointer-events:auto}',
    '.__yoy_anno_prompt strong{display:block;font-size:16px;margin-bottom:3px}',
    '.__yoy_anno_prompt span{display:block;font-size:14px;font-weight:500}',
    '.__yoy_anno_close{position:absolute;right:10px;top:9px;width:28px;height:28px;border:0;border-radius:50%;background:transparent;color:#fff;font-size:24px;line-height:24px;cursor:pointer}',
    '.__yoy_anno_close:hover{background:rgba(255,255,255,.18)}',
    '.__yoy_anno_box{position:fixed;border:2px solid #1683ff;background:rgba(22,131,255,.10);pointer-events:none}',
    '.__yoy_anno_drag{position:fixed;border:2px dashed #1683ff;background:rgba(22,131,255,.12);pointer-events:none}',
    '.__yoy_anno_tip{position:fixed;min-width:210px;max-width:320px;padding:9px 12px;border-radius:13px;background:#fff;color:#20242b;box-shadow:0 8px 24px rgba(0,0,0,.20);font-size:12px;line-height:1.45;pointer-events:none}',
    '.__yoy_anno_tip b{display:inline-block;min-width:58px;color:#818894;font-weight:600}',
    '.__yoy_anno_tip code{font-family:ui-monospace,SFMono-Regular,Consolas,monospace;color:#252b35}',
    '.__yoy_anno_selected{position:fixed;border:3px solid #1683ff;background:rgba(22,131,255,.16);pointer-events:none}',
  ].join('');
  root.appendChild(style);

  const prompt = document.createElement('div');
  prompt.className = '__yoy_anno_prompt';
  const title = document.createElement('strong');
  title.textContent = '试用注释模式';
  const hint = document.createElement('span');
  hint.textContent = '单击或拖选区域，即可为 Agent 添加可视化注释';
  const close = document.createElement('button');
  close.className = '__yoy_anno_close';
  close.type = 'button';
  close.setAttribute('aria-label', '关闭注释模式');
  close.textContent = '×';
  prompt.append(title, hint, close);
  root.appendChild(prompt);

  const box = document.createElement('div');
  box.className = '__yoy_anno_box';
  box.hidden = true;
  root.appendChild(box);
  const selectedBox = document.createElement('div');
  selectedBox.className = '__yoy_anno_selected';
  selectedBox.hidden = true;
  root.appendChild(selectedBox);
  const dragBox = document.createElement('div');
  dragBox.className = '__yoy_anno_drag';
  dragBox.hidden = true;
  root.appendChild(dragBox);
  const tip = document.createElement('div');
  tip.className = '__yoy_anno_tip';
  tip.hidden = true;
  root.appendChild(tip);

  const state = { active: true, latest: null, updatedAt: Date.now() };
  const listeners = [];
  let drag = null;

  const listen = (target, event, handler, capture = true) => {
    target.addEventListener(event, handler, capture);
    listeners.push(() => target.removeEventListener(event, handler, capture));
  };
  const visibleElement = (element) => element && element.nodeType === 1 && element !== root && !root.contains(element);
  const pointElement = (x, y) => {
    const target = document.elementFromPoint(x, y);
    if (!visibleElement(target)) return null;
    return target.closest?.('button,a,input,textarea,select,[role],img,video,canvas,section,article,main,header,footer,div') || target;
  };
  const clamp = (value, min, max) => Math.max(min, Math.min(max, value));
  const selectorFor = (element) => {
    const parts = [];
    let current = element;
    for (let i = 0; current && current !== document.body && i < 5; i += 1) {
      let part = current.tagName.toLowerCase();
      if (current.id) part += '#' + current.id.replace(/[^a-zA-Z0-9_-]/g, '_');
      else if (current.classList?.length) part += '.' + Array.from(current.classList).slice(0, 2).map((item) => item.replace(/[^a-zA-Z0-9_-]/g, '_')).join('.');
      parts.unshift(part);
      current = current.parentElement;
    }
    return parts.join(' > ');
  };
  const describe = (element, kind = 'element', extra = {}) => {
    const rect = element?.getBoundingClientRect?.() || { x: 0, y: 0, width: 0, height: 0 };
    const computed = element ? getComputedStyle(element) : null;
    const text = (element?.innerText || element?.getAttribute?.('aria-label') || element?.getAttribute?.('alt') || '').replace(/\\s+/g, ' ').trim().slice(0, 240);
    return {
      kind,
      url: location.href,
      title: document.title,
      tag: element?.tagName?.toLowerCase() || 'region',
      selector: element ? selectorFor(element) : undefined,
      text,
      rect: { x: Math.round(rect.x), y: Math.round(rect.y), width: Math.round(rect.width), height: Math.round(rect.height) },
      color: computed?.color || undefined,
      font: computed ? (computed.fontSize + ' ' + computed.fontFamily).slice(0, 180) : undefined,
      ...extra,
    };
  };
  const place = (element, target) => {
    if (!element || !target) return;
    element.style.left = Math.round(target.left) + 'px';
    element.style.top = Math.round(target.top) + 'px';
    element.style.width = Math.max(1, Math.round(target.width)) + 'px';
    element.style.height = Math.max(1, Math.round(target.height)) + 'px';
  };
  const showTip = (annotation, x, y) => {
    tip.replaceChildren();
    const rows = [
      ['元素', annotation.tag],
      ['尺寸', annotation.rect.width + '×' + annotation.rect.height],
      ['颜色', annotation.color || '—'],
      ['字体', annotation.font || '—'],
    ];
    for (const [label, value] of rows) {
      const row = document.createElement('div');
      const b = document.createElement('b'); b.textContent = label;
      const code = document.createElement('code'); code.textContent = value;
      row.append(b, code); tip.appendChild(row);
    }
    tip.style.left = clamp(Math.round(x + 12), 8, Math.max(8, innerWidth - 330)) + 'px';
    tip.style.top = clamp(Math.round(y + 12), 8, Math.max(8, innerHeight - 150)) + 'px';
    tip.hidden = false;
  };
  const updateLatest = (annotation) => {
    state.latest = annotation;
    state.updatedAt = Date.now();
    selectedBox.hidden = false;
    place(selectedBox, { left: annotation.rect.x, top: annotation.rect.y, width: annotation.rect.width, height: annotation.rect.height });
    hint.textContent = '已选择，可继续点击其他区域或关闭注释模式';
  };
  const hover = (event) => {
    if (drag || !state.active) return;
    const element = pointElement(event.clientX, event.clientY);
    if (!element) { box.hidden = true; tip.hidden = true; return; }
    const rect = element.getBoundingClientRect();
    box.hidden = false;
    place(box, rect);
    showTip(describe(element), event.clientX, event.clientY);
  };
  const startDrag = (event) => {
    if (event.button !== 0 || !state.active || root.contains(event.target)) return;
    drag = { x: event.clientX, y: event.clientY };
    dragBox.hidden = false;
    tip.hidden = true;
    event.preventDefault();
    event.stopPropagation();
  };
  const moveDrag = (event) => {
    if (!drag) return;
    const left = Math.min(drag.x, event.clientX), top = Math.min(drag.y, event.clientY);
    const width = Math.abs(event.clientX - drag.x), height = Math.abs(event.clientY - drag.y);
    place(dragBox, { left, top, width, height });
    event.preventDefault();
    event.stopPropagation();
  };
  const finishDrag = (event) => {
    if (!drag) return;
    const start = drag;
    drag = null;
    dragBox.hidden = true;
    const left = Math.min(start.x, event.clientX), top = Math.min(start.y, event.clientY);
    const width = Math.abs(event.clientX - start.x), height = Math.abs(event.clientY - start.y);
    const center = pointElement(left + width / 2, top + height / 2);
    const annotation = center && width < 8 && height < 8
      ? describe(center, 'element')
      : describe(center, 'region', { rect: { x: Math.round(left), y: Math.round(top), width: Math.round(width), height: Math.round(height) } });
    updateLatest(annotation);
    event.preventDefault();
    event.stopPropagation();
  };
  const click = (event) => {
    if (!state.active || root.contains(event.target) || drag) return;
    const element = pointElement(event.clientX, event.clientY);
    if (!element) return;
    updateLatest(describe(element, 'element'));
    event.preventDefault();
    event.stopPropagation();
  };
  const keydown = (event) => { if (event.key === 'Escape') stop(); };
  const stop = () => {
    if (!state.active) return;
    state.active = false;
    for (const dispose of listeners.splice(0)) dispose();
    root.remove();
    window[KEY] = { ...state, stop: undefined };
  };
  close.addEventListener('click', stop);
  listen(document, 'mousemove', hover, true);
  listen(document, 'mousedown', startDrag, true);
  listen(document, 'mousemove', moveDrag, true);
  listen(document, 'mouseup', finishDrag, true);
  listen(document, 'click', click, true);
  listen(document, 'keydown', keydown, true);
  document.documentElement.appendChild(root);
  window[KEY] = { ...state, stop };
  return { ok: true, active: true };
})()`;

const STOP = `(() => { const state = window.__yoycodeAnnotation; if (state && typeof state.stop === 'function') state.stop(); return { ok: true, active: false }; })()`;
const STATE = `(() => { const state = window.__yoycodeAnnotation; if (!state) return { ok: true, active: false, latest: null }; return { ok: true, active: Boolean(state.active), latest: state.latest || null, updatedAt: state.updatedAt || 0 }; })()`;

function scriptFor(action) {
  if (action === 'start') return START;
  if (action === 'stop') return STOP;
  if (action === 'state') return STATE;
  throw new Error('Unknown annotation action');
}

module.exports = { scriptFor };
