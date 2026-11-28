import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createDefaultToolRegistry } from '../dist/src/tools/index.js';
import { createComputerTools } from '../dist/src/tools/computer.js';

const workspaceRoot = await mkdtemp(join(tmpdir(), 'yoy-host-control-'));
const registry = createDefaultToolRegistry({ excelAutomation: true });
for (const tool of createComputerTools()) {
  if (!registry.get(tool.name)) registry.register(tool);
}

const context = {
  workspaceRoot,
  approval: 'auto',
  locale: 'en',
  computerAnyApp: true,
  computerUse: true,
  confirm: async () => true,
};

const records = [];
async function call(tool, input) {
  const result = await registry.execute(tool, input, context);
  records.push({ tool, ok: result.ok, output: result.output.slice(0, 500) });
  if (!result.ok) throw new Error(`${tool}: ${result.output}`);
  return result;
}

function pidFrom(output) {
  const match = output.match(/pid (\d+)/i);
  if (!match) throw new Error(`could not parse pid from: ${output}`);
  return match[1];
}

async function nativeApp(label, path, options = {}) {
  const opened = await call('computer_open', { path });
  const launchedPid = pidFrom(opened.output);
  let targetPid = launchedPid;
  try {
    const listed = await call('computer_list_windows', {});
    const windows = Array.isArray(listed.data?.windows) ? listed.data.windows : [];
    const pattern = options.titlePattern ?? new RegExp(label, 'i');
    const target = windows.find((row) => String(row.pid) === launchedPid)
      ?? windows.find((row) => pattern.test(String(row.title ?? '')));
    if (target?.pid) targetPid = String(target.pid);
    await call('computer_wait_window', { window: options.waitTarget ?? targetPid, timeoutMs: options.timeoutMs ?? 15000 });
    const listedAfterWait = await call('computer_list_windows', {});
    const windowsAfterWait = Array.isArray(listedAfterWait.data?.windows) ? listedAfterWait.data.windows : [];
    const targetAfterWait = windowsAfterWait.find((row) => String(row.pid) === launchedPid)
      ?? windowsAfterWait.find((row) => pattern.test(String(row.title ?? '')));
    if (targetAfterWait?.pid) targetPid = String(targetAfterWait.pid);
    await call('computer_window_shot', { window: targetPid });
    await call('computer_elements', { window: targetPid });
    if (options.typeText) {
      await call('computer_activate', { window: targetPid });
      await call('computer_type', { window: targetPid, text: options.typeText });
      await call('computer_key', { keys: '^a', window: targetPid });
      await call('computer_key', { keys: '{BACKSPACE}', window: targetPid });
    }
    return { label, launchedPid, targetPid };
  } finally {
    await registry.execute('computer_close', { window: targetPid }, context).catch(() => undefined);
  }
}

const apps = [];
apps.push(await nativeApp('notepad', 'C:/Windows/System32/notepad.exe', { waitTarget: 'Notepad', titlePattern: /Notepad/i, typeText: 'YOY host control smoke' }));
apps.push(await nativeApp('word', 'C:/Program Files/Microsoft Office/root/Office16/WINWORD.EXE', { waitTarget: 'Word', titlePattern: /Word/i }));
apps.push(await nativeApp('excel', 'C:/Program Files/Microsoft Office/root/Office16/EXCEL.EXE', { waitTarget: 'Excel', titlePattern: /Excel/i }));
apps.push(await nativeApp('powerpoint', 'C:/Program Files/Microsoft Office/root/Office16/POWERPNT.EXE', { waitTarget: 'PowerPoint', titlePattern: /PowerPoint/i }));
apps.push(await nativeApp('media-player', 'C:/Program Files/Windows Media Player/wmplayer.exe', { waitTarget: 'Media Player', titlePattern: /Media Player/i }));

await call('create_xlsx', {
  path: 'control-smoke.xlsx',
  sheets: [{ name: 'Sheet1', headers: ['A', 'B'], rows: [['before', 1]] }],
});
await call('excel_automate', { action: 'write', path: 'control-smoke.xlsx', sheet: 'Sheet1', cell: 'A2', value: 'after' });
const excelRead = await call('excel_automate', { action: 'read', path: 'control-smoke.xlsx', sheet: 'Sheet1' });
if (!/after/i.test(excelRead.output)) throw new Error(`excel_automate readback did not contain the written value: ${excelRead.output}`);

const report = {
  ok: true,
  finishedAt: new Date().toISOString(),
  workspaceRoot,
  apps,
  excelRead: excelRead.output,
  calls: records,
};
const reportDir = join(process.cwd(), 'out', 'host-control-smoke');
await mkdir(reportDir, { recursive: true });
const reportPath = join(reportDir, `report-${Date.now()}.json`);
await writeFile(reportPath, `${JSON.stringify({ ...report, reportPath }, null, 2)}\n`, 'utf8');
console.log(JSON.stringify({ ...report, reportPath }, null, 2));

await rm(workspaceRoot, { recursive: true, force: true });
