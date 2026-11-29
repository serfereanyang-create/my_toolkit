const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

module.exports = async ({ window, evaluate, settle, output }) => {
  window.setContentSize(1280, 860);
  await evaluate('document.documentElement.style.setProperty("--fs-base", "14px")');
  await settle();
  if (!window.webContents.debugger.isAttached()) window.webContents.debugger.attach('1.3');
  await window.webContents.debugger.sendCommand('Emulation.setFocusEmulationEnabled', { enabled: true });
  const key = async (keyCode) => {
    const key = keyCode === 'Return' ? 'Enter' : keyCode;
    const windowsVirtualKeyCode = key === 'Enter' ? 13 : 27;
    await window.webContents.debugger.sendCommand('Input.dispatchKeyEvent', { type: 'keyDown', key, code: key, windowsVirtualKeyCode, ...(key === 'Enter' ? { text: '\r' } : {}) });
    await window.webContents.debugger.sendCommand('Input.dispatchKeyEvent', { type: 'keyUp', key, code: key, windowsVirtualKeyCode });
    await settle();
  };
  const focusSelector = async (selector) => {
    const focused = await evaluate(`(() => { const element = document.querySelector(${JSON.stringify(selector)}); if (!element) return false; element.focus(); return true; })()`);
    assert.equal(focused, true, `focus target exists: ${selector}`);
  };
  const navigation = [];
  for (const [label, view] of [['新标签页', 'newtab'], ['对话', 'chat']]) {
    await evaluate('window.uiPreview.clear()');
    await focusSelector(`.rail-view[aria-label="${label}"]`);
    await key('Return');
    assert.equal(await evaluate(`window.uiPreview.events().some(event => event.type === 'view' && event.value === ${JSON.stringify(view)})`), true, `${label} activates by keyboard`);
    assert.equal(await evaluate(`document.querySelector(${JSON.stringify(`.rail-view[aria-label="${label}"]`)}).getAttribute('aria-pressed')`), 'true', `${label} exposes its selected state`);
    navigation.push({ label, view, passed: true });
  }
  assert.equal(await evaluate('document.querySelectorAll(\'.rail-view[aria-label="电脑操控"]\').length'), 0, 'computer-control workspace entry is hidden');
  for (const [selector, eventType, value] of [['.rail-primary-new', 'new-chat', undefined], ['.rail-primary-row:not(.rail-primary-new)', 'view', 'search'], ['.rail-workspace', 'workspace', undefined]]) {
    await evaluate('window.uiPreview.clear()');
    await focusSelector(selector);
    await key('Return');
    assert.equal(await evaluate(`window.uiPreview.events().some(event => event.type === ${JSON.stringify(eventType)}${value ? ` && event.value === ${JSON.stringify(value)}` : ''})`), true, `${selector} activates by keyboard`);
    navigation.push({ selector, eventType, passed: true });
  }
  window.setContentSize(1000, 560);
  await evaluate('document.documentElement.style.setProperty("--fs-base", "18px")');
  await settle();
  for (const selector of ['.rail-history #session-sidebar-history-list .rail-session:last-child .rail-convo']) {
    await focusSelector(selector);
    await settle();
    const geometry = await evaluate(`(() => {
      const box = document.querySelector(${JSON.stringify(selector)}).getBoundingClientRect();
      const scroll = document.querySelector('#session-sidebar-history-list').getBoundingClientRect();
      const foot = document.querySelector('.rail-foot').getBoundingClientRect();
      const primary = document.querySelector('.rail-primary').getBoundingClientRect();
      return { top: box.top, bottom: box.bottom, scrollTop: scroll.top, scrollBottom: scroll.bottom, footerTop: foot.top, footerBottom: foot.bottom, primaryBottom: primary.bottom, height: innerHeight };
    })()`);
    assert.ok(geometry.top >= geometry.scrollTop - 1 && geometry.bottom <= geometry.scrollBottom + 1, `${selector} scrolls into view: ${JSON.stringify(geometry)}`);
    assert.ok(geometry.scrollBottom <= geometry.footerTop + 1 && geometry.footerBottom <= geometry.height + 1, 'footer remains inside short window');
    assert.ok(geometry.primaryBottom <= geometry.scrollTop + 1, 'primary actions remain above scroll area');
    navigation.push({ selector, ...geometry, passed: true });
  }
  const navigationBounds = await evaluate(`(() => {
    const navigation = document.querySelector('.rail-navigation').getBoundingClientRect();
    const lastView = document.querySelector('.rail-navigation .rail-view:last-child').getBoundingClientRect();
    return { navigationTop: navigation.top, navigationBottom: navigation.bottom, viewTop: lastView.top, viewBottom: lastView.bottom };
  })()`);
  assert.ok(navigationBounds.viewTop >= navigationBounds.navigationTop - 1 && navigationBounds.viewBottom <= navigationBounds.navigationBottom + 1,
    `navigation stays fixed above the session scroller: ${JSON.stringify(navigationBounds)}`);
  fs.writeFileSync(path.join(output, 'navigation-short-keyboard.png'), (await window.webContents.capturePage()).toPNG());
  fs.writeFileSync(path.join(output, 'navigation.json'), JSON.stringify(navigation, null, 2));
  console.log(`PASS navigation: ${navigation.length} keyboard routes and short-window reachability checks`);
  window.setContentSize(1280, 860);
  await evaluate('document.documentElement.style.setProperty("--fs-base", "14px"); document.querySelector("#session-sidebar-history-list").scrollTop = 0');
  await settle();
  await evaluate('window.uiPreview.scenario("conversation"); window.uiPreview.clear();');
  await settle();
  assert.equal(await evaluate('document.querySelectorAll(".rail-primary-new").length'), 1, 'one new conversation action');
  await evaluate('document.querySelector("[data-session-id=other] .rail-convo").click()');
  await settle();
  assert.equal(await evaluate('document.querySelector("[data-session-id=other] .rail-convo").getAttribute("aria-current")'), 'page', 'session selection is exposed');
  await evaluate('document.querySelector("[data-session-id=current] .rail-convo-more").click()');
  await settle();
  const focus = () => evaluate('({tag: document.activeElement.tagName, className: document.activeElement.className, text: document.activeElement.textContent?.slice(0, 120)})');
  const initialFocus = await focus();
  assert.match(initialFocus.className, /ctx-row/, `menu receives focus: ${JSON.stringify(initialFocus)}`);
  await evaluate('(document.querySelector(".ctx-row") || document.body).dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true, cancelable: true }))');
  await settle();
  const focusAfterArrow = await focus();
  assert.match(focusAfterArrow.text, /重命名/, `arrow moves within menu: ${JSON.stringify(focusAfterArrow)}`);
  await evaluate('(document.querySelector(".ctx-row") || document.body).dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }))');
  await settle();
  assert.equal(await evaluate('!!document.querySelector(".ctx-menu")'), false, 'Escape closes session menu');
  assert.equal(await evaluate('document.activeElement.classList.contains("rail-convo-more")'), true, 'Escape returns focus to trigger');
  await evaluate('window.uiPreview.scenario("running")');
  await settle();
  assert.equal(await evaluate('document.querySelector("[data-session-id=current] .rail-session-status")?.textContent ?? null'), '运行中', 'running status is readable');
  await evaluate('document.querySelector("[data-session-id=current] .rail-convo-more").click()');
  await settle();
  const stopsBeforeEscape = await evaluate('window.uiPreview.events().filter(event => event.type === "stop").length');
  await key('Escape');
  assert.equal(await evaluate('!!document.querySelector(".ctx-menu")'), false, 'Escape closes session menu');
  assert.equal(await evaluate('document.activeElement.classList.contains("rail-convo-more")'), true, 'Escape returns focus to trigger');
  assert.equal(await evaluate('window.uiPreview.events().filter(event => event.type === "stop").length'), stopsBeforeEscape, 'closing a menu does not cancel running work');
  await evaluate('document.querySelector("[data-session-id=current] .rail-convo-more").click()');
  await settle();
  await evaluate('document.body.dispatchEvent(new MouseEvent("mousedown", { bubbles: true })); document.querySelector("textarea")?.focus();');
  await settle();
  assert.equal(await evaluate('document.activeElement.tagName'), 'TEXTAREA', 'outside click preserves newly focused control');
  await evaluate('window.uiPreview.scenario("changes")');
  await settle();
  await evaluate('document.querySelector(".turn-head").click()');
  await settle();
  assert.equal(await evaluate('document.querySelector(".turn-head").getAttribute("aria-expanded")'), 'false', 'step group collapses');
  await evaluate('document.querySelector(".turn-head").click();');
  await settle();
  await evaluate('document.querySelector(".step-row-head").click()');
  await settle();
  assert.equal(await evaluate('document.querySelector(".step-detail")?.textContent?.includes("Read 126 lines") ?? false'), true, 'step output remains available');
  await evaluate('document.querySelector(".step-row-head").click(); document.querySelector(".turn-changes-head").click();');
  await settle();
  await evaluate('document.querySelector(".turn-file-row")?.scrollIntoView({block: "nearest"});');
  await focusSelector('.turn-file-row');
  await settle();
  const fileBounds = await evaluate('(() => { const row = document.querySelector(".turn-file-row").getBoundingClientRect(); const stream = document.querySelector(".stream").getBoundingClientRect(); return { left: row.left, right: row.right, min: stream.left, max: stream.right }; })()');
  assert.ok(fileBounds.left >= fileBounds.min && fileBounds.right <= fileBounds.max, `long changed file stays in column: ${JSON.stringify(fileBounds)}`);
  await evaluate('document.querySelector(".turn-file-row").click()');
  await settle();
  assert.equal(await evaluate('window.uiPreview.events().some(event => event.type === "file" && event.value.endsWith("session-refresh.ts"))'), true, 'Enter opens changed file');
  await evaluate('document.querySelector(".turn-undo-btn").click()');
  await settle();
  assert.equal(await evaluate('window.uiPreview.events().some(event => event.type === "undo" && event.value === "tools")'), true, 'undo targets original turn');
  fs.writeFileSync(path.join(output, 'changed-files-keyboard.png'), (await window.webContents.capturePage()).toPNG());
  await evaluate('window.uiPreview.scenario("tool-failure")');
  await settle();
  assert.equal(await evaluate('document.querySelector(".turn-state-label")?.textContent ?? null'), '1 个步骤失败', 'failure is not presented as success');
  await evaluate('window.uiPreview.scenario("approval")');
  await settle();
  assert.equal(await evaluate('document.querySelector("[data-session-id=current] .rail-session-status")?.textContent ?? null'), '待审批 1', 'approval has readable session status');
};
