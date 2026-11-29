'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');

module.exports = async function workAreaFormatChecks({ evaluate, click, waitFor, settle, check, capture, fixture, ownedDirectory, reload }) {
  const output = path.join(__dirname, '..', 'out', 'agent-work-area-review');
  const original = await evaluate('window.zcodeDesktop.settings.get()');
  const reports = [];
  const requests = [];
  const sessions = [];
  const documents = path.join(fixture, 'generated-format-results');
  const source = path.join(fixture, 'format-sources');
  fs.mkdirSync(documents, { recursive: true });
  fs.mkdirSync(source, { recursive: true });
  const server = http.createServer((request, response) => {
    let body = '';
    request.on('data', chunk => { body += chunk.toString(); });
    request.on('end', () => {
      requests.push(JSON.parse(body).messages.filter(message => message.role === 'user').at(-1));
      const step = requests.length;
      const action = step === 1 ? { name: 'create_xlsx', input: { path: 'generated-format-results/预算.xlsx', sheets: [{ name: '收入明细', headers: ['月份', '收入', '支出', '净利润'], rows: [['1月', 10000, 6000, '=B2-C2'], ['2月', 12000, 7000, '=B3-C3']] }] } }
        : step === 3 ? { name: 'create_pptx', input: { path: 'generated-format-results/演示.pptx', title: '格式验收演示', subtitle: '结果栏', slides: [{ title: '核心指标', bullets: ['收入增长 15%', '结果栏已显示'] }] } }
          : step === 5 ? { name: 'copy_file', input: { from: 'format-sources/音频.wav', to: 'generated-format-results/音频.wav' } }
            : step === 7 ? { name: 'copy_file', input: { from: 'format-sources/视频.webm', to: 'generated-format-results/视频.webm' } } : null;
      const delta = action
        ? { tool_calls: [{ index: 0, id: `format-call-${step}`, type: 'function', function: { name: action.name, arguments: JSON.stringify(action.input) } }] }
        : { content: step === 2 ? 'FORMAT_XLSX_DONE' : step === 4 ? 'FORMAT_PPTX_DONE' : step === 6 ? 'FORMAT_AUDIO_DONE' : 'FORMAT_VIDEO_DONE' };
      response.writeHead(200, { 'content-type': 'text/event-stream' });
      response.end(`data: ${JSON.stringify({ choices: [{ delta }] })}\n\ndata: [DONE]\n\n`);
    });
  });
  const record = async (name, action) => {
    const ok = await check(`FORMAT ${name}`, action);
    reports.push({ name, ok });
    assert.equal(ok, true, name);
  };
  const input = 'textarea[aria-label="输入任务或问题"]';
  const writeDraft = async value => {
    await evaluate(`(() => { const field = document.querySelector(${JSON.stringify(input)}); Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype,'value').set.call(field,${JSON.stringify(value)}); field.dispatchEvent(new Event('input',{bubbles:true})); })()`);
    await settle();
  };
  const submit = async prompt => {
    await click('.rail-primary-new');
    await waitFor(`!!document.querySelector(${JSON.stringify(input)})`, 'format composer');
    await writeDraft(prompt);
    await waitFor('document.querySelector("button[aria-label=发送消息]")?.disabled === false', 'format send');
    await click('button[aria-label="发送消息"]');
    await waitFor('!!document.querySelector(".rail-session.active[data-session-id]")', 'format session creation');
    const sessionId = await evaluate('document.querySelector(".rail-session.active")?.dataset.sessionId');
    assert.ok(sessionId);
    sessions.push(sessionId);
    return sessionId;
  };
  const assertResult = async (name, kind, marker) => {
    await waitFor(`document.querySelector(".preview-tab.active")?.textContent.includes(${JSON.stringify(name)})`, `${name} result tab`);
    if (kind === 'xlsx') {
      await waitFor('!!document.querySelector(".xlsx-grid td")', 'XLSX cells');
      assert.match(await evaluate('document.querySelector(".xlsx-preview")?.textContent || ""'), /月份|收入/);
    } else if (kind === 'pptx') {
      await waitFor('!!document.querySelector(".pptx-preview")', 'PPTX preview');
      assert.match(await evaluate('document.querySelector(".pptx-preview")?.textContent || ""'), /核心指标/);
    } else if (kind === 'audio') {
      await waitFor('document.querySelector("audio")?.readyState >= 1', 'audio metadata');
      assert.equal(await evaluate('document.querySelector("audio").controls && !document.querySelector("audio").autoplay'), true);
      assert.ok(await evaluate('document.querySelector("audio").duration > 1'));
    } else {
      await waitFor('document.querySelector("video")?.videoWidth === 160', 'video frame decode');
      assert.equal(await evaluate('document.querySelector("video").controls && !document.querySelector("video").autoplay'), true);
      await capture('format-video');
    }
    if (marker) assert.equal(await fs.promises.readFile(path.join(documents, name), 'utf8').then(value => value.includes(marker)).catch(() => true), true);
  };
  try {
    const wav = path.join(source, '音频.wav');
    const samples = 16000;
    const wave = Buffer.alloc(44 + samples * 2);
    wave.write('RIFF'); wave.writeUInt32LE(wave.length - 8, 4); wave.write('WAVEfmt ', 8); wave.writeUInt32LE(16, 16); wave.writeUInt16LE(1, 20); wave.writeUInt16LE(1, 22); wave.writeUInt32LE(8000, 24); wave.writeUInt32LE(16000, 28); wave.writeUInt16LE(2, 32); wave.writeUInt16LE(16, 34); wave.write('data', 36); wave.writeUInt32LE(samples * 2, 40);
    for (let index = 0; index < samples; index += 1) wave.writeInt16LE(Math.round(Math.sin(index * Math.PI * 2 * 220 / 8000) * 300), 44 + index * 2);
    fs.writeFileSync(wav, wave);
    const videoBase64 = await evaluate(`new Promise((resolve,reject) => { const canvas=document.createElement('canvas');canvas.width=160;canvas.height=100;const context=canvas.getContext('2d');const stream=canvas.captureStream(10);const recorder=new MediaRecorder(stream,{mimeType:'video/webm;codecs=vp8'});const chunks=[];recorder.ondataavailable=event=>chunks.push(event.data);recorder.onerror=reject;recorder.onstop=async()=>{stream.getTracks().forEach(track=>track.stop());const data=new Uint8Array(await new Blob(chunks).arrayBuffer());resolve(btoa(String.fromCharCode(...data)));};let frame=0;const timer=setInterval(()=>{context.fillStyle=frame%2?'#5684dd':'#42aa76';context.fillRect(0,0,160,100);context.fillStyle='#fff';context.fillText('YOY '+frame,20,50);frame++;},100);recorder.start();setTimeout(()=>{clearInterval(timer);recorder.stop();},700);})`);
    fs.writeFileSync(path.join(source, '视频.webm'), Buffer.from(videoBase64, 'base64'));
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const provider = { id: 'format-fixture', type: 'custom', label: 'Format fixture', apiFormat: 'openai-chat', baseUrl: `http://127.0.0.1:${server.address().port}`, model: 'fixture', models: [{ id: 'fixture' }] };
    await evaluate("window.zcodeDesktop.secrets.setApiKey('format-fixture','test-only')");
    await evaluate(`window.zcodeDesktop.settings.set(${JSON.stringify({ ...original, approval: 'auto', activeProviderId: provider.id, providers: [...original.providers.filter(item => item.id !== provider.id), provider], recentWorkspaces: [fixture], preferences: { ...original.preferences, toolScope: 'full', requestTimeoutMs: 30000, 'gen.turnNotify': 'never', 'gen.permissionNotify': false } })})`);
    await reload();
    await waitFor('!!document.querySelector(".rail-primary-new")', 'format App');
    await record('agent creates and renders Excel', async () => { await submit('创建一个预算 Excel 表格并显示结果。'); await waitFor('document.body.textContent.includes("FORMAT_XLSX_DONE") && !document.querySelector(".composer-stop")', 'Excel turn'); await assertResult('预算.xlsx', 'xlsx'); });
    await record('agent creates and renders PowerPoint', async () => { await submit('创建一个 PowerPoint 演示并显示结果。'); await waitFor('document.body.textContent.includes("FORMAT_PPTX_DONE") && !document.querySelector(".composer-stop")', 'PPT turn'); await assertResult('演示.pptx', 'pptx'); });
    await record('agent copies and renders audio', async () => { await submit('把音频放到结果栏并显示播放器。'); await waitFor('document.body.textContent.includes("FORMAT_AUDIO_DONE") && !document.querySelector(".composer-stop")', 'audio turn'); await assertResult('音频.wav', 'audio'); });
    await record('agent copies and renders video', async () => { await submit('把视频放到结果栏并显示播放器。'); await waitFor('document.body.textContent.includes("FORMAT_VIDEO_DONE") && !document.querySelector(".composer-stop")', 'video turn'); await assertResult('视频.webm', 'video'); });
    assert.equal(requests.length, 8);
  } finally {
    for (const sessionId of sessions) await evaluate(`window.zcodeDesktop.agent.stopSession(${JSON.stringify(sessionId)})`).catch(() => undefined);
    await evaluate(`window.zcodeDesktop.settings.set(${JSON.stringify(original)})`).catch(() => undefined);
    await server.closeAllConnections?.();
    if (server.listening) await new Promise(resolve => server.close(resolve));
    fs.writeFileSync(path.join(output, 'production-formats.json'), JSON.stringify({ passed: reports.length === 4 && reports.every(item => item.ok), reports, modelRequests: requests.length, sessions }, null, 2));
  }
};
