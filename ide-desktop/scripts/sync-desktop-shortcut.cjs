'use strict';
const path = require('node:path');
const { spawnSync } = require('node:child_process');

if (process.platform !== 'win32') {
  console.log('[shortcut] Desktop shortcut synchronization applies to Windows; skipped.');
  process.exit(0);
}
if (process.argv.slice(2).some(argument => argument !== '--check')) {
  console.error('Usage: node scripts/sync-desktop-shortcut.cjs [--check]');
  process.exit(1);
}
const powershell = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
const args = ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-WindowStyle', 'Hidden', '-File', path.join(__dirname, 'sync-desktop-shortcut.ps1')];
if (process.argv.includes('--check')) args.push('-InspectOnly');
const result = spawnSync(powershell, args, { cwd: path.resolve(__dirname, '..'), windowsHide: true, encoding: 'utf8' });
if (result.stdout) process.stdout.write(result.stdout);
if (result.stderr) process.stderr.write(result.stderr);
if (result.error) console.error('[shortcut] ' + result.error.message);
process.exit(result.status ?? 1);
