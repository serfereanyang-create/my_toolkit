// JavaScript (CommonJS), app-desktop-shell-checks.cjs, Electron reviewContext.
'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

// In app-smoke's reviewContext branch:
// const report = await require('./app-desktop-shell-checks.cjs')(reviewContext);
// assert.equal(report.ok, true, report.reportPath);
// Run through the existing harness: electron scripts/app-smoke.cjs --desktop-shell-only
module.exports = async function appDesktopShellChecks(context) {
  const { appWindow, evaluate, click, clickPoint, waitFor, capture, check,
    ownedDirectory, settle, reload, sendKey, insertText } = context;
  assert.ok(appWindow && !appWindow.isDestroyed(), 'reviewContext needs a live appWindow');
  for (const [name, fn] of Object.entries({ evaluate, click, clickPoint, waitFor, capture,
    check, ownedDirectory, settle, reload, sendKey, insertText })) {
    assert.equal(typeof fn, 'function', `reviewContext.${name} is required`);
  }

  const directoryName = `desktop-shell-${Date.now()}-${process.pid}`;
  const output = ownedDirectory(directoryName);
  const reportPath = path.join(output, 'results.json');
  const report = { ok: false, reportPath, checks: [], screenshots: [], viewportHistory: [], cleanupErrors: [],
    deviceScaleSwitch: process.argv.find(argument => argument.startsWith('--force-device-scale-factor=')) || null };
  const save = () => fs.writeFileSync(reportPath, JSON.stringify(report, null, 2));
  const toggle = '.main-topbar button[aria-label="打开侧栏"]';
  const samples = {};
  let original;
  let changedPreferences = false;
  let locatorId = 0;

  // This function runs in the renderer and reads the real layout, without
  // injecting CSS, faking responsive attributes, or changing application state.
  function rendererSnapshot() {
    const root = document.documentElement;
    const shell = document.querySelector('.chat-shell');
    const visible = node => {
      if (!node || !node.getClientRects().length) return false;
      const style = getComputedStyle(node);
      const rect = node.getBoundingClientRect();
      return style.display !== 'none' && style.visibility !== 'hidden'
        && Number(style.opacity) !== 0 && rect.width > 0 && rect.height > 0
        && rect.right > 0 && rect.left < innerWidth && rect.bottom > 0 && rect.top < innerHeight;
    };
    const measure = node => {
      if (!node) return null;
      const rect = node.getBoundingClientRect();
      return { left: rect.left, right: rect.right, width: rect.width,
        clientWidth: node.clientWidth, scrollWidth: node.scrollWidth };
    };
    const button = document.querySelector('.main-topbar button[aria-label="打开侧栏"]');
    return {
      url: location.href, width: innerWidth, height: innerHeight,
      layoutWidth: root.getBoundingClientRect().width, dpr: devicePixelRatio,
      narrowMedia: matchMedia('(max-width: 700px)').matches,
      theme: root.dataset.theme, density: root.dataset.density,
      rootFont: getComputedStyle(root).fontSize,
      baseFont: getComputedStyle(root).getPropertyValue('--fs-base').trim(),
      page: getComputedStyle(root).getPropertyValue('--bg-app-solid').trim(),
      colorScheme: getComputedStyle(root).colorScheme,
      narrow: shell?.getAttribute('data-narrow'),
      railRole: document.querySelector('.rail')?.getAttribute('role'),
      railDisplay: document.querySelector('.rail') ? getComputedStyle(document.querySelector('.rail')).display : null,
      railVisible: visible(document.querySelector('.rail')),
      toggleVisible: visible(button), focusedToggle: !!button && document.activeElement === button,
      scrimVisible: visible(document.querySelector('.rail-drawer-scrim')),
      toastLayers: document.querySelectorAll('.toast-layer').length,
      areas: Object.fromEntries(['html', 'body', '.chat-shell', '.main', '.main-topbar', '.composer']
        .map(selector => [selector, measure(document.querySelector(selector))])),
    };
  }
  const snapshot = () => evaluate(`(${rendererSnapshot.toString()})()`);
  const nativeSnapshot = () => ({ size: appWindow.getSize(), contentSize: appWindow.getContentSize(),
    minimumSize: appWindow.getMinimumSize(), zoom: appWindow.webContents.getZoomFactor(),
    background: appWindow.getBackgroundColor() });
  const screenshot = async name => {
    await capture(`${directoryName}/${name}`);
    report.screenshots.push(path.join(output, `${name}.png`));
  };

  async function saveFailure(item) {
    const evidence = { ...item };
    try { evidence.native = nativeSnapshot(); } catch (error) { evidence.nativeError = String(error); }
    try {
      evidence.renderer = await snapshot();
      fs.writeFileSync(path.join(output, `${item.id}-failure.html`),
        await evaluate('document.documentElement.outerHTML'));
      // Dark-mode checks use computed values; normal screenshots stay light.
      if (evidence.renderer.theme === 'light') await screenshot(`${item.id}-failure`);
    } catch (error) { evidence.captureError = error.stack || String(error); }
    item.failurePath = path.join(output, `${item.id}-failure.json`);
    fs.writeFileSync(item.failurePath, JSON.stringify(evidence, null, 2));
  }

  async function record(id, name, action) {
    const item = { id, name, ok: false };
    report.checks.push(item);
    save();
    try {
      const passed = await check(`DESKTOP SHELL ${name}`, async () => {
        try { item.observed = await action(); }
        catch (error) {
          item.error = error.stack || String(error);
          await saveFailure(item);
          throw error;
        }
      });
      item.ok = passed !== false && !item.error;
      if (!item.ok && !item.error) item.error = 'reviewContext.check returned false';
    } catch (error) { item.error = item.error || error.stack || String(error); }
    if (!item.ok && !item.failurePath) await saveFailure(item);
    save();
    return item.ok;
  }

  const press = async (key, code, windowsVirtualKeyCode, modifiers = 0) => {
    await sendKey({ type: 'keyDown', key, code, windowsVirtualKeyCode, modifiers });
    await sendKey({ type: 'keyUp', key, code, windowsVirtualKeyCode, modifiers });
    await settle();
  };

  async function resizeNative(width, expectedNarrow, height = 760) {
    appWindow.setSize(width, height);
    await settle();
    const readViewport = () => evaluate(`({ width: innerWidth, height: innerHeight, dpr: devicePixelRatio,
      layoutWidth: document.documentElement.getBoundingClientRect().width,
      narrowMedia: matchMedia('(max-width: 700px)').matches })`);
    const before = await readViewport();
    const observed = { requested: { width, height }, expectedNarrow, before,
      native: nativeSnapshot(), contentSizeAdjusted: false };
    report.viewportHistory.push(observed);
    // Preserve the actual DPR and native input coordinates. Native frames can
    // put the client viewport on the other side of the breakpoint; in that
    // case adjust content size once. Float layout width, not rounded innerWidth,
    // determines whether the fixture is safely away from the 700px boundary.
    const safe = viewport => Number.isFinite(viewport.layoutWidth)
      && (expectedNarrow ? viewport.layoutWidth <= 698 : viewport.layoutWidth >= 702);
    if (!safe(before)) {
      appWindow.setContentSize(width, height);
      observed.contentSizeAdjusted = true;
      await settle();
    }
    const actual = await readViewport();
    observed.after = actual;
    observed.nativeAfter = nativeSnapshot();
    save();
    assert.ok(safe(actual), `native viewport must be <=698 or >=702: ${JSON.stringify(observed)}`);
    assert.equal(actual.narrowMedia, expectedNarrow, `native media-query fixture: ${JSON.stringify(observed)}`);
    return actual;
  }

  async function clickText(scope, selector, label) {
    const marker = `${directoryName}-${++locatorId}`;
    const found = await evaluate(`(() => {
      const scope = document.querySelector(${JSON.stringify(scope)});
      const node = [...(scope?.querySelectorAll(${JSON.stringify(selector)}) || [])]
        .find(node => node.textContent.trim() === ${JSON.stringify(label)});
      if (!node) return false;
      node.setAttribute('data-desktop-shell-check', ${JSON.stringify(marker)});
      return true;
    })()`);
    assert.equal(found, true, `missing real UI control: ${label}`);
    await click(`[data-desktop-shell-check=${JSON.stringify(marker)}]`);
  }

  async function openAppearance() {
    if (!await evaluate('Boolean(document.querySelector(".settings-view"))')) {
      assert.equal((await snapshot()).railVisible, true, 'open settings from the visible wide Rail');
      await click('.rail-item.rail-settings');
      await waitFor('Boolean(document.querySelector(".settings-view"))', 'mounted settings shell');
    }
    await clickText('.settings-view', '.settings-nav-item', '外观');
    await waitFor('document.querySelector(".settings-page-title")?.textContent.trim() === "外观"', 'appearance page');
  }

  async function openChat() {
    if (await evaluate('Boolean(document.querySelector(".settings-view"))')) {
      await click('.settings-view .back-button');
      await waitFor('Boolean(document.querySelector(".chat-shell"))', 'return to App shell');
    }
    if ((await snapshot()).railVisible) await click('.rail button[aria-label="对话"]');
    assert.equal(await evaluate('Boolean(document.querySelector(".main-topbar"))'), true, 'real App topbar exists');
  }

  async function savedPreference(key, value) {
    await waitFor(`(async () => (await window.zcodeDesktop.settings.get()).preferences?.[${JSON.stringify(key)}] === ${JSON.stringify(value)})()`, `persisted ${key}=${value}`);
  }

  async function chooseTheme(mode) {
    await openAppearance();
    changedPreferences = true;
    await click(`.theme-tile:has(.theme-preview-${mode})`);
    await savedPreference('theme', mode);
    await waitFor(`document.documentElement.dataset.theme === ${JSON.stringify(mode)}`, `${mode} CSS theme`);
    await settle();
  }

  function assertNativeColor(state) {
    const normalize = color => {
      const value = String(color).trim().toLowerCase();
      return /^#ff[\da-f]{6}$/.test(value) ? '#' + value.slice(3) : value;
    };
    assert.match(state.page, /^#[\da-f]{6}$/i, 'root --bg-app-solid resolves to a real hex color');
    assert.equal(normalize(appWindow.getBackgroundColor()), normalize(state.page), 'native background equals the actual root palette');
  }

  async function closedNarrow() {
    await resizeNative(640, true);
    await openChat();
    let state = await snapshot();
    if (state.scrimVisible) {
      await press('Escape', 'Escape', 27);
      state = await snapshot();
    }
    assert.equal(state.narrowMedia, true, JSON.stringify(state));
    assert.equal(state.narrow, String(state.narrowMedia), JSON.stringify(state));
    assert.equal(state.railVisible, false, 'closed narrow Rail must not occupy the page');
    assert.equal(state.railDisplay, 'none');
    assert.equal(state.toggleVisible, true, 'topbar exposes the sidebar toggle');
  }

  async function openDrawer() {
    await closedNarrow();
    await click(toggle);
    await waitFor(`(() => { const rail = document.querySelector('.rail'); return !!rail && rail.getBoundingClientRect().width > 0 && !!document.querySelector('.rail-drawer-scrim'); })()`, 'opened real Rail drawer');
    const state = await snapshot();
    assert.equal(state.railVisible, true, 'opening the toggle reveals the real Rail');
    assert.equal(state.railRole, 'dialog');
    assert.equal(await evaluate('Boolean(document.querySelector(\'.rail button[aria-label="关闭侧栏"]\'))'), true);
    assert.equal(state.scrimVisible, true, 'opened drawer exposes its scrim');
    return state;
  }

  async function densitySample() {
    return evaluate(`(() => {
      const row = [...document.querySelectorAll('.setting-row')]
        .find(row => row.querySelector('.setting-row-title')?.textContent.trim() === '界面密度');
      const control = row?.querySelector('.segmented-item[aria-selected="true"]');
      if (!control) throw new Error('missing selected density control in real appearance UI');
      const style = getComputedStyle(control);
      return { density: document.documentElement.dataset.density,
        controlHeight: getComputedStyle(document.documentElement).getPropertyValue('--control-height').trim(),
        minHeight: parseFloat(style.minHeight), height: control.getBoundingClientRect().height,
        controlFont: style.fontSize, rootFont: getComputedStyle(document.documentElement).fontSize,
        baseFont: getComputedStyle(document.documentElement).getPropertyValue('--fs-base').trim(),
        selected: control.textContent.trim() };
    })()`);
  }

  async function railDensitySample() {
    await openChat();
    return evaluate(`(() => {
      const row = document.querySelector('.rail-primary-row');
      if (!row) throw new Error('missing real Rail density consumer');
      const style = getComputedStyle(row);
      return { railMinHeight: parseFloat(style.minHeight), railHeight: row.getBoundingClientRect().height,
        railFont: style.fontSize };
    })()`);
  }

  save();
  try {
    original = { bounds: appWindow.getBounds(),
      preferences: (await evaluate('window.zcodeDesktop.settings.get()')).preferences || {},
      rootFont: await evaluate('document.documentElement.style.fontSize') };

    await record('native-startup', 'native startup is 1200x800 with a 600x400 minimum', async () => {
      const actual = nativeSnapshot();
      assert.ok(Math.abs(actual.size[0] - 1200) <= 1 && Math.abs(actual.size[1] - 800) <= 1,
        `1200x800 native bounds allow one DIP rounding pixel: ${JSON.stringify(actual)}`);
      assert.deepEqual(actual.minimumSize, [600, 400]);
      return actual;
    });

    await record('window-close-keeps-runtime', 'title-bar close hides the window without destroying the Agent runtime', async () => {
      assert.equal(appWindow.isDestroyed(), false, 'main BrowserWindow is alive before close');
      assert.equal(appWindow.webContents.isDestroyed(), false, 'main renderer is alive before close');
      appWindow.close();
      await settle();
      const observed = {
        windowDestroyed: appWindow.isDestroyed(),
        rendererDestroyed: appWindow.webContents.isDestroyed(),
        visible: appWindow.isVisible(),
      };
      assert.equal(observed.windowDestroyed, false, JSON.stringify(observed));
      assert.equal(observed.rendererDestroyed, false, JSON.stringify(observed));
      assert.equal(observed.visible, false, JSON.stringify(observed));
      return observed;
    });

    const fixtureReady = await record('viewport-fixture', 'native wide/narrow viewports stay safely away from the fractional DPI boundary', async () => {
      await resizeNative(1200, false);
      await resizeNative(640, true);
      await resizeNative(1200, false);
      await openChat();
      return report.viewportHistory.slice();
    });
    if (!fixtureReady) {
      report.setupFailed = true;
      return report;
    }

    await record('light-palette', 'light native background matches CSS and toast layer is absent', async () => {
      await chooseTheme('light');
      await openChat();
      const state = await snapshot();
      assertNativeColor(state);
      assert.equal(state.toastLayers, 0, 'remove .toast-layer, including empty or hidden mounts');
      return { native: nativeSnapshot(), renderer: state };
    });

    await record('ctrl-b-sidebar', 'Ctrl+B toggles the real wide sidebar twice', async () => {
      await resizeNative(1200, false);
      await openChat();
      const before = await snapshot();
      assert.equal(before.narrow, 'false');
      assert.equal(before.railVisible, true);

      await press('b', 'KeyB', 66, 2);
      const hidden = await snapshot();
      assert.equal(hidden.narrow, 'false');
      assert.equal(hidden.railVisible, false, JSON.stringify(hidden));
      assert.equal(await evaluate('document.querySelector(".chat-shell")?.dataset.sidebarHidden'), 'true');

      await press('b', 'KeyB', 66, 2);
      const restored = await snapshot();
      assert.equal(restored.railVisible, true, JSON.stringify(restored));
      assert.equal(await evaluate('document.querySelector(".chat-shell")?.dataset.sidebarHidden'), 'false');
      return { before, hidden, restored };
    });

    await record('wide-resize', 'wide Rail stays visible and real dragging changes its grid track', async () => {
      await resizeNative(1200, false);
      await openChat();
      const state = await snapshot();
      assert.notEqual(state.narrow, 'true');
      assert.equal(state.railVisible, true);
      assert.equal(state.scrimVisible, false);
      const before = await evaluate(`(() => {
        const node = document.querySelector('.rail-resize-handle');
        if (!node) throw new Error('missing wide Rail resize handle');
        const rect = node.getBoundingClientRect();
        return { x: rect.left + rect.width / 2, y: rect.top + Math.min(120, rect.height / 2),
          width: Number(node.getAttribute('aria-valuenow')), min: Number(node.getAttribute('aria-valuemin')),
          max: Number(node.getAttribute('aria-valuemax')), role: node.getAttribute('role') };
      })()`);
      assert.equal(before.role, 'separator');
      const delta = before.width + 48 <= before.max ? 48 : -48;
      assert.ok(before.width + delta >= before.min);
      changedPreferences = true;
      const debug = appWindow.webContents.debugger;
      await debug.sendCommand('Input.dispatchMouseEvent', { type: 'mousePressed', button: 'left', buttons: 1, clickCount: 1, x: before.x, y: before.y });
      try {
        await debug.sendCommand('Input.dispatchMouseEvent', { type: 'mouseMoved', button: 'left', buttons: 1, x: before.x + delta, y: before.y });
      } finally {
        await debug.sendCommand('Input.dispatchMouseEvent', { type: 'mouseReleased', button: 'left', buttons: 0, clickCount: 1, x: before.x + delta, y: before.y });
      }
      await settle();
      const after = await evaluate(`(() => ({
        width: Number(document.querySelector('.rail-resize-handle')?.getAttribute('aria-valuenow')),
        track: parseFloat(getComputedStyle(document.querySelector('.chat-shell')).gridTemplateColumns),
        rail: document.querySelector('.rail').getBoundingClientRect().width,
      }))()`);
      assert.ok(Math.abs(after.width - before.width - delta) <= 1, JSON.stringify({ before, after }));
      assert.ok(Math.abs(after.track - after.width) <= 1, JSON.stringify(after));
      assert.ok(Math.abs(after.rail - after.width) <= 1, JSON.stringify(after));
      await savedPreference('sidebarWidth', after.width);
      await screenshot('light-wide');
      return { before, after };
    });

    await record('breakpoint', 'native layouts around the conversation-width budget agree with App state', async () => {
      // The shell does not use the 700px CSS media query as its navigation
      // breakpoint. It keeps the conversation readable: the persisted rail
      // width may be larger after the resize check above, so keep this fixture
      // safely above the current rail plus the 560px conversation budget.
      await resizeNative(960, false);
      await openChat();
      const wide = await snapshot();
      assert.ok(wide.layoutWidth >= 952, JSON.stringify(wide));
      assert.equal(wide.narrowMedia, false);
      assert.equal(wide.narrow, String(wide.narrowMedia));
      assert.equal(wide.railVisible, true);
      await resizeNative(690, true);
      const narrow = await snapshot();
      assert.ok(narrow.layoutWidth <= 698, JSON.stringify(narrow));
      assert.equal(narrow.narrowMedia, true);
      assert.equal(narrow.narrow, String(narrow.narrowMedia));
      assert.equal(narrow.railDisplay, 'none');
      assert.equal(narrow.railVisible, false);
      assert.equal(narrow.toggleVisible, true);
      await screenshot('light-narrow-closed');
      return { wide, narrow };
    });

    await record('drawer-scrim', 'topbar opens the Rail and the real scrim closes it', async () => {
      await openDrawer();
      await screenshot('light-narrow-open');
      const point = await evaluate(`(() => {
        const scrim = document.querySelector('.rail-drawer-scrim');
        const rect = scrim.getBoundingClientRect();
        const x = Math.min(innerWidth - 8, rect.right - 8);
        const y = Math.max(8, rect.top + rect.height / 2);
        const target = document.elementFromPoint(x, y);
        if (target !== scrim && !scrim.contains(target)) throw new Error('scrim is not hit-testable outside the Rail');
        return { x, y };
      })()`);
      await clickPoint(point);
      const closed = await snapshot();
      assert.equal(closed.railVisible, false);
      assert.equal(closed.scrimVisible, false);
      return { point, closed };
    });

    await record('drawer-escape', 'Escape closes the drawer and restores focus to its toggle', async () => {
      await openDrawer();
      assert.equal(await evaluate(`(() => {
        const rail = document.querySelector('.rail');
        const button = rail.querySelector('button:not(:disabled)');
        if (!button) return false;
        button.focus();
        return rail.contains(document.activeElement);
      })()`), true, 'move focus inside the drawer before testing restoration');
      await press('Escape', 'Escape', 27);
      await waitFor(`document.activeElement === document.querySelector(${JSON.stringify(toggle)})`, 'Escape restores toggle focus');
      const state = await snapshot();
      assert.equal(state.railVisible, false);
      assert.equal(state.scrimVisible, false);
      assert.equal(state.focusedToggle, true);
      return state;
    });

    for (const [mode, label, minHeight] of [['compact', '紧凑', 24], ['comfortable', '舒适', 32]]) {
      await record(`density-${mode}`, `${mode} saves through appearance UI, drives ${minHeight}px controls, and survives reload`, async () => {
        await resizeNative(1200, false);
        await openAppearance();
        const rowSelector = await evaluate(`(() => {
          const row = [...document.querySelectorAll('.setting-row')]
            .find(row => row.querySelector('.setting-row-title')?.textContent.trim() === '界面密度');
          if (!row) return null;
          row.setAttribute('data-desktop-shell-check-row', 'density');
          return '[data-desktop-shell-check-row="density"]';
        })()`);
        assert.ok(rowSelector, 'appearance must expose the uiDensity setting');
        changedPreferences = true;
        await clickText(rowSelector, '.segmented-item', label);
        await savedPreference('uiDensity', mode);
        await waitFor(`document.documentElement.dataset.density === ${JSON.stringify(mode)}`, `${mode} html data-density`);
        samples[mode] = await densitySample();
        Object.assign(samples[mode], await railDensitySample());
        assert.equal(samples[mode].controlHeight, `${minHeight}px`);
        assert.equal(samples[mode].minHeight, minHeight, 'density has a computed CSS consumer');
        assert.equal(samples[mode].railMinHeight, minHeight, 'the real Rail consumes --control-height');
        assert.ok(samples[mode].height >= minHeight - 1);
        assert.ok(samples[mode].railHeight >= minHeight - 1);
        await reload();
        await waitFor(`!!document.querySelector('.chat-shell') && document.documentElement.dataset.density === ${JSON.stringify(mode)}`, 'saved density after real renderer reload');
        await savedPreference('uiDensity', mode);
        await openAppearance();
        const afterReload = await densitySample();
        Object.assign(afterReload, await railDensitySample());
        assert.deepEqual(afterReload, samples[mode], 'saved UI and real control metrics survive reload');
        return { beforeReload: samples[mode], afterReload };
      });
    }

    await record('density-fonts', 'density changes control geometry while preserving font sizes', async () => {
      assert.ok(samples.compact && samples.comfortable, 'both real density samples are required');
      for (const key of ['controlFont', 'rootFont', 'baseFont', 'railFont']) {
        assert.equal(samples.compact[key], samples.comfortable[key], `density must preserve ${key}`);
      }
      assert.ok(samples.comfortable.height > samples.compact.height, 'CSS must visibly change control geometry');
      return samples;
    });

    await record('large-font-narrow', 'a native 600-DIP window and 20px root/font preference have no horizontal overflow', async () => {
      await resizeNative(1200, false);
      await openAppearance();
      const selector = 'input[aria-label="UI 字号"]';
      assert.equal(await evaluate(`Boolean(document.querySelector(${JSON.stringify(selector)}))`), true);
      changedPreferences = true;
      await click(selector);
      await press('A', 'KeyA', 65, process.platform === 'darwin' ? 4 : 2);
      await insertText('20');
      await press('Enter', 'Enter', 13);
      await savedPreference('uiFontSize', 20);
      await waitFor('parseFloat(getComputedStyle(document.documentElement).getPropertyValue("--fs-base")) >= 20', '20px UI font consumer');
      await openChat();
      await evaluate('document.documentElement.style.fontSize = "20px"');
      await resizeNative(600, true);
      const state = await snapshot();
      assert.ok(parseFloat(state.rootFont) >= 20);
      assert.ok(parseFloat(state.baseFont) >= 20);
      assert.equal(state.narrowMedia, true);
      assert.equal(state.narrow, String(state.narrowMedia));
      assert.equal(state.railVisible, false);
      for (const [selector, area] of Object.entries(state.areas)) {
        assert.ok(area, `${selector} must exist in the real chat layout`);
        assert.ok(area.scrollWidth <= area.clientWidth + 1, `${selector} overflows: ${JSON.stringify(area)}`);
        assert.ok(area.left >= -1 && area.right <= state.layoutWidth + 1, `${selector} leaves the viewport: ${JSON.stringify(area)}`);
      }
      await screenshot('light-600-root20');
      return state;
    });

    await record('dark-palette', 'dark preference survives reload and native/CSS backgrounds match', async () => {
      await resizeNative(1200, false);
      await chooseTheme('dark');
      assertNativeColor(await snapshot());
      await reload();
      await waitFor('!!document.querySelector(".chat-shell") && document.documentElement.dataset.theme === "dark"', 'persisted dark startup');
      const state = await snapshot();
      assertNativeColor(state);
      assert.match(state.colorScheme, /dark/);
      assert.equal(state.toastLayers, 0);
      return { native: nativeSnapshot(), renderer: state };
    });
  } catch (error) {
    report.error = error.stack || String(error);
  } finally {
    if (original) {
      try {
        if (changedPreferences) {
          const prefs = original.preferences;
          await evaluate(`window.zcodeDesktop.settings.set(${JSON.stringify({ preferences: {
            theme: prefs.theme ?? 'dark', uiDensity: prefs.uiDensity ?? 'comfortable',
            uiFontSize: prefs.uiFontSize ?? 14, sidebarWidth: prefs.sidebarWidth ?? 232,
          } })})`);
          await reload();
          await waitFor('Boolean(document.querySelector(".chat-shell"))', 'restored App preferences');
        }
        await evaluate(`(() => {
          const root = document.documentElement;
          if (${JSON.stringify(original.rootFont)}) root.style.fontSize = ${JSON.stringify(original.rootFont)};
          else root.style.removeProperty('font-size');
          document.querySelectorAll('[data-desktop-shell-check], [data-desktop-shell-check-row]').forEach(node => {
            node.removeAttribute('data-desktop-shell-check'); node.removeAttribute('data-desktop-shell-check-row');
          });
        })()`);
      } catch (error) { report.cleanupErrors.push(error.stack || String(error)); }
      try { appWindow.setBounds(original.bounds); }
      catch (error) { report.cleanupErrors.push(error.stack || String(error)); }
    }
    report.ok = report.checks.length === 14 && report.checks.every(item => item.ok)
      && !report.error && report.cleanupErrors.length === 0;
    save();
  }
  assert.equal(report.ok, true, `Desktop shell checks failed; see ${reportPath}`);
  return report;
};
