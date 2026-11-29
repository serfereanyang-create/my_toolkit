'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const path = require('node:path');
const { createBackgroundBrowserService } = require('../electron/background-browser.cjs');

const WORKSPACE_ROOT = path.resolve(__dirname, '..');
const WAIT_TIMEOUT_MS = 1000;
const TEST_TIMEOUT_MS = 5000;

function deferred() {
  let resolvePromise;
  let rejectPromise;
  let settled = false;
  const promise = new Promise((resolve, reject) => {
    resolvePromise = resolve;
    rejectPromise = reject;
  });
  promise.catch(() => undefined);
  return {
    promise,
    get settled() { return settled; },
    resolve(value) {
      if (settled) return;
      settled = true;
      resolvePromise(value);
    },
    reject(error) {
      if (settled) return;
      settled = true;
      rejectPromise(error);
    },
  };
}

function observe(promise) {
  const observation = { promise, settled: false, value: undefined };
  promise.then(value => {
    observation.settled = true;
    observation.value = value;
  }, () => {
    observation.settled = true;
  });
  return observation;
}

async function promptly(promise, message) {
  let timer;
  try {
    return await Promise.race([
      promise,
      new Promise((resolve, reject) => {
        timer = setTimeout(() => reject(new Error(message)), WAIT_TIMEOUT_MS);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

async function flush() {
  for (let turn = 0; turn < 3; turn += 1) {
    await new Promise(resolve => setImmediate(resolve));
  }
}

function failure(result) {
  assert.equal(result?.ok, false);
  assert.equal(typeof result.output, 'string');
  assert.ok(result.output.length > 0);
}

function harness(context) {
  const service = createBackgroundBrowserService();
  const pages = [];
  const events = [];
  const gates = [];
  const requests = [];
  const opening = new Map();
  const navigation = new Map();
  const scripts = new Map();
  const screenshots = new Map();
  let nextPage = 0;

  function gate() {
    const pending = deferred();
    gates.push(pending);
    return pending;
  }

  function execute(tool, input, options = {}) {
    const request = service.execute({
      sessionId: 'owner',
      workspaceRoot: WORKSPACE_ROOT,
      ...options,
      tool: 'background_browser_' + tool,
      input,
    });
    request.catch(() => undefined);
    requests.push(request);
    return request;
  }

  async function run(page, step) {
    assert.ok(page, 'operation has no fixture page');
    assert.ok(step, 'unexpected page operation');
    events.push(step.label + ':start');
    step.started.resolve();
    try {
      const result = await step.release.promise;
      events.push(step.label + ':end');
      return result ?? { ok: true };
    } catch (error) {
      events.push(step.label + ':fail');
      throw error;
    } finally {
      step.finished.resolve();
    }
  }

  function createPage(url) {
    const contents = new EventEmitter();
    const win = new EventEmitter();
    const page = {
      url,
      closed: false,
      closeCalls: 0,
      pendingDownload: null,
      downloads: [],
      win,
      allowOrigin() {},
      close() {
        this.closeCalls += 1;
        win.destroy();
      },
    };
    win.webContents = contents;
    win.isDestroyed = () => page.closed;
    win.destroy = () => {
      if (page.closed) return;
      page.closed = true;
      contents.emit('destroyed');
      win.emit('closed');
    };
    contents.isDestroyed = () => page.closed;
    contents.getURL = () => page.url;
    contents.executeJavaScript = async script => run(page, scripts.get(script));
    pages.push(page);
    return page;
  }

  service._resolveOpenTarget = async input => {
    const url = input.url ?? 'https://example.test/' + input.path;
    const pending = opening.get(url);
    if (pending?.phase === 'resolve') {
      pending.started.resolve();
      await pending.release.promise;
    }
    return { url, label: input.path ?? url };
  };
  service._createPage = async url => {
    const page = createPage(url);
    const pending = opening.get(url);
    if (pending?.phase === 'create') {
      pending.started.resolve();
      await pending.release.promise;
    }
    return page;
  };
  service._load = async (contents, url) => {
    const page = pages.find(candidate => candidate.win.webContents === contents);
    await run(page, navigation.get(url));
    page.url = url;
  };
  service.screenshot = async ({ sessionId, input }) => {
    const page = service._page(sessionId, input.browserId);
    await run(page, screenshots.get(input.browserId));
    return { ok: true, output: 'controlled screenshot', data: { browserId: input.browserId } };
  };
  service.fill = async ({ sessionId, input }) => {
    const page = service._page(sessionId, input.browserId);
    const result = await run(page, scripts.get(`${input.selector}\u0000${input.value}`));
    if (result?.ok === false) return { ok: false, output: result.reason || 'controlled fill failure' };
    return result ?? { ok: true, output: 'controlled fill', data: { browserId: input.browserId } };
  };

  async function open(options = {}) {
    nextPage += 1;
    const result = await promptly(execute('open', {
      url: 'https://example.test/page-' + nextPage,
    }, options), 'opening a fixture page stalled');
    assert.equal(result.ok, true, result.output);
    return { browserId: result.data.browserId, page: service._page(options.sessionId ?? 'owner', result.data.browserId) };
  }

  function openBarrier(phase) {
    const input = { path: 'pending-' + phase + '.html' };
    const url = 'https://example.test/' + input.path;
    const pending = { phase, url, input, started: deferred(), release: gate() };
    opening.set(url, pending);
    return pending;
  }

  function operation(kind, browserId, label, options = {}) {
    const step = { label, started: deferred(), finished: deferred(), release: gate() };
    const input = { browserId };
    if (kind === 'navigate') {
      input.url = 'https://example.test/' + label;
      navigation.set(input.url, step);
    } else if (kind === 'fill') {
      input.selector = '#entry';
      input.value = label;
      scripts.set(`${input.selector}\u0000${input.value}`, step);
    } else if (kind === 'screenshot') {
      screenshots.set(browserId, step);
    } else {
      throw new Error('unsupported controlled operation: ' + kind);
    }
    step.execute = () => execute(kind, input, options);
    return step;
  }

  context.after(async () => {
    for (const pending of gates) pending.resolve();
    service.dispose();
    await promptly(Promise.allSettled(requests), 'fixture requests did not settle during cleanup');
    await flush();
    await service.disposeAll();
  });

  return { service, pages, events, execute, open, openBarrier, operation };
}

function stop(service, kind, browserId) {
  if (kind === 'close') {
    return service.execute({
      sessionId: 'owner', workspaceRoot: WORKSPACE_ROOT,
      tool: 'background_browser_close', input: { browserId },
    });
  }
  if (kind === 'closeSession') return service.closeSession('owner');
  if (kind === 'disposeAll') return service.disposeAll();
  return service.dispose();
}

for (const kind of ['close', 'closeSession', 'disposeAll', 'dispose']) {
  test(kind + ' bypasses a hung operation and permanently invalidates its queue', { timeout: TEST_TIMEOUT_MS }, async context => {
    const fixture = harness(context);
    const { browserId, page } = await fixture.open();
    const active = fixture.operation('navigate', browserId, 'active-before-close');
    const queued = fixture.operation('screenshot', browserId, 'queued-before-close');
    const activeResult = observe(active.execute());
    await promptly(active.started.promise, 'active request did not start');
    const queuedResult = observe(queued.execute());
    const closing = observe(Promise.resolve(stop(fixture.service, kind, browserId)));
    await flush();
    const beforeRelease = {
      closeAnswered: closing.settled,
      activeAnswered: activeResult.settled,
      queuedAnswered: queuedResult.settled,
      pageClosed: page.closed,
      livePages: fixture.service.status().length,
      events: [...fixture.events],
    };
    const afterClose = fixture.operation('fill', browserId, 'after-close');
    failure(await promptly(afterClose.execute(), 'a request submitted after close stalled'));
    let fresh;
    if (kind !== 'dispose') fresh = await fixture.open();

    active.release.resolve();
    queued.release.resolve();
    await promptly(closing.promise, 'close never answered');
    failure(await promptly(activeResult.promise, 'closed active request never answered'));
    failure(await promptly(queuedResult.promise, 'closed queued request never answered'));
    await promptly(active.finished.promise, 'late dependency did not finish');
    await flush();
    assert.deepEqual(beforeRelease, {
      closeAnswered: true,
      activeAnswered: true,
      queuedAnswered: true,
      pageClosed: true,
      livePages: 0,
      events: ['active-before-close:start'],
    });
    assert.deepEqual(fixture.events, ['active-before-close:start', 'active-before-close:end']);
    assert.deepEqual(fixture.service.status().map(row => row.browserId), fresh ? [fresh.browserId] : []);
    assert.ok(page.closeCalls > 0);
    if (fresh) assert.equal(fresh.page.closed, false);
  });
}

test('unknown tools are rejected before scheduling and leave no cancellation hook', { timeout: TEST_TIMEOUT_MS }, async context => {
  const fixture = harness(context);
  const { browserId, page } = await fixture.open();
  const active = fixture.operation('navigate', browserId, 'active-with-unknown');
  const activeResult = active.execute();
  await promptly(active.started.promise, 'active request did not start');
  for (const tool of ['eval', 'unknown', '__proto__', 'constructor']) {
    const controller = new AbortController();
    const unknown = fixture.execute(tool, { browserId, code: 'untrusted' }, { signal: controller.signal });
    failure(await promptly(unknown, 'unknown tool was queued behind a hung page operation'));
    controller.abort(new Error('abort after rejected tool'));
  }
  await flush();
  assert.deepEqual(fixture.events, ['active-with-unknown:start']);
  assert.equal(page.closeCalls, 0);
  assert.deepEqual(fixture.service.status().map(row => row.browserId), [browserId]);
  active.release.resolve();
  assert.equal((await promptly(activeResult, 'unknown tool affected active operation')).ok, true);
});
for (const boundary of ['session', 'workspace']) {
  test('a foreign ' + boundary + ' cannot enter operations or wait on the owner queue', { timeout: TEST_TIMEOUT_MS }, async context => {
    const fixture = harness(context);
    const { browserId, page } = await fixture.open();
    const active = fixture.operation('navigate', browserId, 'active-owner');
    const activeResult = active.execute();
    await promptly(active.started.promise, 'owner operation did not start');
    const options = boundary === 'session'
      ? { sessionId: 'foreign-owner' }
      : { workspaceRoot: path.join(WORKSPACE_ROOT, 'foreign-workspace') };
    const results = [];
    const observations = [];
    for (const kind of ['navigate', 'fill', 'screenshot']) {
      const controller = new AbortController();
      const forbidden = fixture.operation(kind, browserId, 'forbidden-' + kind, { ...options, signal: controller.signal });
      const result = observe(forbidden.execute());
      await flush();
      observations.push({ kind, answeredBeforeRelease: result.settled, enteredOperation: forbidden.started.settled });
      forbidden.release.resolve();
      results.push(await promptly(result.promise, 'foreign request never answered'));
      controller.abort(new Error('abort after rejected foreign request'));
    }
    if (boundary === 'session') await promptly(fixture.execute('close', { browserId }, options), 'foreign close stalled');
    await flush();
    for (const result of results) failure(result);
    assert.deepEqual(observations, ['navigate', 'fill', 'screenshot'].map(kind => ({
      kind, answeredBeforeRelease: true, enteredOperation: false,
    })));
    assert.deepEqual(fixture.events, ['active-owner:start']);
    assert.equal(page.closeCalls, 0);
    assert.deepEqual(fixture.service.status().map(row => row.browserId), [browserId]);
    active.release.resolve();
    assert.equal((await promptly(activeResult, 'foreign request affected owner operation')).ok, true);
  });
}

for (const mode of ['throw', 'failure-result']) {
  test('a ' + mode + ' does not poison the page queue', { timeout: TEST_TIMEOUT_MS }, async context => {
    const fixture = harness(context);
    const { browserId, page } = await fixture.open();
    const failing = fixture.operation(mode === 'throw' ? 'navigate' : 'fill', browserId, 'failing');
    const following = fixture.operation('screenshot', browserId, 'after-failure');
    const failedResult = failing.execute();
    const followingResult = following.execute();
    await promptly(failing.started.promise, 'failing operation did not start');
    await flush();
    const beforeRelease = [...fixture.events];
    if (mode === 'throw') failing.release.reject(new Error('controlled operation rejection'));
    else failing.release.resolve({ ok: false, reason: 'controlled operation failure' });
    failure(await promptly(failedResult, 'operation failure never answered'));
    await promptly(following.started.promise, 'failed operation poisoned the queue');
    following.release.resolve();
    assert.equal((await promptly(followingResult, 'successor after failure stalled')).ok, true);
    assert.deepEqual(beforeRelease, ['failing:start']);
    assert.deepEqual(fixture.events, [
      'failing:start', mode === 'throw' ? 'failing:fail' : 'failing:end', 'after-failure:start', 'after-failure:end',
    ]);
    assert.equal(page.closeCalls, 0);
    assert.deepEqual(fixture.service.status().map(row => row.browserId), [browserId]);
  });
}


for (const kind of ['closeSession', 'disposeAll', 'dispose']) {
  for (const phase of ['resolve', 'create']) {
    test(kind + ' promptly invalidates an open suspended during ' + phase, { timeout: TEST_TIMEOUT_MS }, async context => {
      const fixture = harness(context);
      const pending = fixture.openBarrier(phase);
      const opening = observe(fixture.execute('open', pending.input));
      await promptly(pending.started.promise, 'open never reached ' + phase);

      await promptly(Promise.resolve(stop(fixture.service, kind)), kind + ' waited for an unfinished open');
      await flush();
      const answeredBeforeRelease = opening.settled;
      let fresh;
      if (kind !== 'dispose') fresh = await fixture.open();

      pending.release.resolve();
      const result = await promptly(opening.promise, 'invalidated open never answered');
      await flush();
      const abandoned = fixture.pages.filter(page => page.url === pending.url);
      const rows = fixture.service.status();
      assert.deepEqual({
        answeredBeforeRelease,
        openSucceeded: result.ok,
        abandonedPagesClosed: abandoned.every(page => page.closed && page.closeCalls > 0),
        staleRegistered: rows.some(row => row.url === pending.url),
        liveBrowserIds: rows.map(row => row.browserId),
      }, {
        answeredBeforeRelease: true,
        openSucceeded: false,
        abandonedPagesClosed: true,
        staleRegistered: false,
        liveBrowserIds: fresh ? [fresh.browserId] : [],
      });
      failure(result);
      if (fresh) assert.equal(fresh.page.closed, false);
      if (kind === 'dispose') failure(await fixture.execute('open', { url: 'https://example.test/after-dispose' }));
    });
  }
}

for (const phase of ['resolve', 'create']) {
  test('aborting open during ' + phase + ' answers before its dependency and closes a late page', { timeout: TEST_TIMEOUT_MS }, async context => {
    const fixture = harness(context);
    const pending = fixture.openBarrier(phase);
    const controller = new AbortController();
    const opening = observe(fixture.execute('open', pending.input, { signal: controller.signal }));
    await promptly(pending.started.promise, 'open never reached ' + phase);
    controller.abort(new Error('controlled open cancellation'));
    await flush();
    const answeredBeforeRelease = opening.settled;

    const fresh = await fixture.open();
    pending.release.resolve();
    const result = await promptly(opening.promise, 'cancelled open never answered');
    await flush();
    assert.deepEqual({
      answeredBeforeRelease,
      openSucceeded: result.ok,
      latePagesClosed: fixture.pages.filter(page => page.url === pending.url).every(page => page.closed && page.closeCalls > 0),
      liveBrowserIds: fixture.service.status().map(row => row.browserId),
    }, {
      answeredBeforeRelease: true,
      openSucceeded: false,
      latePagesClosed: true,
      liveBrowserIds: [fresh.browserId],
    });
    failure(result);
    assert.equal(fresh.page.closed, false);
  });
}

test('one page runs navigate, fill and screenshot in receive order', { timeout: TEST_TIMEOUT_MS }, async context => {
  const fixture = harness(context);
  const { browserId } = await fixture.open();
  const navigation = fixture.operation('navigate', browserId, 'navigation');
  const fill = fixture.operation('fill', browserId, 'fill');
  const screenshot = fixture.operation('screenshot', browserId, 'screenshot');
  const navigationResult = navigation.execute();
  const fillResult = fill.execute();
  const screenshotResult = screenshot.execute();

  await promptly(navigation.started.promise, 'navigation did not start');
  await flush();
  assert.deepEqual(fixture.events, ['navigation:start']);
  navigation.release.resolve();
  assert.equal((await promptly(navigationResult, 'navigation stalled')).ok, true);
  await promptly(fill.started.promise, 'fill did not follow navigation');
  await flush();
  assert.deepEqual(fixture.events, ['navigation:start', 'navigation:end', 'fill:start']);
  fill.release.resolve();
  assert.equal((await promptly(fillResult, 'fill stalled')).ok, true);
  await promptly(screenshot.started.promise, 'screenshot did not follow fill');
  screenshot.release.resolve();
  assert.equal((await promptly(screenshotResult, 'screenshot stalled')).ok, true);
  assert.deepEqual(fixture.events, [
    'navigation:start', 'navigation:end', 'fill:start', 'fill:end', 'screenshot:start', 'screenshot:end',
  ]);
});

for (const secondSession of ['owner', 'another-owner']) {
  test('different pages remain parallel when the second session is ' + secondSession, { timeout: TEST_TIMEOUT_MS }, async context => {
    const fixture = harness(context);
    const first = await fixture.open();
    const second = await fixture.open({ sessionId: secondSession });
    const firstStep = fixture.operation('navigate', first.browserId, 'first-page');
    const secondStep = fixture.operation('fill', second.browserId, 'second-page', { sessionId: secondSession });
    const firstResult = firstStep.execute();
    await promptly(firstStep.started.promise, 'first page did not start');
    const secondResult = secondStep.execute();
    await promptly(secondStep.started.promise, 'another page was blocked behind the first page');
    assert.equal(firstStep.release.settled, false);
    secondStep.release.resolve();
    assert.equal((await promptly(secondResult, 'second page could not finish independently')).ok, true);
    assert.equal(firstStep.release.settled, false);
    firstStep.release.resolve();
    assert.equal((await promptly(firstResult, 'first page stalled')).ok, true);
    assert.equal(first.page.closed, false);
    assert.equal(second.page.closed, false);
  });
}

for (const timing of ['queued', 'already-aborted']) {
  test(timing + ' cancellation skips only that request and leaves the active page usable', { timeout: TEST_TIMEOUT_MS }, async context => {
    const fixture = harness(context);
    const { browserId, page } = await fixture.open();
    const controller = new AbortController();
    const active = fixture.operation('navigate', browserId, 'active');
    const cancelled = fixture.operation('fill', browserId, 'cancelled', { signal: controller.signal });
    const following = fixture.operation('screenshot', browserId, 'following');
    const activeResult = active.execute();
    await promptly(active.started.promise, 'active request did not start');
    if (timing === 'already-aborted') controller.abort(new Error('cancelled before enqueue'));
    const cancelledResult = observe(cancelled.execute());
    const followingResult = following.execute();
    await flush();
    if (timing === 'queued') controller.abort(new Error('cancelled in queue'));
    await flush();
    const beforeRelease = {
      cancellationAnswered: cancelledResult.settled,
      activePageClosed: page.closed,
      started: [...fixture.events],
    };

    active.release.resolve();
    assert.equal((await promptly(activeResult, 'queued cancellation interrupted the active request')).ok, true);
    await promptly(following.started.promise, 'an uncancelled successor was blocked behind a cancelled gate');
    assert.equal(cancelled.release.settled, false);
    following.release.resolve();
    assert.equal((await promptly(followingResult, 'uncancelled successor stalled')).ok, true);
    cancelled.release.resolve();
    failure(await promptly(cancelledResult.promise, 'cancelled queue entry never answered'));
    await flush();
    assert.deepEqual(beforeRelease, {
      cancellationAnswered: true,
      activePageClosed: false,
      started: ['active:start'],
    });
    assert.deepEqual(fixture.events, ['active:start', 'active:end', 'following:start', 'following:end']);
    assert.equal(page.closeCalls, 0);
    assert.equal(fixture.service.status()[0]?.browserId, browserId);
  });
}

for (const kind of ['navigate', 'fill', 'screenshot']) {
  test('active ' + kind + ' cancellation closes only its page and never reports late success', { timeout: TEST_TIMEOUT_MS }, async context => {
    const fixture = harness(context);
    const first = await fixture.open();
    const second = await fixture.open();
    const controller = new AbortController();
    const active = fixture.operation(kind, first.browserId, 'cancelled-active', { signal: controller.signal });
    const queued = fixture.operation('fill', first.browserId, 'cancelled-successor');
    const independent = fixture.operation('fill', second.browserId, 'independent');
    const activeResult = observe(active.execute());
    await promptly(active.started.promise, 'active request did not start');
    const queuedResult = observe(queued.execute());
    const independentResult = independent.execute();
    await promptly(independent.started.promise, 'independent page did not start');
    controller.abort(new Error('controlled active cancellation'));
    await flush();
    const beforeRelease = {
      activeAnswered: activeResult.settled,
      queuedAnswered: queuedResult.settled,
      firstClosed: first.page.closed,
      secondClosed: second.page.closed,
      queuedStarted: fixture.events.includes('cancelled-successor:start'),
    };

    independent.release.resolve();
    assert.equal((await promptly(independentResult, 'cancellation damaged an independent page')).ok, true);
    active.release.resolve();
    queued.release.resolve();
    failure(await promptly(activeResult.promise, 'active cancellation never answered'));
    failure(await promptly(queuedResult.promise, 'closed-page successor never answered'));
    await promptly(active.finished.promise, 'late active dependency did not finish');
    await flush();
    assert.deepEqual(beforeRelease, {
      activeAnswered: true,
      queuedAnswered: true,
      firstClosed: true,
      secondClosed: false,
      queuedStarted: false,
    });
    assert.ok(first.page.closeCalls > 0);
    assert.equal(second.page.closeCalls, 0);
    assert.deepEqual(fixture.service.status().map(row => row.browserId), [second.browserId]);
    assert.equal(fixture.events.includes('cancelled-successor:start'), false);
  });
}
