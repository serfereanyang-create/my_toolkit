'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const sharp = require('sharp');
const { BackgroundAppService } = require('../electron/background-app.cjs');
const root = path.resolve(__dirname, '..');
const output = path.join(root, 'out', 'background-frame-review');
const service = new BackgroundAppService({ executable: require('electron') });
const reports = [];
let appId;
const call = (operation, input = {}) => service.execute({ sessionId: 'frame-review', workspaceRoot: output, tool: `background_app_${operation}`, input: { ...(appId ? { appId } : {}), ...input } });

async function checkFrame(label, rgb, coordinates = { x: 16, y: 300 }) {
  const result = await call('screenshot');
  assert.equal(result.ok, true, result.output);
  const png = Buffer.from(result.data.computerImage.data, 'base64');
  const { data, info } = await sharp(png).removeAlpha().raw().toBuffer({ resolveWithObject: true });
  const scaleX = info.width / result.data.viewport.width;
  const scaleY = info.height / result.data.viewport.height;
  const offset = (Math.floor(coordinates.y * scaleY) * info.width + Math.floor(coordinates.x * scaleX)) * 3;
  const actual = [...data.subarray(offset, offset + 3)];
  assert.ok(actual.every((channel, index) => Math.abs(channel - rgb[index]) < 8), `${label}: actual=${actual} expected=${rgb}`);
  assert.ok(result.data.windows.every(window => !window.visible && !window.focused));
  assert.deepEqual(await fs.readFile(path.join(output, result.data.computerImage.path)), png);
  reports.push({ label, rgb, actual, screenshotPath: result.data.computerImage.path });
  console.log(`PASS APP FRAME ${label}: ${actual}`);
}

async function main() {
  const fixture = path.join(output, 'fixture');
  await fs.mkdir(fixture, { recursive: true });
  for (const name of ['frame-main.cjs', 'frame-page.html']) await fs.copyFile(path.join(root, 'tests', 'fixtures', 'background-app', name), path.join(fixture, name));
  await fs.writeFile(path.join(fixture, 'package.json'), JSON.stringify({ name: 'background-frame-fixture', main: 'frame-main.cjs' }));
  const opened = await call('open', { path: 'fixture', width: 640, height: 480 });
  assert.equal(opened.ok, true, opened.output);
  appId = opened.data.appId;
  const colors = { red: [190,20,35], green: [30,160,70], blue: [25,70,195] };
  for (const [index, color] of ['green','blue','red','blue','green','red'].entries()) {
    const clicked = await call('click', { selector: `#${color}` });
    assert.equal(clicked.ok, true, clicked.output);
    await checkFrame(`${index}-${color}`, colors[color]);
  }
  assert.equal((await call('click', { selector: '#show' })).ok, true);
  const inspected = await call('inspect');
  assert.equal(inspected.ok, true, inspected.output);
  const pending = await call('screenshot');
  assert.equal(pending.ok, true, pending.output);
  await fs.writeFile(path.join(output, 'overlay-pending.png'), Buffer.from(pending.data.computerImage.data, 'base64'));
  assert.equal((await call('click', { selector: '#fail' })).ok, true);
  const failed = await call('screenshot');
  assert.equal(failed.ok, true, failed.output);
  const pixels = await sharp(Buffer.from(failed.data.computerImage.data, 'base64')).removeAlpha().raw().toBuffer();
  let redPixels = 0;
  for (let offset = 0; offset < pixels.length; offset += 3) if (Math.abs(pixels[offset]-180)<8 && Math.abs(pixels[offset+1]-35)<8 && Math.abs(pixels[offset+2]-35)<8) redPixels += 1;
  assert.ok(redPixels > 20, `The error text must be present in screenshot, matched ${redPixels} pixels`);
  await fs.writeFile(path.join(output, 'overlay-failed.png'), Buffer.from(failed.data.computerImage.data, 'base64'));
  reports.push({ label: 'backdrop-filter error state', redPixels });
  console.log(`PASS APP FRAME overlay error text: ${redPixels} pixels`);
}
main().catch(error => { console.error(error.stack || error); reports.push({ ok: false, error: error.stack }); process.exitCode = 1; }).finally(async () => {
  await service.dispose();
  await fs.mkdir(output, { recursive: true });
  await fs.writeFile(path.join(output, 'results.json'), JSON.stringify({ reports }, null, 2));
});
