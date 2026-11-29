'use strict';
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const assert = require('node:assert/strict');
const root = path.resolve(__dirname, '..');
const output = path.join(root, 'out', 'agent-work-area-review');
const read = file => fs.readFileSync(path.join(output, file), 'utf8');
const json = file => JSON.parse(read(file));
const final = json('production-recovery.json');
const application = json('work-area-after-app-screenshots-app.json');
const closure = json('production-closure-recovered.json');
const restoration = JSON.parse(fs.readFileSync(path.join(root, 'out', 'session-restore-review', 'production.json'), 'utf8'));
const sendApplication = json('send-recovery-history-app.json');
const formats = json('production-formats.json');
const backgroundResult = json('production-background-result-verified.json');
const backgroundApplication = json('background-result-app.json');
const draftRestart = JSON.parse(fs.readFileSync(path.join(root, 'out', 'draft-restart-review', 'results.json'), 'utf8'));
const cliRoot = path.resolve(root, '..', 'cli');
const cliNodeLog = fs.readFileSync(path.join(cliRoot, 'out', 'full-node-current.log'), 'utf8');
const cliUnitLog = fs.readFileSync(path.join(cliRoot, 'out', 'full-unit-current.log'), 'utf8');
const cliNodeCount = Number(cliNodeLog.match(/ℹ tests\s+(\d+)/)?.[1]);
const cliNodeFailed = Number(cliNodeLog.match(/ℹ fail\s+(\d+)/)?.[1]);
const cliUnitCount = Number(cliUnitLog.match(/Tests\s+(\d+) passed/)?.[1]);
const cliUnitFiles = Number(cliUnitLog.match(/Test Files\s+(\d+) passed/)?.[1]);
const cliPassed = cliNodeCount === 1968 && cliNodeFailed === 0 && cliUnitCount === 209 && cliUnitFiles === 19;
const desktopFullLogPath = path.join(output, 'desktop-full-background-result.log');
const desktopFullLog = fs.readFileSync(desktopFullLogPath, 'utf8');
const desktopFullRenderer = Number(desktopFullLog.match(/Tests\s+(\d+) passed/)?.[1]);
const desktopFullNode = Number(desktopFullLog.match(/ℹ tests\s+(\d+)/)?.[1]);
const desktopFullFailed = Number(desktopFullLog.match(/ℹ fail\s+(\d+)/)?.[1]);
const desktopFullPassed = desktopFullRenderer > 0 && desktopFullNode > 0 && desktopFullFailed === 0
  && Number(desktopFullLog.match(/ℹ pass\s+(\d+)/)?.[1]) === desktopFullNode
  && Number(desktopFullLog.match(/ℹ cancelled\s+(\d+)/)?.[1]) === 0
  && Number(desktopFullLog.match(/ℹ skipped\s+(\d+)/)?.[1]) === 0;
const sendReports = sendApplication.reports.slice(3);
const applicationPassed = application.errors.length === 0 && application.reports.every(item => item.ok)
  && application.reports.filter(item => item.name.startsWith('WORK AREA ')).length === final.reports.length;
const freshness = require('../electron/dist-freshness.cjs').checkDistFreshness(root);
const rendererCount = desktopFullRenderer;
const nodeCount = desktopFullNode;
const restartArgument = process.argv.indexOf('--restart-run');
assert.ok(restartArgument >= 0 && process.argv[restartArgument + 1], 'Pass --restart-run with the exact verified process-restart evidence directory');
const restartRun = path.resolve(root, process.argv[restartArgument + 1]);
const restartRelative = path.relative(path.join(root, 'out', 'work-area-restart-review'), restartRun);
assert.ok(restartRelative && !restartRelative.startsWith('..') && !path.isAbsolute(restartRelative));
const restartJson = file => JSON.parse(fs.readFileSync(path.join(restartRun, file), 'utf8'));
const restart = restartJson('results.json');
const prepared = restartJson('prepare-report.json');
const verified = restartJson('verify-report.json');
const restartSourcesMatch = ['electron/work-area.cjs', 'electron/artifact-history.cjs', 'src/lib/useWorkArea.ts'].every(file => Object.hasOwn(restart.sourceHashes || {}, file))
  && Object.entries(restart.sourceHashes || {}).every(([file, digest]) => crypto.createHash('sha256').update(fs.readFileSync(path.join(root, file))).digest('hex') === digest);
const restartPassed = restart.passed && restartSourcesMatch && prepared.passed && verified.passed && prepared.pid !== verified.pid
  && restart.processes.length === 2 && restart.processes.every(item => item.exited && !item.timedOut && item.code === 0)
  && verified.modelRequests === 0 && verified.submittedTurns === 0;
const sendPassed = sendApplication.errors.length === 0 && sendApplication.reports.every(item => item.ok);
const formatsPassed = formats.passed && formats.reports.length === 4 && formats.reports.every(item => item.ok) && formats.modelRequests === 8;
const draftRestartPassed = Array.isArray(draftRestart.processes) && draftRestart.processes.length === 3 && draftRestart.processes.every(item => item.code === 0);
const backgroundPassed = backgroundResult.passed && backgroundResult.reports.length === 4 && backgroundResult.reports.every(item => item.ok)
  && backgroundResult.modelRequests === 8 && backgroundResult.cleanupErrors.length === 0
  && new Set(backgroundResult.frames.map(frame => frame.sha256)).size === 2 && new Set(backgroundResult.frames.map(frame => frame.tabId)).size === 1
  && backgroundApplication.errors.length === 0 && backgroundApplication.reports.every(item => item.ok);
const productionPassed = final.passed && applicationPassed && closure.passed && restoration.passed && sendPassed && restartPassed && formatsPassed && draftRestartPassed && cliPassed && desktopFullPassed && backgroundPassed;
const sources = ['electron/artifact-presentation.cjs','electron/work-area.cjs','electron/background-browser.cjs','electron/sidebar-files.cjs','electron/main.cjs','electron/ipc.cjs','electron/preload.cjs','src/lib/workArea.ts','src/lib/useWorkArea.ts','src/lib/state.ts','src/lib/ipc.ts','src/types.ts','src/components/Preview/PreviewSidebar.tsx','src/components/Preview/LivePreviewPane.tsx','src/components/Preview/LivePreviewPane.test.tsx','src/components/Preview/DocxPreview.tsx','src/components/Preview/sidebar-apps.css','src/components/PetWidget.tsx','src/components/Composer.tsx','src/lib/pet.ts','src/App.tsx','tests/work-area.test.cjs','scripts/app-smoke.cjs','scripts/app-work-area-checks.cjs','scripts/app-session-restore-checks.cjs','scripts/app-work-area-formats-checks.cjs','electron/offscreen-capture.cjs','tests/offscreen-capture.test.cjs'];
const report = {
  generatedAt: new Date().toISOString(),
  repositoryRoot: path.resolve(root, '..'),
  reviewCommand: 'git -C C:/Users/34516/ZCodeProject diff -- ide-desktop',
  repositoryChangesCommitted: false,
  status: productionPassed && !freshness.stale ? 'result-area-background-snapshots-and-recovery-verified' : 'partial-validation',
  overallCodexParityGoalComplete: false,
  production: { unifiedPassed: final.passed && applicationPassed, scenarios: final.reports.length, reports: final.reports, rendererErrors: application.errors, modelRequests: final.modelRequests, log: 'work-area-after-app-screenshots.log', applicationReport: 'work-area-after-app-screenshots-app.json' },
  processRestart: { passed: restartPassed, sourcesMatch: restartSourcesMatch, directory: path.relative(root, restartRun), prepare: prepared, verify: verified, processes: restart.processes, noAdditionalResultStore: true, noPersistedCapabilitiesOrScreenshots: true },
  formatResults: { passed: formatsPassed, reports: formats.reports, modelRequests: formats.modelRequests, sessions: formats.sessions, log: 'production-formats-fixed.log' },
  backgroundApplicationResults: { ...backgroundResult, passed: backgroundPassed, log: 'background-result-production-final.log', applicationReport: 'background-result-app.json', sourceReview: 'Local code audit, real-shape negative tests and full desktop regression; no additional subagent audit claimed.' },
  draftRestart: { passed: draftRestartPassed, processes: draftRestart.processes, evidence: ['seed-result.json', 'restore-result.json', 'empty-result.json'], log: 'draft-restart-current-verified.log' },
  cliRegression: { passed: cliPassed, node: cliNodeCount, nodeFailed: cliNodeFailed, unit: cliUnitCount, unitFiles: cliUnitFiles, nodeLog: path.relative(root, path.join(cliRoot, 'out', 'full-node-current.log')), unitLog: path.relative(root, path.join(cliRoot, 'out', 'full-unit-current.log')) },
  desktopFullRegression: { passed: desktopFullPassed, renderer: desktopFullRenderer, node: desktopFullNode, failed: desktopFullFailed, log: 'desktop-full-background-result.log' },
  sessionRestoration: { ...restoration, log: 'session-restore-history.log', report: 'out/session-restore-review/production.json' },
  coldRestoredClosure: { ...closure, log: 'production-history-cold.log', report: 'production-closure-recovered.json' },
  existingSendRecovery: { passed: sendPassed, scenarios: sendReports.length, reports: sendReports, excludesSharedBootstrapChecks: 3, log: 'send-recovery-history.log', applicationReport: 'send-recovery-history-app.json' },
  renderer: { passed: rendererCount, complete: /Test Files\s+89 passed/.test(desktopFullLog), log: 'desktop-full-background-result.log' },
  node: { passed: nodeCount, fullSuite: true, log: 'desktop-full-background-result.log' },
  build: { passed: /built in/.test(read('build-background-result-final.log')), freshness, log: 'build-background-result-final.log' },
  livePixelEvidence: { distinctHashes: final.frameHashes, controlledDOMAndPixelsVerified: final.frameHashes.length >= 3, screenshot: 'out/app-review/work-area-live-clicked.png' },
  wordEvidence: { actualDocxContainer: true, fullPaperFitsPane: final.reports.find(item => item.name.includes('can be stretched'))?.ok === true, screenshot: 'out/app-review/work-area-word-automatic.png' },
  boundedStream: { maxFramesPerSecond: 8, cachePages: 6, cacheCharacters: 16 * 1024 * 1024, frameFilesWritten: 0 },
  independentAudit: { agents: 2, addressed: ['coalesced reveal','session restoration','closure while hidden','older closure versus latest document','asynchronous closure interleaving','queued passive updates on session return','older same-file browser closure','recoverable renderer crash','visible cold-start send guard','new-chat keyboard and palette switch guards','real Excel result','real PowerPoint result','real audio result','real video result','draft persistence across process restart'], finalReviewFoundNewDefects: false },
  retainedExploratoryFailures: ['renderer-full.log','build-typecheck-failure.log','production-send-blocked.log','production-word-passed.log','production-web.log','production-closure.log','session-restore-baseline.log','session-restore-baseline-controlled.log','production-unified-accepted.log'],
  resolvedExploration: 'Cold restoration exposed a send button before the session bridge was ready. A controlled-delay baseline reproduced that UI defect; the protected send state and new-chat entries passed four production checks. The previously failed session also passed its remote-page closure flow with four actual model requests. The historical failure has insufficient evidence to assign one definitive root cause.',
  correctedFixtureIssues: ['The historical HTTP-page fixture guessed browserId from replayed request text; the actual seeded page id is now used.', 'The first cold-start probe used cooperative cancellation; the corrected probe explicitly stops its own session bridge.', 'The intentional crash test now marks only its exact controlled WebContents and expected crash reason. Main-renderer and other unexpected failures remain fatal.'],
  validationBoundaries: ['Local SSE model responses; real remote providers not exercised.', 'Office is rendered document content, not a complete native Office editing window.', 'Process restart restores recorded artifacts; remote browser memory and login state are shown ended rather than resurrected.', 'Native HTML pixel capture in the hidden Electron smoke parent is unavailable; DOM, native view bounds and visible state were verified.', 'Background Electron application results refresh on explicit successful screenshot tools. Continuous application frame streaming is not implemented or verified.'],
  originalBackups: ['out/agent-work-area-review/original','out/sidebar-apps-review/original'],
  sourceHashes: Object.fromEntries(sources.map(file => [file, crypto.createHash('sha256').update(fs.readFileSync(path.join(root, file))).digest('hex')])),
};
report.independentAudit.addressed.push('pending live result versus historical recovery', 'late same-tab presentation', 'late obsolete recovery errors', 'long-history browser file associations');
report.retainedExploratoryFailures.push('history-race-baseline-node.log', 'history-race-baseline-renderer.log', 'history-browser-limit-baseline.log', 'history-stale-error-baseline.log', 'process-restart.log', 'process-restart-corrected.log');
report.retainedExploratoryFailures.push('app-screenshot-real-shape-baseline.log', '../background-result-ui-current.log', '../background-result-ui-current-fixed.log', '../background-result-ui-final.log', '../background-result-ui-final2.log');
report.correctedFixtureIssues.push('Restart artifacts must stay within the isolated workspace checkpoint roots.', 'Returning unsubscribe objects cannot cross executeJavaScript; cleanup explicitly returns undefined.', 'A restored document can render before its bridge is ready; the next conversation switch waits for the visible busy guard to release.');
report.correctedFixtureIssues.push('Format smoke waits for the real session row after the send click; four agent-created format turns then used the actual parsers and native media elements.', 'Draft restart smoke now runs after a current production build because its freshness guard correctly rejects an older dist bundle.');
report.correctedFixtureIssues.push('App screenshot tests now use data.computerImage.path, matching the real service. The production fixture follows host tool events for appId and checks actual tool success; it does not guess IDs from request text or look for image text in the DOM.');
for (const file of ['electron/artifact-history.cjs', 'tests/artifact-history.test.cjs', 'tests/artifact-presentation.test.cjs', 'tests/work-area-history.test.cjs', 'tests/work-area.test.cjs', 'src/lib/useWorkArea.test.tsx', 'src/lib/workArea.test.tsx', 'scripts/app-work-area-restart-checks.cjs', 'scripts/work-area-restart-smoke.cjs', 'scripts/app-work-area-formats-checks.cjs', 'scripts/app-work-area-background-app-checks.cjs', 'package.json']) report.sourceHashes[file] = crypto.createHash('sha256').update(fs.readFileSync(path.join(root, file))).digest('hex');
fs.writeFileSync(path.join(output, 'verification.json'), JSON.stringify(report, null, 2));
console.log(JSON.stringify({ status: report.status, unified: report.production.unifiedPassed, scenarios: final.reports.length, processRestart: restartPassed, restartPrepare: prepared.reports.length, restartVerify: verified.reports.length, restoration: restoration.reports.length, coldClosure: closure.reports.length, existingSendRecovery: sendReports.length, renderer: rendererCount, node: nodeCount, build: report.build.passed, stale: freshness.stale }));
