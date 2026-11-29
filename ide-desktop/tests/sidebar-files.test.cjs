'use strict';
const assert = require('node:assert/strict');
const { test } = require('node:test');
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const { createSidebarFileService } = require('../electron/sidebar-files.cjs');
const { createDocumentPreviewService } = require('../electron/document-preview.cjs');
const { assertInsideRoot } = require('../electron/preview-policy.cjs');

async function fixture(action) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'sidebar-files-'));
  const workspace = path.join(root, 'workspace');
  await fs.mkdir(workspace);
  const file = path.join(root, '中文 #1.docx');
  await fs.writeFile(file, 'document bytes');
  let currentRoot = workspace;
  const tokens = new Map();
  const opened = [];
  const previewService = { registerToken: (token, entry) => tokens.set(token, entry), getTokenEntry: token => tokens.get(token) };
  const service = createSidebarFileService({ workspaceRoot: () => currentRoot, previewService, showOpenDialog: async () => ({ canceled: false, filePaths: [file] }), openPath: async value => { opened.push(value); return ''; }, openExternal: async value => opened.push(value) });
  try { await action({ root, workspace, file, tokens, opened, service, setRoot: value => { currentRoot = value; } }); }
  finally { await fs.rm(root, { recursive: true, force: true }); }
}

test('chosen Office file outside project has an exact grant and can be read and opened', () => fixture(async ({ service, tokens, workspace, file, opened }) => {
  const result = await service.pick('word');
  assert.equal(result.files.length, 1);
  const descriptor = result.files[0];
  assert.equal(descriptor.source, 'picked');
  assert.equal(descriptor.absolutePath, await fs.realpath(file));
  assert.equal(tokens.get(descriptor.token).workspaceRoot, workspace);
  const documents = createDocumentPreviewService({ workspaceRoot: () => workspace, selectedEntry: service.selectedEntry, validateToken: (token, expected) => { const entry = tokens.get(token); return entry && Object.entries(expected).every(([key, value]) => entry[key] === value); }, assertInsideRoot, resolveAbsolutePath: async () => { throw new Error('must use chosen file'); } });
  assert.equal((await documents.read('docx', descriptor.relativePath, descriptor.token)).ok, true);
  assert.equal((await service.open(file)).ok, true);
  assert.deepEqual(opened, [await fs.realpath(file)]);
}));

test('a chosen token cannot read a neighboring document', () => fixture(async ({ service }) => {
  const descriptor = (await service.pick('word')).files[0];
  assert.throws(() => service.selectedEntry(descriptor.token, 'neighbor.docx'), /不匹配/);
}));

test('workspace switches and revoked tokens invalidate selected files', () => fixture(async ({ service, tokens, file, setRoot, root }) => {
  await service.pick('word');
  tokens.clear();
  assert.equal((await service.open(file)).ok, false);
  await service.pick('word');
  const nextWorkspace = path.join(root, 'other-workspace');
  await fs.mkdir(nextWorkspace);
  setRoot(nextWorkspace);
  assert.equal((await service.open(file)).ok, false);
}));

test('unknown category and unselected external file fail without opening anything', () => fixture(async ({ service, file, opened }) => {
  assert.match((await service.pick('secret')).error, /不支持/);
  assert.equal((await service.open(file)).ok, false);
  assert.deepEqual(opened, []);
}));

test('HTTP links open externally, executable and credential URL paths are refused', () => fixture(async ({ service, opened, workspace }) => {
  assert.equal((await service.open('https://example.com/test')).ok, true);
  assert.equal((await service.open('https://name:password@example.com')).ok, false);
  const executable = path.join(workspace, 'unsafe.exe');
  await fs.writeFile(executable, 'not executable');
  assert.equal((await service.open(executable)).ok, false);
  assert.deepEqual(opened, ['https://example.com/test']);
}));
