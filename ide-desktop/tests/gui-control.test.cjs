const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { test } = require('node:test');
const { createGuiControlService } = require('../electron/gui-control.cjs');
const path = require('node:path');

function fakeChild() {
  const child = new EventEmitter();
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  child.killCount = 0;
  child.kill = () => { child.killCount += 1; return true; };
  return child;
}

const nextTurn = () => new Promise((resolve) => setImmediate(resolve));

function service(child) {
  return createGuiControlService({
    cliRoot: 'C:/cli',
    execPath: 'node.exe',
    spawnImpl: () => child,
  });
}

test('GUI control removes the abort listener after a normal result', async () => {
  const child = fakeChild();
  const controller = new AbortController();
  const pending = service(child).invoke('computer_window_shot', { window: 'Notepad' }, controller.signal);
  await nextTurn();
  child.stdout.emit('data', Buffer.from('{"ok":true,"output":"done"}\n'));
  child.emit('close', 0);
  assert.deepEqual(await pending, { ok: true, output: 'done' });
  controller.abort();
  assert.equal(child.killCount, 0);
});

test('native host capture passes the owning workspace to the real CLI invocation', async () => {
  const child = fakeChild(); let called;
  const owner = path.resolve('owner-workspace');
  const gui = createGuiControlService({ cliRoot: 'C:/cli', execPath: 'node.exe', getWorkspaceRoot: () => path.resolve('visible-workspace'), spawnImpl: (_exec, args, options) => { called = { args, options }; return child; } });
  const pending = gui.invoke('computer_background_elements', { window: '1234' }, undefined, { workspaceRoot: owner });
  await nextTurn();
  assert.equal(called.args[called.args.indexOf('--workspace') + 1], owner);
  assert.equal(called.options.cwd, 'C:/cli');
  assert.equal(called.options.windowsHide, true);
  child.stdout.emit('data', Buffer.from('{"ok":true,"output":"owned tree"}\n')); child.emit('close', 0);
  assert.equal((await pending).ok, true);
});

test('invalid workspace metadata is rejected before a native process starts', async () => {
  let calls = 0;
  const gui = createGuiControlService({ cliRoot: 'C:/cli', spawnImpl: () => { calls++; return fakeChild(); } });
  const result = await gui.invoke('computer_background_fill', {}, undefined, { workspaceRoot: 'relative-path' });
  assert.equal(result.ok, false); assert.equal(calls, 0);
});

for (const output of ['true', 'null', '{"ok":"yes","output":"oops"}', '{"ok":true}']) {
  test(`invalid GUI protocol result ${output} is not reported as success`, async () => {
    const child = fakeChild(); const pending = service(child).invoke('computer_background_elements', { window: '1234' });
    await nextTurn(); child.stdout.emit('data', Buffer.from(output + '\n')); child.emit('close', 0);
    const result = await pending; assert.equal(result.ok, false); assert.match(result.error, /无法解析/);
  });
}

test('a nonzero native exit cannot contradict a successful JSON result', async () => {
  const child = fakeChild(); const pending = service(child).invoke('computer_window_shot', { window: '1234' });
  await nextTurn(); child.stdout.emit('data', Buffer.from('{"ok":true,"output":"partial"}\n')); child.emit('close', 1);
  const result = await pending; assert.equal(result.ok, false); assert.equal(result.output, 'partial'); assert.match(result.error, /退出码 1/);
});
test('large Unicode native input uses stdin rather than the Windows command-line limit', async () => {
  const child = fakeChild(); child.stdin = new EventEmitter(); let received; let args; let options;
  child.stdin.end = payload => { received = payload; };
  const gui = createGuiControlService({ cliRoot: 'C:/cli', spawnImpl: (_exec, argv, settings) => { args = argv; options = settings; return child; } });
  const input = { window: '42', index: 1, expected: 'Value', value: '后台'.repeat(10000) };
  const pending = gui.invoke('computer_background_fill', input);
  await nextTurn();
  assert.equal(args[args.indexOf('--gui-input') + 1], '-');
  assert.equal(args.includes(input.value), false); assert.equal(options.stdio[0], 'pipe');
  assert.deepEqual(JSON.parse(received), input);
  child.stdout.emit('data', Buffer.from('{"ok":true,"output":"done"}\n')); child.emit('close', 0);
  assert.equal((await pending).ok, true);
});

test('GUI control cancellation still kills the owned child and settles', async () => {
  const child = fakeChild();
  const controller = new AbortController();
  const pending = service(child).invoke('computer_window_shot', { window: 'Notepad' }, controller.signal);
  await nextTurn();
  controller.abort();
  assert.deepEqual(await pending, { ok: false, output: '', error: '电脑操控截图已取消。' });
  assert.equal(child.killCount, 1);
});

test('queued cancellation does not start a GUI child after the active action finishes', async () => {
  const children = [];
  const serviceInstance = createGuiControlService({
    cliRoot: 'C:/cli',
    execPath: 'node.exe',
    spawnImpl: () => {
      const child = fakeChild();
      children.push(child);
      return child;
    },
  });
  const first = serviceInstance.invoke('computer_window_shot', { window: 'Notepad' });
  await nextTurn();
  const controller = new AbortController();
  const second = serviceInstance.invoke('computer_window_shot', { window: 'Calculator' }, controller.signal);
  controller.abort();
  children[0].stdout.emit('data', Buffer.from('{"ok":true,"output":"done"}\n'));
  children[0].emit('close', 0);

  assert.deepEqual(await first, { ok: true, output: 'done' });
  assert.deepEqual(await second, { ok: false, output: '', error: '电脑操控操作已取消。' });
  assert.equal(children.length, 1);
});

test('cancelling an active GUI action holds the queue until its child closes', async () => {
  const children = [];
  const serviceInstance = createGuiControlService({
    cliRoot: 'C:/cli',
    execPath: 'node.exe',
    spawnImpl: () => {
      const child = fakeChild();
      children.push(child);
      return child;
    },
  });
  const controller = new AbortController();
  const first = serviceInstance.invoke('computer_window_shot', { window: 'Notepad' }, controller.signal);
  await nextTurn();
  const second = serviceInstance.invoke('computer_window_shot', { window: 'Calculator' });
  controller.abort();
  await nextTurn();
  assert.equal(children.length, 1);
  children[0].emit('close', 1);
  await first;
  await nextTurn();
  assert.equal(children.length, 2);
  children[1].stdout.emit('data', Buffer.from('{"ok":true,"output":"next"}\n'));
  children[1].emit('close', 0);
  assert.deepEqual(await second, { ok: true, output: 'next' });
});

test('a synchronous spawn failure becomes a GUI error result', async () => {
  const serviceInstance = createGuiControlService({
    cliRoot: 'C:/cli',
    execPath: 'node.exe',
    spawnImpl: () => { throw new Error('spawn denied'); },
  });

  assert.deepEqual(
    await serviceInstance.invoke('computer_window_shot', { window: 'Notepad' }),
    { ok: false, output: '', error: '无法启动 GUI 工具进程：spawn denied' },
  );
});
