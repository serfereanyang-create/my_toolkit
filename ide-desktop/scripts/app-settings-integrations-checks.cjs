'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

module.exports = async function appSettingsIntegrationsChecks(context) {
  const { evaluate, click, waitFor, check, ownedDirectory } = context;
  const project = ownedDirectory(`settings-integrations-${Date.now()}-${process.pid}`);
  fs.writeFileSync(path.join(project, 'package.json'), JSON.stringify({ name: 'settings-integration-fixture', scripts: { dev: 'node server.js' } }, null, 2));
  let environmentId;
  let connectionId;
  try {
    const environment = await evaluate(`window.zcodeDesktop.settingsIntegrations.environments.add(${JSON.stringify(project)})`);
    environmentId = environment.id;
    assert.equal(environment.kind, 'node');
    assert.equal(environment.packageManager, 'npm');
    assert.deepEqual(environment.scripts, ['dev']);

    const connection = await evaluate(`window.zcodeDesktop.settingsIntegrations.connections.add(${JSON.stringify({ label: 'App review local', host: '127.0.0.1', user: '', port: 1 })})`);
    connectionId = connection.id;
    assert.equal(connection.source, 'saved');

    await check('Settings environment page reads the production project registry', async () => {
      await click('.rail-item.rail-settings');
      await waitFor('Boolean(document.querySelector(".settings-view"))', 'settings view');
      await evaluate(`(() => { const item = [...document.querySelectorAll('.settings-nav-item')].find(node => node.textContent.trim() === '环境'); if (!item) throw new Error('环境导航不存在'); item.click(); })()`);
      await waitFor('document.querySelector(".settings-page-title")?.textContent.trim() === "环境"', 'environment settings page');
      await waitFor(`document.body.innerText.includes(${JSON.stringify('settings-integration-fixture')})`, 'registered project row');
      assert.equal(await evaluate(`document.body.innerText.includes(${JSON.stringify('Node.js 项目 · npm · dev')})`), true);
    });

    await check('Settings connections page reads and tests the production SSH registry', async () => {
      await evaluate(`(() => { const item = [...document.querySelectorAll('.settings-nav-item')].find(node => node.textContent.trim() === '连接'); if (!item) throw new Error('连接导航不存在'); item.click(); })()`);
      await waitFor('document.querySelector(".settings-page-title")?.textContent.trim() === "连接"', 'connections settings page');
      await waitFor(`document.body.innerText.includes(${JSON.stringify('App review local')})`, 'saved SSH row');
      const result = await evaluate(`window.zcodeDesktop.settingsIntegrations.connections.test(${JSON.stringify(connectionId)})`);
      assert.equal(typeof result.ok, 'boolean');
      assert.equal(typeof result.message, 'string');
    });

    await check('Settings registries survive a renderer reload and expose cleanup actions', async () => {
      const before = await evaluate('Promise.all([window.zcodeDesktop.settingsIntegrations.environments.list(), window.zcodeDesktop.settingsIntegrations.connections.list()])');
      assert.equal(before[0].entries.some((item) => item.id === environmentId), true);
      assert.equal(before[1].some((item) => item.id === connectionId), true);
      await context.reload();
      await waitFor('Boolean(document.querySelector(".rail"))', 'reloaded App');
      const after = await evaluate('Promise.all([window.zcodeDesktop.settingsIntegrations.environments.list(), window.zcodeDesktop.settingsIntegrations.connections.list()])');
      assert.equal(after[0].entries.some((item) => item.id === environmentId), true);
      assert.equal(after[1].some((item) => item.id === connectionId), true);
    });
  } finally {
    if (environmentId) await evaluate(`window.zcodeDesktop.settingsIntegrations.environments.remove(${JSON.stringify(environmentId)})`).catch(() => undefined);
    if (connectionId) await evaluate(`window.zcodeDesktop.settingsIntegrations.connections.remove(${JSON.stringify(connectionId)})`).catch(() => undefined);
    fs.rmSync(project, { recursive: true, force: true });
  }
};
