/**
 * preview-service.cjs
 * Manages an Electron WebContentsView that shows web pages and PDFs in the
 * right-side preview pane. The view has no preload, sandbox: true, and an
 * ephemeral session — it cannot access window.zcodeDesktop.
 */
'use strict';
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { WebContentsView, session, shell } = require('electron');
const { handlePreviewProtocol } = require('./preview-protocol.cjs');
const { scriptFor: annotationScriptFor } = require('./preview-annotation.cjs');
const { previewPage, retryDecision, SAMPLE_PAGE_COLORS, parsePageColors } = require('./preview-pages.cjs');
const { loadPreviewFavicon } = require('./preview-favicon.cjs');
const configuredSessions = new WeakSet();
const sessionOwners = new WeakMap();

function validatePaneId(id) {
  if (typeof id !== 'string' || !id.trim() || id.length > 256 || /[\u0000-\u001f\u007f]/.test(id)) {
    throw new TypeError('Invalid preview pane id: expected 1 to 256 printable characters');
  }
}

function validateBounds(rect) {
  if (!rect || typeof rect !== 'object' || Array.isArray(rect)) throw new TypeError('Invalid preview bounds');
  const bounds = {};
  for (const key of ['x', 'y', 'width', 'height']) {
    const value = rect[key];
    if (!Number.isInteger(value) || value < 0 || value > 2147483647) {
      throw new TypeError(`Invalid preview bounds: ${key} must be a non-negative 32-bit integer`);
    }
    bounds[key] = value;
  }
  return bounds;
}

function sameBounds(left, right) {
  return !!left && !!right && ['x', 'y', 'width', 'height'].every(key => left[key] === right[key]);
}

function validatePort(port) {
  if (port !== null && port !== 'browser' && (!Number.isInteger(port) || port < 1 || port > 65535)) {
    throw new TypeError('Invalid preview allowedPort: expected a port, null, or browser');
  }
}

function allowsUrl(url, allowedPort) {
  if (typeof url !== 'string' || !url || url.length > 32768 || /[\u0000-\u0020\u007f]/.test(url)) return false;
  try {
    const parsed = new URL(url);
    if (parsed.username || parsed.password) return false;
    if (allowedPort === 'browser') return parsed.protocol === 'http:' || parsed.protocol === 'https:';
    if (parsed.protocol === 'yoycode-preview:') return !!parsed.hostname && parsed.pathname.length > 1;
    return (parsed.protocol === 'http:' || parsed.protocol === 'https:') && parsed.hostname === '127.0.0.1' &&
      (allowedPort === null || Number(parsed.port || (parsed.protocol === 'https:' ? 443 : 80)) === allowedPort);
  } catch { return false; }
}

function isAborted(error) {
  return error?.code === 'ERR_ABORTED' || error?.errno === -3;
}

class PreviewService {
  constructor(mainWindow, capabilities = null, options = {}) {
    this._win     = mainWindow;
    this._view    = null;
    this._partition = null;
    this._tokenRegistry = capabilities?.tokenRegistry ?? new Map();
    // Static preview servers require a per-server capability header. Keep the
    // mapping in the isolated preview session rather than putting tokens in
    // URLs, where they could leak through history or referrers.
    this._runtimeTokens = capabilities?.runtimeTokens ?? new Map(); // loopback port → token
    this._bounds  = { x: 0, y: 0, width: 0, height: 0 };
    this._appliedBounds = null;
    this._visible = false;
    this._stateListeners = [];
    this._mode = 'preview'; // 'preview' | 'browser'
    this._allowedPort = null;
    this._panes = new Map();
    this._ownsCapabilities = !capabilities;
    this._disposed = false;
    this._navigationVersion = 0;
    this._requestedUrl = null;
    this._activeUrl = null;
    this._loadPromise = null;
    this._loadFailed = false;
    this._mutedBeforeHide = null;
    this._serverStatusForUrl = options.serverStatusForUrl ?? capabilities?.serverStatusForUrl ?? (() => null);
    this._internalUrls = new Set();
    this._internalPage = null;
    this._documentEpoch = 0;
    this._sampleTimers = new Set();
    this._metadataAbort = null;
    this._faviconCandidates = [];
    this._retryTimer = null;
    this._retryResolve = null;
    this._retryCount = 0;
    this._heldRetries = 0;
    this._failureRecovery = null;
    this._loadTimer = null;
    this._lastState = {};
    this._stopped = false;
    this._rendererSession = this._ownsCapabilities ? mainWindow.webContents?.session : null;
    if (this._rendererSession) handlePreviewProtocol(this._rendererSession, this._tokenRegistry);
    this._windowClosed = () => this.dispose();
    if (this._ownsCapabilities) this._win.once?.('closed', this._windowClosed);
  }

  /** Register a file token so the custom protocol can validate requests. */
  registerToken(token, entry) { this._tokenRegistry.set(token, entry); }
  revokeToken(token) {
    this._tokenRegistry.delete(token);
    for (const [port, serverToken] of this._runtimeTokens) {
      if (serverToken === token) this._runtimeTokens.delete(port);
    }
  }
  /** Drop every registered capability; used when the workspace changes. */
  revokeAllTokens() {
    const failures = [];
    for (const id of [...this._panes.keys()]) {
      try { this.closePane(id); } catch (error) { failures.push(error); }
    }
    this._tokenRegistry.clear();
    this._runtimeTokens.clear();
    if (failures.length) throw new AggregateError(failures, 'Failed to close preview panes during workspace revocation');
  }

  /**
   * Inject the capability header only for requests to the currently displayed
   * local preview server. Electron's webRequest API runs in the isolated
   * session, so renderer pages cannot forge or observe this header.
   */
  registerRuntimeToken(port, token) {
    if (!Number.isInteger(port) || port < 1 || port > 65535 || typeof token !== 'string' || !token) {
      throw new Error('Invalid preview runtime capability');
    }
    this._runtimeTokens.set(port, token);
  }

  revokeRuntimeToken(token) {
    for (const [port, serverToken] of this._runtimeTokens) {
      if (serverToken === token) this._runtimeTokens.delete(port);
    }
  }

  validateToken(token, expected = {}) {
    if (typeof token !== 'string' || !token) return false;
    const entry = this._tokenRegistry.get(token);
    if (!entry || typeof entry !== 'object') return false;
    const samePath = (left, right) => {
      if (typeof left !== 'string' || typeof right !== 'string') return false;
      const a = path.resolve(left);
      const b = path.resolve(right);
      return process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b;
    };
    if (expected.workspaceRoot !== undefined && !samePath(entry.workspaceRoot, expected.workspaceRoot)) return false;
    if (expected.kind !== undefined && entry.kind !== expected.kind) return false;
    if (expected.absolutePath !== undefined && !samePath(entry.absolutePath, expected.absolutePath)) return false;
    return true;
  }

  getTokenEntry(token) { return this._tokenRegistry.get(token) || null; }

  _onState(state) {
    if (!state.paneId) this._lastState = { ...this._lastState, ...state };
    if (!this._disposed) for (const fn of this._stateListeners) fn(state);
  }

  _assertActive() {
    if (this._disposed || this._win.isDestroyed?.()) throw new Error('Preview service is disposed or its window is closed');
  }

  _pane(id, create = false) {
    validatePaneId(id);
    this._assertActive();
    let pane = this._panes.get(id);
    if (!pane && create) {
      pane = new PreviewService(this._win, { tokenRegistry: this._tokenRegistry, runtimeTokens: this._runtimeTokens, serverStatusForUrl: this._serverStatusForUrl });
      pane.onState((state) => {
        if (this._panes.get(id) === pane) this._onState({ paneId: id, ...state });
      });
      this._panes.set(id, pane);
    }
    return pane;
  }

  setPaneBounds(id, rect) {
    const bounds = validateBounds(rect);
    this._pane(id, true).setBounds(bounds);
    return { ok: true };
  }

  async showPane(id, url, allowedPort = null) {
    validatePaneId(id);
    this._assertActive();
    validatePort(allowedPort);
    if (!allowsUrl(url, allowedPort)) throw new Error('URL is not allowed in this preview pane');
    const pane = this._pane(id, true);
    if (pane._requestedUrl === url && pane._allowedPort === allowedPort && pane._view) {
      pane.show();
      if (pane._loadPromise) await pane._loadPromise;
    } else {
      await pane._loadUrl(url, allowedPort);
    }
    return { ok: true };
  }

  hidePane(id) {
    this._pane(id)?.hide();
    return { ok: true };
  }

  closePane(id) {
    const pane = this._pane(id);
    if (pane) {
      this._panes.delete(id);
      pane.dispose();
    }
    return { ok: true };
  }

  _navigatePane(id, action) {
    const pane = this._pane(id);
    if (!pane?._view || pane._view.webContents.isDestroyed()) throw new Error(`Preview pane is not open: ${id}`);
    const result = pane[action]();
    if (result && typeof result.then === 'function') return result.then(() => ({ ok: true }));
    return { ok: true };
  }

  backPane(id) { return this._navigatePane(id, 'back'); }
  forwardPane(id) { return this._navigatePane(id, 'forward'); }
  reloadPane(id) { return this._navigatePane(id, '_reload'); }
  stopPane(id) { return this._navigatePane(id, 'stop'); }

  async annotationPane(id, action) {
    const pane = this._pane(id);
    if (!pane) throw new Error(`Preview pane is not open: ${id}`);
    return pane.annotation(action);
  }

  async annotationStatePane(id) {
    const pane = this._pane(id);
    if (!pane) return { ok: true, active: false, latest: null, updatedAt: 0 };
    return pane.annotation('state');
  }

  _navigationState() {
    const history = this._view?.webContents.navigationHistory;
    return {
      canGoBack: !!history && this._historyTarget(-1) !== null,
      canGoForward: !!history && this._historyTarget(1) !== null,
    };
  }

  _historyTarget(direction) {
    const history = this._view?.webContents.navigationHistory;
    if (!history) return null;
    for (let i = history.getActiveIndex() + direction, scanned = 0; i >= 0 && scanned < 1000; i += direction, scanned++) {
      const entry = history.getEntryAtIndex(i);
      if (!entry || typeof entry.url !== 'string') return null;
      if (this._isAllowedUrl(entry.url)) return i;
      if (!this._internalUrls.has(entry.url) && entry.url !== 'about:blank') return null;
    }
    return null;
  }

  _clearDocumentWork() {
    this._documentEpoch += 1;
    for (const timer of this._sampleTimers) clearTimeout(timer);
    this._sampleTimers.clear();
    this._metadataAbort?.abort();
    this._metadataAbort = null;
    clearTimeout(this._loadTimer);
    this._loadTimer = null;
  }

  _cancelRetry(reset = true) {
    clearTimeout(this._retryTimer);
    this._retryTimer = null;
    this._retryResolve?.(false);
    this._retryResolve = null;
    this._failureRecovery = null;
    if (reset) { this._retryCount = 0; this._heldRetries = 0; }
  }

  async _showInternal(kind, options = {}) {
    if (!this._view || this._view.webContents.isDestroyed()) return;
    const url = previewPage(kind, { url: this._activeUrl, ...options });
    this._internalUrls.add(url);
    if (this._internalUrls.size > 64) this._internalUrls.delete(this._internalUrls.values().next().value);
    this._internalPage = kind;
    try { await this._view.webContents.loadURL(url); } catch { /* A newer navigation may cancel an internal page. */ }
  }

  _sampleColors() {
    const wc = this._view?.webContents;
    if (!wc || wc.isDestroyed() || this._internalPage || this._loadFailed || !wc.executeJavaScript) return;
    const epoch = this._documentEpoch;
    Promise.resolve(wc.executeJavaScript(SAMPLE_PAGE_COLORS)).then(raw => {
      if (this._disposed || this._view?.webContents !== wc || wc.isDestroyed() || epoch !== this._documentEpoch) return;
      const colors = parsePageColors(raw);
      if (colors) this._onState({ pageColors: colors });
    }).catch(() => {});
  }

  _loadFavicon(candidates) {
    const wc = this._view?.webContents;
    if (!wc || wc.isDestroyed() || this._internalPage || this._loadFailed || !wc.session?.fetch) return;
    this._metadataAbort?.abort();
    const controller = new AbortController();
    this._metadataAbort = controller;
    const epoch = this._documentEpoch;
    const pageUrl = wc.getURL();
    void loadPreviewFavicon(wc.session, candidates, pageUrl, { signal: controller.signal }).then(favicon => {
      if (!controller.signal.aborted && !this._disposed && epoch === this._documentEpoch && favicon) this._onState({ favicon });
    }).catch(() => {});
  }

  _handleFailure(code, description, url, error = new Error(description)) {
    if (this._failureRecovery) return this._failureRecovery;
    this._loadFailed = true;
    this._clearDocumentWork();
    const version = this._navigationVersion;
    const view = this._view;
    const starting = this._serverStatusForUrl(url) === 'starting';
    const decision = retryDecision(code, this._retryCount, this._heldRetries, starting);
    // Only GET pages with a known target are retried; certificates, DNS failures,
    // policy denials, aborted loads and renderer crashes remain explicit failures.
    const recover = async () => {
      if (this._disposed || this._view !== view || version !== this._navigationVersion) return;
      if (decision.retry && this._canRetryRequest && this._isAllowedUrl(url)) {
        if (decision.held) this._heldRetries++; else this._retryCount++;
        this._onState({ loading: true, nativePage: 'retry', retryAttempt: this._retryCount + this._heldRetries, retryDelay: decision.delay });
        await this._showInternal('retry', { detail: description, delay: decision.delay, attempt: this._retryCount + this._heldRetries });
        if (this._disposed || this._view !== view || version !== this._navigationVersion) return;
        const proceed = await new Promise(resolve => {
          this._retryResolve = resolve;
          this._retryTimer = setTimeout(() => { this._retryTimer = null; this._retryResolve = null; resolve(true); }, decision.delay);
        });
        if (!proceed || this._disposed || this._view !== view || version !== this._navigationVersion) return;
        if (decision.held && this._serverStatusForUrl(url) !== 'starting' && this._serverStatusForUrl(url) !== 'running') {
          return this._terminalFailure(description, error, version, view);
        }
        this._failureRecovery = null;
        return this._loadAttempt(url);
      }
      return this._terminalFailure(description, error, version, view);
    };
    this._failureRecovery = Promise.resolve().then(recover);
    this._failureRecovery.catch(() => {});
    return this._failureRecovery;
  }

  async _terminalFailure(description, error, version, view) {
    if (this._disposed || this._view !== view || version !== this._navigationVersion) return;
    await this._showInternal('error', { detail: description });
    if (this._disposed || this._view !== view || version !== this._navigationVersion) return;
    this._onState({ nativePage: 'error', retryAttempt: 0, retryDelay: 0, ...this._navigationState() });
    this._onState({ loading: false, error: description });
    throw error;
  }

  onState(fn) {
    this._stateListeners.push(fn);
    return () => { this._stateListeners = this._stateListeners.filter((f) => f !== fn); };
  }

  _createView() {
    this._assertActive();
    if (this._view) return;
    const partitionName = `preview-${randomUUID()}`;
    this._partition = partitionName;
    const ses = session.fromPartition(`memory:${partitionName}`, { cache: false });
    if (!sessionOwners.has(ses)) sessionOwners.set(ses, new Map());
    const owners = sessionOwners.get(ses);
    this._guestSession = ses;

    if (!configuredSessions.has(ses)) {
      handlePreviewProtocol(ses, this._tokenRegistry);
      const runtimeTokens = this._runtimeTokens;
      ses.webRequest.onBeforeSendHeaders({ urls: ['http://127.0.0.1:*/*'] }, (details, callback) => {
        try {
          const parsed = new URL(details.url);
          const owner = owners.get(details.webContentsId);
          const port = Number(parsed.port || 80);
          const expectedOrigin = parsed.origin;
          const source = details.frame?.url || details.referrer;
          let trustedFrame = details.resourceType === 'mainFrame';
          try { if (source && new URL(source).origin === expectedOrigin) trustedFrame = true; } catch {}
          const token = parsed.protocol === 'http:' && parsed.hostname === '127.0.0.1' &&
            owner && owner._mode === 'preview' && owner._allowedPort === port && trustedFrame &&
            runtimeTokens.get(port);
          if (token) details.requestHeaders['X-Preview-Token'] = token;
        } catch {}
        callback({ requestHeaders: details.requestHeaders });
      });
      ses.setPermissionRequestHandler((_wc, _perm, callback) => callback(false));
      ses.setPermissionCheckHandler(() => false);
      ses.on('will-download', (event) => event.preventDefault());
      configuredSessions.add(ses);
    }

    this._view = new WebContentsView({
      webPreferences: {
        nodeIntegration:    false,
        contextIsolation:   true,
        sandbox:            true,
        webviewTag:         false,
        disableDialogs:     true,
        plugins:            false,
        preload:            undefined,
        partition:          `memory:${partitionName}`,
      },
    });
    const view = this._view;
    const wc = view.webContents;
    this._appliedBounds = null;
    view.setVisible(false);
    owners.set(wc.id, this);
    const current = () => !this._disposed && this._view === view && !wc.isDestroyed();
    const checkNavigation = (event, url) => {
      if (!current() || !this._isAllowedUrl(url)) {
        event.preventDefault();
        if (current() && this._mode !== 'browser') this._onState({ externalLinkRequest: url });
        return false;
      }
      this._canRetryRequest = false;
      this._activeUrl = url;
      return true;
    };

    wc.on('will-navigate', (event, url) => checkNavigation(event, event.url ?? url));
    wc.on('will-frame-navigate', (event) => {
      if (event.isMainFrame === false || (event.frame && event.frame !== wc.mainFrame)) {
        if (this._mode !== 'browser' || !allowsUrl(event.url, 'browser')) event.preventDefault();
      }
      else checkNavigation(event, event.url);
    });
    wc.on('will-redirect', (event, url, _inPlace, isMainFrame) => {
      if (event.isMainFrame === false || isMainFrame === false) {
        if (this._mode !== 'browser' || !allowsUrl(event.url ?? url, 'browser')) event.preventDefault();
      }
      else checkNavigation(event, event.url ?? url);
    });
    wc.setWindowOpenHandler(({ url }) => {
      if (!current()) return { action: 'deny' };
      if (this._mode === 'browser' && this._isAllowedUrl(url)) {
        setImmediate(() => {
          if (current() && this._mode === 'browser' && this._isAllowedUrl(url)) {
            this._loadUrl(url, 'browser', false).catch(() => {});
          }
        });
      } else if (this._mode !== 'browser') {
        this._onState({ externalLinkRequest: url });
      }
      return { action: 'deny' };
    });

    wc.on('did-start-navigation', (_event, url, _inPlace, isMainFrame) => {
      if (current() && isMainFrame !== false && this._isAllowedUrl(url)) {
        if (this._stopped) return;
        if (_inPlace) return;
        if (this._expectedStart !== new URL(url).href) this._navigationVersion += 1;
        this._expectedStart = null;
        this._cancelRetry(false);
        this._clearDocumentWork();
        this._internalPage = null;
        this._faviconCandidates = [];
        this._activeUrl = new URL(url).href;
        this._loadFailed = false;
        this._onState({ nativePage: null, pageColors: null, favicon: null, error: undefined });
        const version = this._navigationVersion;
        this._loadTimer = setTimeout(() => {
          if (!current() || this._navigationVersion !== version) return;
          void this._handleFailure(-7, '页面加载超时', this._activeUrl).catch(() => {});
          wc.stop?.();
        }, 30000);
      }
    });
    wc.on('did-start-loading', () => { if (current() && !this._internalPage) this._onState({ loading: true }); });
    wc.on('did-stop-loading', () => {
      if (current() && !this._loadFailed && (!this._activeUrl || wc.getURL() === this._activeUrl)) {
        clearTimeout(this._loadTimer);
        this._cancelRetry();
        this._onState({ loading: false, error: undefined, nativePage: null, retryAttempt: 0, retryDelay: 0, url: wc.getURL(), title: wc.getTitle().slice(0, 512), ...this._navigationState() });
        this._loadFavicon(this._faviconCandidates);
      }
    });
    wc.on('did-fail-load', (_event, code, description, url, isMainFrame) => {
      if (!current() || this._stopped || code === -3 || isMainFrame === false || (url && url !== this._activeUrl)) return;
      void this._handleFailure(code, description || String(code), url || this._activeUrl).catch(() => {});
    });
    wc.on('page-title-updated', (_event, title) => { if (current() && !this._internalPage) this._onState({ title: String(title).slice(0, 512) }); });
    wc.on('page-favicon-updated', (_event, icons) => {
      if (!current() || this._internalPage || !Array.isArray(icons)) return;
      this._faviconCandidates = icons.slice(0, 16);
      this._loadFavicon(this._faviconCandidates);
    });
    wc.on('did-frame-finish-load', (_event, isMainFrame) => {
      if (!current() || isMainFrame === false || this._internalPage || this._loadFailed) return;
      this._sampleColors();
      const epoch = this._documentEpoch;
      for (const delay of [500, 2000]) {
        const timer = setTimeout(() => { this._sampleTimers.delete(timer); if (current() && epoch === this._documentEpoch) this._sampleColors(); }, delay);
        this._sampleTimers.add(timer);
      }
      wc.insertCSS?.('* { -webkit-app-region: no-drag !important; app-region: no-drag !important; }').catch(() => {});
    });
    wc.on('will-prevent-unload', event => event.preventDefault());
    wc.on('render-process-gone', (_event, details) => {
      if (!current() || details.reason === 'clean-exit') return;
      this._navigationVersion++;
      const version = this._navigationVersion;
      this._cancelRetry();
      this._clearDocumentWork();
      this._loadFailed = true;
      const error = `页面进程已停止（${details.reason}）`;
      void this._showInternal('crashed', { detail: error }).then(() => {
        if (current() && version === this._navigationVersion) this._onState({ loading: false, nativePage: 'crashed', error, ...this._navigationState() });
      });
    });
    const navigated = (url) => {
      if (!current() || !this._isAllowedUrl(url)) return;
      this._activeUrl = url;
      this._internalPage = null;
      this._loadFailed = false;
      this._onState({ url, ...this._navigationState() });
    };
    wc.on('did-navigate', (_event, url) => navigated(url));
    wc.on('did-navigate-in-page', (_event, url, isMainFrame) => { if (isMainFrame !== false) navigated(url); });
    wc.once('destroyed', () => {
      owners.delete(wc.id);
      if (this._view !== view) return;
      this._view = null;
      this._cancelRetry();
      this._clearDocumentWork();
      this._navigationVersion += 1;
      this._requestedUrl = null;
      try { this._win.contentView.removeChildView(view); } catch {}
    });

    try {
      wc.setAudioMuted(!this._visible);
      this._win.contentView.addChildView(view);
    } catch (error) {
      this._destroyView();
      throw error;
    }
  }

  _currentOrigin() {
    if (!this._view) return null;
    try { const u = new URL(this._view.webContents.getURL()); return u.origin; } catch { return null; }
  }

  _isAllowedUrl(url) {
    return allowsUrl(url, this._allowedPort);
  }

  _offerExternal(url) {
    // In browser mode: navigate directly instead of offering external
    if (this._mode === 'browser') {
      if (this._isAllowedUrl(url)) this._loadUrl(url, 'browser', false).catch(() => {});
      return;
    }
    this._onState({ externalLinkRequest: url });
  }

  setBounds(rect) {
    this._assertActive();
    this._bounds = validateBounds(rect);
    if (this._view && this._visible) this._applyBounds(this._bounds);
  }

  _applyBounds(bounds) {
    if (sameBounds(bounds, this._appliedBounds)) return;
    this._view.setBounds(bounds);
    this._appliedBounds = { ...bounds };
  }

  show() {
    this._createView();
    this._applyBounds(this._bounds);
    this._view.setVisible(true);
    if (!this._visible) this._view.webContents.setAudioMuted(this._mutedBeforeHide ?? false);
    this._mutedBeforeHide = null;
    this._visible = true;
    if (Object.keys(this._lastState).length) this._onState({ ...this._lastState, ...this._navigationState() });
  }

  hide() {
    if (this._view && this._visible) {
      if (this._visible) this._mutedBeforeHide = this._view.webContents.isAudioMuted();
      this._view.webContents.setAudioMuted(true);
      this._view.setVisible(false);
      this._applyBounds({ x: 0, y: 0, width: 0, height: 0 });
    }
    this._visible = false;
  }

  /**
   * Load a URL (yoycode-preview://... or http://127.0.0.1:port/...).
   * allowedPort: if non-null, only that loopback port is allowed for navigation.
   */
  loadUrl(url, allowedPort = null) {
    try {
      const pending = this._loadUrl(url, allowedPort);
      if (pending && typeof pending.catch === 'function') pending.catch(() => {});
    } catch (error) {
      this._onState({ loading: false, error: error instanceof Error ? error.message : String(error) });
    }
  }

  async loadUrlAsync(url, allowedPort = null) {
    await this._loadUrl(url, allowedPort);
  }

  _loadUrl(url, allowedPort, remember = true) {
    this._assertActive();
    validatePort(allowedPort);
    if (!allowsUrl(url, allowedPort)) throw new Error('URL is not allowed in this preview pane');
    this._allowedPort = allowedPort;
    // Set mode based on allowedPort sentinel value
    this._mode = (allowedPort === 'browser') ? 'browser' : 'preview';
    const fresh = !this._view;
    this._createView();
    if (remember) this._requestedUrl = url;
    this._activeUrl = new URL(url).href;
    this._cancelRetry();
    this._clearDocumentWork();
    const version = ++this._navigationVersion;
    this._onState({ loading: true, error: undefined, url: this._activeUrl, nativePage: null, pageColors: null, favicon: null });
    if (remember) this.show();
    let loading;
    if (fresh) {
      this._onState({ loading: true, nativePage: 'waiting' });
      loading = this._showInternal('waiting').then(() => {
        if (this._disposed || version !== this._navigationVersion) return;
        return this._loadAttempt(url);
      });
    } else loading = this._loadAttempt(url);
    const pending = Promise.resolve(loading).finally(() => {
      if (this._loadPromise === pending) this._loadPromise = null;
    });
    this._loadPromise = pending;
    return pending;
  }

  _loadAttempt(url) {
    this._stopped = false;
    this._loadFailed = false;
    this._internalPage = null;
    this._failureRecovery = null;
    this._canRetryRequest = true;
    const version = ++this._navigationVersion;
    const view = this._view;
    this._expectedStart = new URL(url).href;
    let loading;
    try { loading = view.webContents.loadURL(url); } catch (error) { loading = Promise.reject(error); }
    return Promise.resolve(loading).catch(error => {
      if (this._disposed || this._view !== view || version !== this._navigationVersion) return;
      if (isAborted(error)) return this._failureRecovery ?? undefined;
      return this._handleFailure(error.errno, error.message || String(error), this._activeUrl, error);
    });
  }

  _navigateHistory(offset) {
    if (!this._view) return;
    const wc = this._view.webContents;
    const history = wc.navigationHistory;
    const index = this._historyTarget(offset);
    if (index === null) {
      const adjacent = history.getEntryAtIndex(history.getActiveIndex() + offset);
      if (adjacent?.url && !this._internalUrls.has(adjacent.url) && adjacent.url !== 'about:blank' && !this._isAllowedUrl(adjacent.url)) throw new Error('History URL is not allowed in this preview pane');
      return;
    }
    const entry = history.getEntryAtIndex(index);
    if (!entry || !this._isAllowedUrl(entry.url)) throw new Error('History URL is not allowed in this preview pane');
    this._navigationVersion += 1;
    this._cancelRetry();
    this._clearDocumentWork();
    this._activeUrl = entry.url;
    this._stopped = false;
    this._loadFailed = false;
    if (typeof history.goToIndex === 'function') history.goToIndex(index);
    else if (offset < 0) wc.goBack();
    else wc.goForward();
  }

  back() { this._navigateHistory(-1); }
  forward() { this._navigateHistory(1); }
  _reload() {
    if (!this._view) return;
    this._cancelRetry();
    if (this._loadFailed) return this._loadUrl(this._activeUrl, this._allowedPort, false);
    const url = this._view.webContents.getURL() || this._activeUrl;
    if (!this._isAllowedUrl(url)) throw new Error('Reload URL is not allowed in this preview pane');
    this._navigationVersion += 1;
    this._loadFailed = false;
    this._view.webContents.reload();
  }

  stop() {
    if (!this._view) return;
    this._navigationVersion++;
    this._stopped = true;
    this._canRetryRequest = false;
    this._expectedStart = null;
    this._cancelRetry();
    this._clearDocumentWork();
    this._view.webContents.stop?.();
    this._loadFailed = true;
    const version = this._navigationVersion;
    return this._showInternal('stopped').then(() => {
      if (!this._disposed && version === this._navigationVersion) this._onState({ loading: false, nativePage: 'stopped', retryAttempt: 0, retryDelay: 0 });
    });
  }

  reload() {
    const pending = this._reload();
    if (pending) pending.catch(() => {});
  }

  canGoBack()    { return this._navigationState().canGoBack; }
  canGoForward() { return this._navigationState().canGoForward; }

  openExternal(url) {
    try {
      const u = new URL(url);
      if (u.protocol === 'https:' || u.protocol === 'http:') shell.openExternal(url);
    } catch { /* ignore */ }
  }

  async annotation(action) {
    this._assertActive();
    if (!this._view || this._view.webContents.isDestroyed()) throw new Error('浏览器页面尚未打开');
    if (this._internalPage) return { ok: false, error: '请等待网页加载后再选择元素' };
    const result = await this._view.webContents.executeJavaScript(annotationScriptFor(action), true);
    return result && typeof result === 'object' ? result : { ok: true };
  }

  _destroyView() {
    this._cancelRetry();
    this._clearDocumentWork();
    const view = this._view;
    if (view && this._guestSession) sessionOwners.get(this._guestSession)?.delete(view.webContents.id);
    this._view = null;
    this._appliedBounds = null;
    this._navigationVersion += 1;
    try {
      if (view) {
        try { this._win.contentView.removeChildView(view); } catch {}
        const wc = view.webContents;
        if (!wc.isDestroyed()) {
          try {
            if (typeof wc.close === 'function') wc.close({ waitForBeforeUnload: false });
            else wc.destroy();
          } catch (error) {
            if (!wc.isDestroyed() && typeof wc.destroy === 'function') wc.destroy();
            else if (!wc.isDestroyed()) throw error;
          }
        }
      }
    } finally {
      this._loadPromise = null;
    }
  }

  dispose() {
    if (this._rendererSession) {
      this._rendererSession.protocol.unhandle('yoycode-preview');
      this._rendererSession = null;
    }
    if (this._disposed) return;
    this._disposed = true;
    this._win.removeListener?.('closed', this._windowClosed);
    const panes = [...this._panes.values()];
    this._panes.clear();
    const failures = [];
    for (const pane of panes) {
      try { pane.dispose(); } catch (error) { failures.push(error); }
    }
    try { this._destroyView(); } catch (error) { failures.push(error); }
    if (this._ownsCapabilities) {
      this._tokenRegistry.clear();
      this._runtimeTokens.clear();
    }
    this._stateListeners = [];
    this._visible = false;
    if (failures.length) throw new AggregateError(failures, 'Failed to dispose preview panes');
  }
}

function createPreviewService(mainWindow, options) {
  return new PreviewService(mainWindow, null, options);
}

module.exports = { createPreviewService };
