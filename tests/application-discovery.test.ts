import assert from 'node:assert/strict';
import { test } from 'node:test';
import { applicationDiscoveryGateMessage } from '../src/agent/agent.js';
import { createDefaultToolRegistry } from '../src/tools/index.js';
import { formatApplicationDiscovery, parseApplicationDiscoveryPayload, type ApplicationDiscoveryPayload } from '../src/tools/applicationDiscovery.js';
import { nextStepHint, planToolStrategy } from '../src/agent/toolStrategy.js';

test('application discovery parses local evidence and selects a control route', () => {
  const payload = parseApplicationDiscoveryPayload(JSON.stringify({
    target: 'DemoApp',
    platform: 'win32',
    processes: [{ pid: 123, name: 'DemoApp', title: 'DemoApp - Main', path: 'C:/Apps/DemoApp.exe' }],
    commands: [],
  }), 'fallback');
  assert.equal(payload.target, 'DemoApp');
  assert.equal(payload.localEvidence, true);
  assert.equal(payload.hasWindow, true);
  assert.equal(payload.researchRequired, false);
  assert.match(formatApplicationDiscovery(payload), /computer_list_windows/);
});

test('application discovery marks a missing target for official web research', () => {
  const payload = parseApplicationDiscoveryPayload('{"target":"UnknownThing","processes":[],"commands":[]}', 'fallback');
  assert.equal(payload.target, 'UnknownThing');
  assert.equal(payload.localEvidence, false);
  assert.equal(payload.researchRequired, true);
  assert.match(formatApplicationDiscovery(payload), /web_search/);
});

test('application discovery accepts installed-app evidence beyond live processes', () => {
  const payload = parseApplicationDiscoveryPayload(JSON.stringify({
    target: 'LocalElectronApp',
    platform: 'win32',
    processes: [],
    commands: [],
    shortcuts: [{ name: 'LocalElectronApp', path: 'C:/Start Menu/LocalElectronApp.lnk', targetPath: 'C:/Apps/LocalElectronApp.exe' }],
    registryApps: [{ name: 'LocalElectronApp.exe', path: 'C:/Apps/LocalElectronApp.exe', source: 'HKCU App Paths' }],
    candidateExecutables: [{ path: 'C:/Apps/LocalElectronApp.exe', source: 'C:/Program Files' }],
    projectEntries: [{ root: 'C:/Apps/LocalElectronApp', packageJson: 'C:/Apps/LocalElectronApp/package.json', entry: 'main.js', kind: 'electron' }],
  }), 'fallback');
  assert.equal(payload.localEvidence, true);
  assert.equal(payload.researchRequired, false);
  assert.equal(payload.projectEntries[0]?.kind, 'electron');
  assert.match(formatApplicationDiscovery(payload), /shortcuts:/);
  assert.match(formatApplicationDiscovery(payload), /project entries:/);
});

test('discover_application is registered as a read-only built-in', () => {
  const tool = createDefaultToolRegistry().get('discover_application');
  assert.ok(tool);
  assert.equal(tool?.risk, 'read');
  assert.match(tool?.description ?? '', /processes/i);
});

test('discover_application returns quick local evidence without the installed-app deep scan', async () => {
  if (process.platform !== 'win32') return;
  const tool = createDefaultToolRegistry().get('discover_application');
  assert.ok(tool);
  const result = await Promise.race([
    tool.execute({ target: 'node' }, { workspaceRoot: process.cwd(), approval: 'auto', locale: 'en' }),
    new Promise<never>((_, reject) => setTimeout(() => reject(new Error('discover_application quick path timed out')), 8_000)),
  ]);
  assert.equal(result.ok, true, result.output);
  const data = result.data as ApplicationDiscoveryPayload;
  assert.equal(data.localEvidence, true);
  assert.ok(data.commands.length >= 1 || data.processes.length >= 1);
});

test('software-control strategy requires discovery before control and keeps web research available', () => {
  const strategy = planToolStrategy({ prompt: '打开一个我不熟悉的软件并点击设置', recentTools: [], workspaceRoot: process.cwd() });
  assert.equal(strategy.intent, 'software_control');
  assert.equal(strategy.recommendedTools[0], 'discover_application');
  assert.ok(strategy.recommendedTools.includes('web_search'));
  assert.match(nextStepHint('discover_application', '[DISCOVER] localEvidence=none; researchRequired=yes', 80) ?? '', /web_search/);
});

test('software-control gate blocks direct actions before discovery', () => {
  const message = applicationDiscoveryGateMessage('computer_click', {
    active: true,
    controlTool: true,
    currentTurnDiscovered: false,
    researchInCurrentTurn: false,
  });
  assert.match(message ?? '', /discover_application/);
});

test('failed persisted discovery cannot authorize a control action', () => {
  const message = applicationDiscoveryGateMessage('computer_type', {
    active: true,
    controlTool: true,
    currentTurnDiscovered: false,
    researchInCurrentTurn: false,
    persisted: {
      target: 'UnknownApp',
      phase: 'failed',
      routes: [],
      evidence: [],
      updatedAt: new Date(0).toISOString(),
    },
    actionTarget: 'UnknownApp',
  });
  assert.match(message ?? '', /gated until local software discovery/);
});

test('research-required discovery stays gated until this turn has research evidence', () => {
  const state = {
    active: true,
    controlTool: true,
    currentTurnDiscovered: true,
    researchInCurrentTurn: false,
    persisted: {
      target: 'UnknownApp',
      phase: 'research_required' as const,
      routes: ['no local evidence'],
      evidence: [],
      updatedAt: new Date(0).toISOString(),
    },
    actionTarget: 'UnknownApp',
  };
  assert.match(applicationDiscoveryGateMessage('computer_open', state) ?? '', /web_search and fetch_url/);
  assert.equal(applicationDiscoveryGateMessage('computer_open', { ...state, researchInCurrentTurn: true }), undefined);
});
