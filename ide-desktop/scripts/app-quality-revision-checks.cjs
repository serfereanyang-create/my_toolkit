'use strict';
require('./lib/probe-guard.cjs');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

module.exports = async function runQualityRevisionChecks(context) {
  const { evaluate, check, fixture } = context;
  const output = path.join(__dirname, '..', 'out', 'quality-revision-review');
  fs.mkdirSync(output, { recursive: true });
  const sourcePath = path.join(fixture, 'src', 'session.ts');
  const original = fs.readFileSync(sourcePath, 'utf8');
  const snapshot = () => evaluate('window.zcodeDesktop.quality.revision()');
  const observations = [];
  try {
    await check('REVISION Production preload and IPC return a stable content snapshot', async () => {
      const before = await snapshot();
      const repeated = await snapshot();
      assert.equal(before.available, true, before.error);
      assert.equal(repeated.label, before.label);
      assert.match(before.label, /^[a-f0-9]{64}$/);
      observations.push({ stage: 'initial', ...before });
    });
    await check('REVISION Same-size edits to an already modified file invalidate the real App snapshot', async () => {
      const before = await snapshot();
      const edited = original.replace('tokenVersion = 2', 'tokenVersion = 7');
      assert.notEqual(edited, original);
      assert.equal(Buffer.byteLength(edited), Buffer.byteLength(original));
      fs.writeFileSync(sourcePath, edited);
      const after = await snapshot();
      assert.equal(after.available, true, after.error);
      assert.equal(after.dirtyCount, before.dirtyCount);
      assert.notEqual(after.label, before.label);
      observations.push({ stage: 'same-count-edit', ...after });
    });
    await check('REVISION Restoring the original bytes restores the original content label', async () => {
      fs.writeFileSync(sourcePath, original);
      const restored = await snapshot();
      assert.equal(restored.available, true, restored.error);
      assert.equal(restored.label, observations[0].label);
      observations.push({ stage: 'restored', ...restored });
    });
  } finally {
    fs.writeFileSync(sourcePath, original);
    fs.writeFileSync(path.join(output, 'production-observations.json'), JSON.stringify(observations, null, 2));
  }
};
