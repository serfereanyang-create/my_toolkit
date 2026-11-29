'use strict';

const NATIVE_BACKGROUND_ROUTES = Object.freeze({
  background_native_window_screenshot: 'computer_window_shot',
  background_native_elements: 'computer_background_elements',
  background_native_press: 'computer_background_press',
  background_native_fill: 'computer_background_fill',
});

function createNativeBackgroundService(guiControl) {
  return {
    async execute({ tool, input, signal, workspaceRoot }) {
      const operation = NATIVE_BACKGROUND_ROUTES[tool];
      if (!operation) return { ok: false, output: `不支持的原生后台操作：${String(tool)}` };
      if (signal?.aborted) return { ok: false, output: '原生后台操作已取消。' };
      const result = await guiControl.invoke(operation, input, signal, { workspaceRoot });
      if (tool === 'background_native_window_screenshot' && result.ok && result.data?.computerImage?.path) {
        return { ...result, output: `原生窗口后台截图已保存：${result.data.computerImage.path}。此图用于观察；后台交互使用 background_native_elements/press/fill，不按截图调用前台坐标点击或激活窗口。` };
      }
      return result;
    },
  };
}

module.exports = { createNativeBackgroundService, NATIVE_BACKGROUND_ROUTES };
