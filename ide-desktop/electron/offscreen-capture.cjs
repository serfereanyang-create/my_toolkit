'use strict';

const pending = new WeakSet();

function captureOffscreenPage(contents, options = {}) {
  const timeoutMs = options.timeoutMs ?? 5000;
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 30000) return Promise.reject(new Error('截图期限无效。'));
  const checkpoint = options.checkpoint ?? 'animation-frame';
  if (!['animation-frame', 'layout'].includes(checkpoint)) return Promise.reject(new Error('截图检查点无效。'));
  const captureMethod = options.captureMethod ?? 'auto';
  if (!['auto', 'debugger', 'native'].includes(captureMethod)) return Promise.reject(new Error('截图方式无效。'));
  if (options.signal?.aborted) return Promise.reject(options.signal.reason || new Error('截图已取消。'));
  if (contents.isDestroyed()) return Promise.reject(new Error('截图窗口已经关闭。'));
  if (pending.has(contents)) return Promise.reject(new Error('当前窗口正在截图，请等待该次截图完成。'));
  pending.add(contents);
  return new Promise((resolve, reject) => {
    const deadline = Date.now() + timeoutMs;
    let settled = false;
    let checkpointReady = false;
    let checking = false;
    let queuedFrame;
    let candidates = 0;
    let ownedDebugger = false;
    const method = contents.debugger ? 'cdp-surface' : 'native-surface';
    const cleanup = () => {
      clearTimeout(timer);
      contents.removeListener('paint', onPaint);
      contents.removeListener('destroyed', onDestroyed);
      contents.removeListener('render-process-gone', onCrash);
      contents.removeListener('did-start-navigation', onNavigate);
      options.signal?.removeEventListener('abort', onAbort);
      pending.delete(contents);
      try {
        if (ownedDebugger && !contents.isDestroyed() && contents.debugger.isAttached()) contents.debugger.detach();
      } catch {}
    };
    const finish = (error, result) => {
      if (settled) return;
      settled = true;
      cleanup();
      if (error) reject(error);
      else resolve(result);
    };
    const consider = async image => {
      if (settled || !checkpointReady) return;
      if (checking) { queuedFrame = image; return; }
      checking = true;
      try {
        candidates += 1;
        if (!image || image.isEmpty()) throw new Error('后台页面没有可捕获的画面。');
        const accepted = options.acceptFrame ? await options.acceptFrame(image) : true;
        if (settled || !accepted) return;
        const png = image.toPNG();
        if (!png?.length) throw new Error('后台截图编码为空。');
        if (Date.now() >= deadline) throw new Error('等待后台截图超时。');
        finish(undefined, { image, png, size: image.getSize(), candidates, method, visuallyVerified: Boolean(options.acceptFrame) });
      } catch (error) { finish(error); }
      finally {
        checking = false;
        if (!settled && queuedFrame) {
          const next = queuedFrame;
          queuedFrame = undefined;
          void consider(next);
        }
      }
    };
    const onPaint = (_event, _rect, image) => {
      if (options.acceptFrame) void consider(image);
    };
    const onDestroyed = () => finish(new Error('截图窗口已经关闭。'));
    const onCrash = () => finish(new Error('页面进程已经退出，无法截图。'));
    const onNavigate = (_event, _url, inPage, mainFrame) => { if (mainFrame && !inPage) finish(new Error('页面正在导航，请等待加载后重新截图。')); };
    const onAbort = () => finish(options.signal.reason || new Error('截图已取消。'));
    const timer = setTimeout(() => finish(new Error(options.acceptFrame ? '未在期限内得到符合目标状态的截图。' : '等待后台截图超时。')), timeoutMs);
    contents.on('paint', onPaint);
    contents.once('destroyed', onDestroyed);
    contents.once('render-process-gone', onCrash);
    contents.on('did-start-navigation', onNavigate);
    options.signal?.addEventListener('abort', onAbort, { once: true });
    if (options.signal?.aborted) { onAbort(); return; }
    if (contents.isDestroyed()) { onDestroyed(); return; }
    void (async () => {
      try {
        await contents.executeJavaScript(checkpoint === 'layout' ? 'document.documentElement.getBoundingClientRect().width' : 'new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))');
        if (settled) return;
        checkpointReady = true;
        let capture;
        if (captureMethod !== 'native' && contents.debugger) {
          if (!contents.debugger.isAttached()) {
            contents.debugger.attach('1.3');
            ownedDebugger = true;
          }
          await contents.debugger.sendCommand('Page.enable');
          if (settled) return;
          capture = contents.debugger.sendCommand('Page.captureScreenshot', { format: 'png', fromSurface: true, captureBeyondViewport: false }).then(reply => {
            if (settled) return undefined;
            if (typeof reply.data !== 'string' || !reply.data) throw new Error('页面没有返回截图数据。');
            const decode = options.imageFromBuffer ?? require('electron').nativeImage.createFromBuffer;
            return decode(Buffer.from(reply.data, 'base64'));
          });
        } else {
          capture = contents.capturePage(undefined, { stayHidden: true });
        }
        if (options.acceptFrame) contents.invalidate();
        const image = await capture;
        await consider(image);
      } catch (error) { finish(error); }
    })();
  });
}

module.exports = { captureOffscreenPage };
