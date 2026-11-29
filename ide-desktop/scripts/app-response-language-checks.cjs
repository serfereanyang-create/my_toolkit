'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

module.exports = async function appResponseLanguageChecks(context) {
  const { evaluate, click, waitFor, settle, check, reload, fixture } = context;
  const originalSettings = await evaluate('window.zcodeDesktop.settings.get()');
  const personaPath = path.join(fixture, '.aicode', 'persona.md');

  async function waitForPersona(pattern, expected) {
    for (let attempt = 0; attempt < 100; attempt += 1) {
      let content = '';
      try { content = fs.readFileSync(personaPath, 'utf8'); } catch {}
      if (pattern.test(content) === expected) return content;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    const content = fs.existsSync(personaPath) ? fs.readFileSync(personaPath, 'utf8') : '';
    assert.equal(pattern.test(content), expected, `persona.md did not reach expected response-language state: ${personaPath}`);
    return content;
  }

  try {
    await evaluate(`window.zcodeDesktop.settings.set(${JSON.stringify({
      ...originalSettings,
      activeProviderId: 'mock',
      recentWorkspaces: [fixture],
      preferences: {
        ...originalSettings.preferences,
        theme: 'dark',
        'gen.responseLanguage': 'auto',
        'gen.turnNotify': 'never',
        'gen.permissionNotify': false,
      },
    })})`);
    await reload();
    await waitFor('!!document.querySelector(".rail-primary-new")', 'response language App');
    await click('.rail-settings');
    await waitFor('!!document.querySelector(".settings-view")', 'response language settings page');

    await check('Assistant response language reaches the workspace persona', async () => {
      const row = await evaluate(`(() => {
        const node = [...document.querySelectorAll('.setting-row')].find(item => item.querySelector('.setting-row-title')?.textContent.trim() === '助手回答语言');
        return { present: Boolean(node), options: [...(node?.querySelectorAll('option') ?? [])].map(item => item.textContent.trim()) };
      })()`);
      assert.equal(row.present, true);
      assert.deepEqual(row.options, ['跟随对话', '简体中文', 'English']);

      await evaluate(`(() => {
        const row = [...document.querySelectorAll('.setting-row')].find(item => item.querySelector('.setting-row-title')?.textContent.trim() === '助手回答语言');
        const select = row?.querySelector('select');
        if (!select) throw new Error('助手回答语言选择器不存在');
        select.value = 'en';
        select.dispatchEvent(new Event('change', { bubbles: true }));
      })()`);
      await settle();
      await waitFor('window.zcodeDesktop.settings.get().then(settings => settings.preferences?.["gen.responseLanguage"] === "en")', 'response language persistence');
      const content = await waitForPersona(/Respond to the user in English/, true);
      assert.match(content, /### 回答语言/);

      await evaluate(`(() => {
        const row = [...document.querySelectorAll('.setting-row')].find(item => item.querySelector('.setting-row-title')?.textContent.trim() === '助手回答语言');
        const select = row?.querySelector('select');
        if (!select) throw new Error('助手回答语言选择器不存在');
        select.value = 'auto';
        select.dispatchEvent(new Event('change', { bubbles: true }));
      })()`);
      await settle();
      await waitFor('window.zcodeDesktop.settings.get().then(settings => settings.preferences?.["gen.responseLanguage"] === "auto")', 'response language reset');
      await waitForPersona(/Respond to the user in English/, false);
    });
  } finally {
    await evaluate(`window.zcodeDesktop.settings.set(${JSON.stringify(originalSettings)})`).catch(() => undefined);
    await reload().catch(() => undefined);
  }
};
