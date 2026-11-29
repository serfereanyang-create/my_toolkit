'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');
const crypto = require('node:crypto');

const root = path.resolve(__dirname, '..');
const outputRoot = path.join(root, 'out', 'work-area-restart-review');
const owner = 'yoy-work-area-restart-v1';
const sourceFiles = ['electron/artifact-history.cjs', 'electron/artifact-presentation.cjs', 'electron/work-area.cjs', 'electron/main.cjs', 'electron/offscreen-capture.cjs', 'src/lib/useWorkArea.ts', 'src/lib/workArea.ts', 'src/lib/ipc.ts', 'src/components/Preview/LivePreviewPane.tsx', 'scripts/app-smoke.cjs', 'scripts/app-work-area-restart-checks.cjs', 'scripts/work-area-restart-smoke.cjs'];
const sourceHashes = () => Object.fromEntries(sourceFiles.map(file => [file, crypto.createHash('sha256').update(fs.readFileSync(path.join(root, file))).digest('hex')]));

function parseArguments() {
  const options = { phases: [], output: null, timeoutMs: 180000 };
  for (let index = 2; index < process.argv.length; index += 1) {
    const argument = process.argv[index];
    if (argument === '--prepare' || argument === '--verify') options.phases.push(argument.slice(2));
    else if (argument === '--output' || argument === '--phase-timeout-ms') {
      const value = process.argv[++index];
      assert.ok(value && !value.startsWith('--'), `Missing value for ${argument}`);
      if (argument === '--output') options.output = path.resolve(root, value);
      else options.timeoutMs = Number(value);
    } else throw new Error(`Unknown argument: ${argument}`);
  }
  assert.ok(options.phases.length <= 1, 'Use no phase flag for both phases, or exactly one phase flag');
  if (!options.phases.length) options.phases = ['prepare', 'verify'];
  assert.ok(Number.isSafeInteger(options.timeoutMs) && options.timeoutMs >= 60000 && options.timeoutMs <= 600000, 'Phase timeout must be between 60000 and 600000 ms');
  assert.ok(options.phases[0] !== 'verify' || options.output, '--verify requires --output from a successful prepare');
  return options;
}

function resolveOutput(options) {
  const output = options.output || path.join(outputRoot, `${new Date().toISOString().replace(/[:.]/g, '-')}-${process.pid}`);
  const relative = path.relative(outputRoot, output);
  assert.ok(relative && !relative.startsWith('..') && !path.isAbsolute(relative), 'Output must be a run directory inside out/work-area-restart-review');
  const marker = path.join(output, '.work-area-restart-owned.json');
  if (options.phases[0] === 'prepare') {
    assert.equal(fs.existsSync(output), false, 'Use a new output directory; previous evidence must be preserved');
    fs.mkdirSync(output, { recursive: true });
    fs.writeFileSync(marker, JSON.stringify({ owner }), { flag: 'wx' });
  } else {
    assert.equal(JSON.parse(fs.readFileSync(marker, 'utf8')).owner, owner);
    assert.equal(JSON.parse(fs.readFileSync(path.join(output, 'prepare-report.json'), 'utf8')).passed, true);
    assert.equal(JSON.parse(fs.readFileSync(path.join(output, 'prepare-exit.json'), 'utf8')).code, 0);
  }
  return output;
}

function stopOwnedProcess(child, output, phase) {
  if (!child.pid || child.exitCode !== null || child.signalCode) return;
  if (process.platform !== 'win32') { child.kill('SIGKILL'); return; }
  const log = fs.openSync(path.join(output, `${phase}-termination.log`), 'wx');
  const taskkill = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'taskkill.exe');
  const terminator = spawn(taskkill, ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: ['ignore', log, log] });
  fs.closeSync(log);
  terminator.once('error', () => child.kill());
  terminator.unref();
}

async function runPhase(electronPath, phase, output, timeoutMs) {
  const stdoutPath = path.join(output, `${phase}.stdout.log`);
  const stderrPath = path.join(output, `${phase}.stderr.log`);
  const exitPath = path.join(output, `${phase}-exit.json`);
  for (const filePath of [stdoutPath, stderrPath, exitPath, path.join(output, `${phase}-report.json`)]) assert.equal(fs.existsSync(filePath), false, `Refusing to overwrite ${filePath}`);
  const stdout = fs.openSync(stdoutPath, 'wx');
  const stderr = fs.openSync(stderrPath, 'wx');
  const environment = { ...process.env };
  delete environment.ELECTRON_RUN_AS_NODE;
  const args = [path.join(root, 'scripts', 'app-smoke.cjs'), '--work-area-restart-only', `--${phase}`, '--restart-output', output];
  const startedAt = new Date().toISOString();
  return await new Promise(resolve => {
    let child;
    let timer;
    let cleanupTimer;
    let completed = false;
    let timedOut = false;
    let spawnError;
    const finish = (code, signal, exited) => {
      if (completed) return;
      completed = true;
      clearTimeout(timer);
      clearTimeout(cleanupTimer);
      const result = { phase, pid: child?.pid ?? null, code, signal, exited, timedOut, error: spawnError, startedAt, finishedAt: new Date().toISOString(), stdoutPath, stderrPath };
      const appResults = path.join(root, 'out', 'app-review', 'results.json');
      try {
        if (fs.existsSync(appResults) && fs.statSync(appResults).mtimeMs >= Date.parse(startedAt)) fs.copyFileSync(appResults, path.join(output, `${phase}-app-results.json`), fs.constants.COPYFILE_EXCL);
      } catch (error) { result.archiveError = error.message; }
      fs.writeFileSync(exitPath, JSON.stringify(result, null, 2), { flag: 'wx' });
      resolve(result);
    };
    try {
      child = spawn(electronPath, args, { cwd: root, env: environment, windowsHide: true, shell: false, stdio: ['ignore', stdout, stderr] });
    } catch (error) {
      spawnError = error.message;
      fs.closeSync(stdout);
      fs.closeSync(stderr);
      finish(null, null, false);
      return;
    }
    fs.closeSync(stdout);
    fs.closeSync(stderr);
    fs.writeFileSync(path.join(output, `${phase}-process.json`), JSON.stringify({ phase, pid: child.pid ?? null, executable: electronPath, args, startedAt, timeoutMs }, null, 2), { flag: 'wx' });
    child.once('error', error => { spawnError = error.message; });
    child.once('close', (code, signal) => finish(code, signal, true));
    timer = setTimeout(() => {
      timedOut = true;
      try { stopOwnedProcess(child, output, phase); }
      catch (error) { spawnError = error.message; }
      cleanupTimer = setTimeout(() => { child.unref(); finish(child.exitCode, child.signalCode, false); }, 10000);
    }, timeoutMs);
  });
}

async function main() {
  assert.equal(Boolean(process.versions.electron), false, 'Run the coordinator with Node, not Electron');
  const options = parseArguments();
  const electronPath = path.join(path.dirname(require.resolve('electron/package.json')), 'dist', process.platform === 'win32' ? 'electron.exe' : 'electron');
  assert.equal(fs.statSync(electronPath).isFile(), true, 'Use the installed Electron executable');
  const output = resolveOutput(options);
  const testedSources = sourceHashes();
  const freshness = require('../electron/dist-freshness.cjs').checkDistFreshness(root);
  const processes = [];
  let passed = false;
  let failure;
  console.log(`Restart evidence: ${output}`);
  try {
    assert.equal(freshness.stale, false, freshness.reason);
    for (const phase of options.phases) {
      const result = await runPhase(electronPath, phase, output, options.timeoutMs);
      processes.push(result);
      assert.ok(result.exited && !result.timedOut && !result.error && !result.archiveError && result.code === 0 && result.signal === null, `${phase} failed; inspect ${result.stderrPath} and ${path.join(output, `${phase}-exit.json`)}`);
      const report = JSON.parse(fs.readFileSync(path.join(output, `${phase}-report.json`), 'utf8'));
      assert.equal(report.passed, true, `${phase} checks did not pass`);
      assert.equal(report.pid, result.pid, `${phase} report must come from the spawned App process`);
      if (phase === 'prepare') assert.equal(fs.statSync(path.join(output, 'prepare.json')).isFile(), true);
      else {
        const prepared = JSON.parse(fs.readFileSync(path.join(output, 'prepare-exit.json'), 'utf8'));
        assert.ok(prepared.exited && !prepared.timedOut && prepared.code === 0, 'Prepare must exit naturally before verification');
        assert.notEqual(result.pid, prepared.pid, 'Verification requires a new Electron PID');
        assert.equal(report.modelRequests, 0);
        assert.equal(report.submittedTurns, 0);
      }
      console.log(`PASS ${phase}: Electron PID ${result.pid}, exit ${result.code}`);
    }
    assert.deepEqual(sourceHashes(), testedSources, 'Sources must stay unchanged during the complete restart run');
    passed = true;
  } catch (error) {
    failure = error;
    throw error;
  } finally {
    const filename = options.phases.length === 1 ? `${options.phases[0]}-runner.json` : 'results.json';
    fs.writeFileSync(path.join(output, filename), JSON.stringify({ passed, output, processes, attemptsPerPhase: 1, sourceHashes: testedSources, freshness, error: failure?.message }, null, 2), { flag: 'wx' });
  }
}

main().catch(error => { console.error(error.stack || error); process.exitCode = 1; });
