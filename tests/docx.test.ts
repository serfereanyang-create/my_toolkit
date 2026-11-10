import assert from 'node:assert/strict';
import { access, mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createDefaultToolRegistry } from '../src/tools/index.js';

test('create_docx creates a real Word document at the approved absolute path', async () => {
  const workspace = await mkdtemp(join(tmpdir(), 'aicode-docx-test-'));
  const registry = createDefaultToolRegistry();
  const target = join(workspace, 'report.docx');
  try {
    const result = await registry.execute(
    'create_docx',
    { path: target, title: 'AICODE DOCX TEST', body: 'Created by create_docx.' },
    { workspaceRoot: workspace, approval: 'auto' },
  );

  assert.equal(result.ok, true);
  await access(target);
  const header = await readFile(target);
  assert.equal(header.subarray(0, 2).toString('utf8'), 'PK');

  } finally {
    await rm(workspace, { recursive: true, force: true });
  }
});
