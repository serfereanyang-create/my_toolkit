'use strict';

const assert = require('node:assert/strict');
const http = require('node:http');

module.exports = async function appModelSettingsChecks(context) {
  const { evaluate, click, waitFor, check, reload, sendKey, insertText, capture } = context;
  const providerId = `app-review-model-${process.pid}`;
  let requests = 0;
  let receivedApiKey = '';
  let receivedModel = '';
  let server;

  server = http.createServer((request, response) => {
    if (request.method !== 'POST' || request.url !== '/v1/chat/completions') {
      response.writeHead(404, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ error: 'not found' }));
      return;
    }
    let body = '';
    request.setEncoding('utf8');
    request.on('data', (chunk) => { body += chunk; });
    request.on('end', () => {
      requests += 1;
      receivedApiKey = request.headers.authorization || '';
      try { receivedModel = JSON.parse(body).model || ''; } catch { receivedModel = ''; }
      if (receivedApiKey !== 'Bearer app-review-key') {
        response.writeHead(401, { 'content-type': 'application/json' });
        response.end(JSON.stringify({ error: { message: 'fixture key rejected' } }));
        return;
      }
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ choices: [{ message: { content: '模型设置回归响应' } }] }));
    });
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const address = server.address();
  assert.ok(address && typeof address === 'object' && address.port, 'local model fixture did not bind');
  const baseUrl = `http://127.0.0.1:${address.port}/v1`;

  const originalSettings = await evaluate('window.zcodeDesktop.settings.get()');
  const fixtureProvider = {
    id: providerId,
    type: 'custom',
    vendor: 'custom',
    label: '模型回归供应商',
    model: 'fixture-model',
    baseUrl,
    apiFormat: 'openai-chat',
    models: [
      { id: 'fixture-model', contextWindow: 128000, inputPricePerM: 0.1, outputPricePerM: 0.4 },
      { id: 'fixture-other-model', contextWindow: 64000 },
    ],
  };

  try {
    await evaluate(`window.zcodeDesktop.settings.set(${JSON.stringify({
      ...originalSettings,
      activeProviderId: 'mock',
      providers: [...originalSettings.providers.filter((provider) => provider.id !== providerId), fixtureProvider],
    })})`);
    await evaluate(`window.zcodeDesktop.secrets.setApiKey(${JSON.stringify(providerId)}, 'app-review-key')`);
    await reload();
    await waitFor('Boolean(document.querySelector(".rail"))', 'reloaded App before model settings');

    async function openModelPage() {
      if (!await evaluate('Boolean(document.querySelector(".settings-view"))')) {
        await click('.rail-item.rail-settings');
        await waitFor('Boolean(document.querySelector(".settings-view"))', 'settings view');
      }
      const found = await evaluate(`(() => {
        const item = [...document.querySelectorAll('.settings-nav-item')].find((node) => node.textContent.trim() === '模型');
        if (!item) return false;
        item.click();
        return true;
      })()`);
      assert.equal(found, true, '模型导航不存在');
      await waitFor('document.querySelector(".settings-page-title")?.textContent.trim() === "模型设置"', 'model settings page');
      await waitFor(`document.body.innerText.includes(${JSON.stringify('模型回归供应商')})`, 'fixture provider row');
      await evaluate(`([...document.querySelectorAll('.model-provider-item')].find(node => node.textContent.includes('模型回归供应商'))).click()`);
      await waitFor('document.querySelector(".model-row-name")?.textContent === "fixture-model"', 'selected fixture provider');
    }

    await openModelPage();

    await check('Model settings edits a provider through the real settings IPC', async () => {
      const input = 'input[aria-label="供应商名称"]';
      assert.equal(await evaluate(`Boolean(document.querySelector(${JSON.stringify(input)}))`), true);
      await click(input);
      const keyEvent = { code: 'KeyA', key: 'A', windowsVirtualKeyCode: 65, modifiers: 2 };
      await sendKey({ type: 'keyDown', ...keyEvent });
      await sendKey({ type: 'keyUp', ...keyEvent });
      await insertText('模型回归供应商已保存');
      await sendKey({ type: 'keyDown', code: 'Tab', key: 'Tab', windowsVirtualKeyCode: 9 });
      await sendKey({ type: 'keyUp', code: 'Tab', key: 'Tab', windowsVirtualKeyCode: 9 });
      await waitFor(`window.zcodeDesktop.settings.get().then((settings) => settings.providers.find((provider) => provider.id === ${JSON.stringify(providerId)})?.label === ${JSON.stringify('模型回归供应商已保存')})`, 'provider label persistence');
    });

    await check('Model settings saves the API key without returning the secret', async () => {
      const result = await evaluate(`window.zcodeDesktop.secrets.hasApiKey(${JSON.stringify(providerId)})`);
      assert.equal(result.configured, true);
      assert.equal(typeof result.hint, 'string');
      assert.equal(JSON.stringify(result).includes('app-review-key'), false);
    });

    await check('Model settings removes pricing and saves context by model ID through real IPC', async () => {
      assert.equal(await evaluate('!!document.querySelector(".model-price-badge")'), false);
      await click('.model-row button[aria-label="编辑"]');
      await waitFor('!!document.querySelector(".model-row.editing")', 'model edit form');
      assert.equal(await evaluate('document.querySelectorAll(".model-edit-grid-simple input").length'), 2);
      assert.equal(await evaluate('!!document.querySelector(\'input[placeholder*="$/1M"]\')'), false);
      const input = '.model-edit-grid-simple input[type="number"]';
      await click(input);
      const selectAll = { code: 'KeyA', key: 'A', windowsVirtualKeyCode: 65, modifiers: 2 };
      await sendKey({ type: 'keyDown', ...selectAll });
      await sendKey({ type: 'keyUp', ...selectAll });
      await insertText('272000');
      await capture('model-context-edit');
      await click('.model-row.editing button[aria-label="确认"]');
      await waitFor(`window.zcodeDesktop.settings.get().then(settings => settings.providers.find(provider => provider.id === ${JSON.stringify(providerId)})?.models?.find(model => model.id === 'fixture-model')?.contextWindow === 272000)`, 'saved context window');
      const models = await evaluate(`window.zcodeDesktop.settings.get().then(settings => settings.providers.find(provider => provider.id === ${JSON.stringify(providerId)}).models)`);
      assert.equal(models.find(model => model.id === 'fixture-other-model').contextWindow, 64000);
      assert.equal(models.find(model => model.id === 'fixture-model').inputPricePerM, 0.1, 'existing hidden metadata is preserved');
    });

    await check('Model settings connectivity test reaches the configured provider', async () => {
      const result = await evaluate(`window.zcodeDesktop.connectivity.test(${JSON.stringify(providerId)})`);
      assert.equal(result.ok, true, result.message);
      assert.equal(result.sample, '模型设置回归响应');
      assert.equal(requests, 1);
      assert.equal(receivedApiKey, 'Bearer app-review-key');
      assert.equal(receivedModel, 'fixture-model');
    });

    await check('Model settings renders the real connectivity result in the page', async () => {
      const testButton = await evaluate(`(() => {
        const button = [...document.querySelectorAll('button')].find((node) => node.textContent.trim() === '测试连接');
        if (!button) return false;
        button.setAttribute('data-app-review-model-test', 'true');
        return true;
      })()`);
      assert.equal(testButton, true, '测试连接按钮不存在');
      await click('button[data-app-review-model-test="true"]');
      await waitFor(`document.body.innerText.includes(${JSON.stringify('连接成功，模型已响应。')})`, 'rendered connectivity success');
      await evaluate('document.querySelector("button[data-app-review-model-test]")?.removeAttribute("data-app-review-model-test")');
    });

    await check('Model settings switches the active chat provider through persistence', async () => {
      const useButton = await evaluate(`(() => {
        const button = [...document.querySelectorAll('button')].find((node) => node.textContent.trim() === '用于聊天');
        if (!button) return false;
        button.setAttribute('data-app-review-model-use', 'true');
        return true;
      })()`);
      assert.equal(useButton, true, '用于聊天按钮不存在');
      await click('button[data-app-review-model-use="true"]');
      await waitFor(`window.zcodeDesktop.settings.get().then((settings) => settings.activeProviderId === ${JSON.stringify(providerId)})`, 'active provider persistence');
    });

    await check('Model settings survives a renderer reload with the saved provider state', async () => {
      await reload();
      await waitFor('Boolean(document.querySelector(".rail"))', 'reloaded App after model settings');
      await openModelPage();
      assert.equal(await evaluate(`window.zcodeDesktop.settings.get().then((settings) => settings.activeProviderId === ${JSON.stringify(providerId)})`), true);
      assert.equal(await evaluate(`window.zcodeDesktop.secrets.hasApiKey(${JSON.stringify(providerId)}).then((result) => result.configured)`), true);
      assert.equal(await evaluate(`document.body.innerText.includes(${JSON.stringify('模型回归供应商已保存')})`), true);
      assert.equal(await evaluate('document.querySelector(".model-row-badge")?.textContent'), '272K');
      await click('.model-row button[aria-label="编辑"]');
      await waitFor('document.querySelector(".model-edit-grid-simple input[type=number]")?.value === "272000"', 'restored context edit value');
      assert.equal(await evaluate('document.querySelectorAll(".model-edit-grid-simple input").length'), 2);
      await capture('model-context-restored');
      await click('.model-row.editing button[aria-label="取消"]');
    });
  } finally {
    await evaluate(`window.zcodeDesktop.settings.set(${JSON.stringify(originalSettings)})`).catch(() => undefined);
    await new Promise((resolve) => server.close(resolve));
  }
};
