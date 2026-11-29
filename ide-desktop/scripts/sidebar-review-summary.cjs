'use strict';
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const root = path.resolve(__dirname, '..');
const output = path.join(root, 'out', 'sidebar-apps-review');
const read = name => fs.readFileSync(path.join(output, name), 'utf8');
const partial = JSON.parse(read('production.json'));
const grid = JSON.parse(read('production-grid.json'));
const recovery = JSON.parse(read('production-recovery.json'));
const retry = JSON.parse(read('production-retry.json'));
const observed = [...partial.reports.filter(report => report.ok), ...grid.reports];
const full = read('full-tests.log');
const sources = ['electron/sidebar-files.cjs','electron/preview-service.cjs','electron/preview-protocol.cjs','electron/preview-policy.cjs','electron/document-preview.cjs','electron/ipc.cjs','electron/preload.cjs','src/lib/sidebarApps.ts','src/lib/nativePaneBridge.ts','src/components/Preview/SidebarLauncher.tsx','src/components/Preview/NativePreviewPane.tsx','src/components/Preview/MediaPreview.tsx','src/components/Preview/PreviewSidebar.tsx','src/components/Preview/RuntimeStatus.tsx','src/components/Preview/sidebar-apps.css','src/App.tsx','src/types.ts','src/lib/ipc.ts','vite.config.ts'];
const report = {
  generatedAt: new Date().toISOString(),
  status: 'partial-validation',
  productionFunctionalScenarios: { passed: observed.filter(item => item.ok).length, expected: 8, acrossMultipleRuns: true, reports: observed },
  auditedRecoveryScenarios: { passed: [...recovery.reports.filter(item => item.ok), ...retry.reports].filter(item => item.ok).length, expected: 3, acrossMultipleRuns: true, nativeFailureInjectedOnlyForRetryCase: true },
  independentAudit: { workers: 2, fileAndMedia: 'no blocking finding', nativePanes: 'three concrete findings fixed; scoped follow-up reported no unresolved regression' },
  focusedNode: { passed: Number(read('focused-node.log').match(/pass (\d+)/)?.[1]), log: 'focused-node.log' },
  focusedRenderer: { passed: Number(read('focused-renderer.log').match(/Tests\s+(\d+) passed/)?.[1]), log: 'focused-renderer.log' },
  productionRuntimeRegression: { passed: (read('runtime-regression.log').match(/PASS RUNTIME /g) || []).length, log: 'runtime-regression.log' },
  productionBuild: { passed: /built in/.test(read('build-final.log')), log: 'build-final.log' },
  fullRegression: { complete: false, frontendPassedBeforeFinalLifecycleFixes: Number(full.match(/Tests\s+(\d+) passed/)?.[1]), observedFailures: full.split(/\r?\n/).filter(line => line.startsWith('✖')), stopped: 'coding-e2e.test.cjs stalled; only the identified runner tree was terminated; no blanket retry', log: 'full-tests.log' },
  limitations: ['Native child-window pixel capture is unverified: capturePage returned an empty image and bounded CDP capture timed out; failed logs retained.', 'Office is an embedded read-only renderer plus system-open handoff, not the complete native Office editor.', 'Actual local Office launch/editing, remote-site login, DRM and every media codec are not verified.', 'Office/media production scenarios and grid/cleanup scenarios were verified in separate runs; latest URL normalization and file-open target fixes additionally have focused tests.'],
  snapshots: ['out/app-review/sidebar-apps-launcher.png','out/app-review/sidebar-apps-word.png','out/app-review/sidebar-apps-powerpoint.png','out/app-review/sidebar-apps-video.png','out/app-review/sidebar-apps-browser.png','out/app-review/sidebar-apps-grid.png'],
  originals: 'out/sidebar-apps-review/original',
  sourceHashes: Object.fromEntries(sources.map(source => [source, crypto.createHash('sha256').update(fs.readFileSync(path.join(root, source))).digest('hex')])),
};
fs.writeFileSync(path.join(output, 'verification.json'), JSON.stringify(report, null, 2));
console.log(JSON.stringify({ status: report.status, productionFunctions: report.productionFunctionalScenarios.passed, auditedRecovery: report.auditedRecoveryScenarios.passed, node: report.focusedNode.passed, renderer: report.focusedRenderer.passed, runtime: report.productionRuntimeRegression.passed, build: report.productionBuild.passed }));
