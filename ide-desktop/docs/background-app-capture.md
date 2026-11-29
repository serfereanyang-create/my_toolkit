# 后台真实应用截图

YOYcode 可以在独立进程中隐藏运行工作区内的 CommonJS 与 ESM Electron 项目，保留真实主进程、预加载脚本、渲染界面和 IPC。截图来自离屏渲染帧，返回 PNG 文件和模型可见的图片内容。

## 调用入口

后台应用是 Agent 的内置工具能力，不在设置页提供手动工作台。Agent 会根据任务自动选择隐藏 Electron 进程、命令行、脚本、API 网关或原生窗口通道；用户界面只保留执行方式、权限和白名单配置。项目目录使用工作区相对路径，工作区根目录为 `.`。目标项目必须让 `package.json` 的 `main` 指向存在的 `.cjs`、`.mjs` 或 `.js` 文件；`.js` 入口遵循最近一级 `package.json` 的 `type`，支持构建目录拥有独立模块格式。多窗口应用通过工具返回的窗口列表选择。

Agent 工具支持按选择器或截图坐标操作隐藏窗口，并在交互后返回新截图。后台应用按 Agent 会话归属；关闭会话、切换工作区、超时或进程断开时由主进程回收。设置页不再创建手动会话，也不会因为用户打开设置而启动或关闭后台应用。

## 智能体工具

桌面桥接会在工具作用域筛选后提供以下工具，并在所有动态工具注入后重新执行专家权限筛选。只读专家无法通过动态注入获得启动应用、点击、填写或继续派生智能体的权限。

| 工具 | 参数和用途 |
| --- | --- |
| `background_app_open` | `path`，可选 `width` / `height`；返回 `appId`、窗口列表和 `windowId` |
| `background_app_windows` | `appId`；直接列出当前窗口 ID、标题、加载状态与隐藏状态，不依赖旧窗口仍然存在 |
| `background_app_inspect` | `appId`，可选 `windowId`；返回真实 DOM 文字、元素选择器、窗口状态和渲染错误 |
| `background_app_click` | `appId`，`selector` 或 `x` / `y` 二选一；坐标使用完整截图中的像素，支持可选 `button` / `double` / `windowId` |
| `background_app_fill` | `appId`、`selector`、`value`，可选 `windowId` |
| `background_app_type` | `appId`、`text`，可选 `selector` / `windowId`；在焦点编辑框输入 Unicode 文字 |
| `background_app_key` | `appId`、`key`，可选 `selector` / `windowId`；发送渲染器内的真实按键，支持 `Control+A`、`Tab`、`Enter` 等 |
| `background_app_screenshot` | `appId`，可选 `windowId`；返回真实 PNG 和 `computerImage` |
| `background_app_close` | `appId`；结束当前会话所属的后台应用 |

推荐流程：打开 → 检查 → 截图 → 单次交互 → 再次检查和截图 → 关闭。启动属于执行代码操作，遵循 shell 审批；交互遵循写入审批。拒绝审批时不会启动子进程。单会话最多同时运行两个后台应用，启动和单次操作有超时，不会自动循环重试。

智能体执行成功的 `background_app_screenshot` 会自动展开右侧结果栏。同一应用窗口的后续截图更新原标签，结束应用后保留最后画面；会话恢复只重新打开已有 PNG，不执行应用代码。成果路由使用结构化 `computerImage.path`，不读取图像 base64，也不从回复文本提取文件名。此模式随截图工具更新；连续实时流仍由网页结果栏提供，后台 Electron 应用尚未接上连续帧订阅。

后台应用和隐藏网页截图共用捕获逻辑：在渲染检查后通过 CDP 捕获窗口表面，复用已有调试连接，只释放本次建立的连接。渲染等待、捕获与异步像素验收受同一 5 秒截止时间约束；取消、窗口关闭、进程崩溃或主页面导航时返回明确错误，并释放本次监听器。普通截图表示当前可捕获画面，不等同于所有异步动画或网页请求已经完成；带有明确视觉条件的验收脚本还会逐张检查目标像素，拒绝旧状态图片。

## 原生 Windows 窗口后台观察与交互

对于已经运行的原生 Windows 程序，智能体可以使用 `background_native_window_screenshot`，参数为窗口标题片段或 PID。该工具只读取目标窗口的真实 PNG，不激活窗口、不点击、不输入、不滚动，也不会把桌面截图当作替代结果。最小化窗口如果暴露可打印表面可以离屏读取；Windows 或应用拒绝 `PrintWindow` 时，工具会返回明确失败并建议改用控件树或请求用户把窗口带到前台。

截图与 `computer_window_shot` 共用离屏实现，属于只读能力。截图现在明确使用发起会话的工作区落盘，不再依赖 CLI 进程的默认目录。

原生应用另有三项独立后台能力，不需要拉起窗口，也不会退回真实鼠标或键盘：

| 工具 | 参数与行为 |
| --- | --- |
| `background_native_elements` | `window` 为 PID 或唯一标题片段；读取结构化 UIA 控件，返回 `index`、精确 `name`、支持的 patterns 和可读值 |
| `background_native_fill` | `window/index/expected/value`；对可读写、非密码的 UIA ValuePattern 或严格核对的标准 EDIT 控件设置值并读回校验 |
| `background_native_press` | `window/index/expected`；调用 UIA Invoke/Toggle/ExpandCollapse/SelectionItem，或对严格核对的 BUTTON 发送有时限的 BM_CLICK，校验身份和可用的结果状态 |

先读控件，再操作一次，再读控件/截图确认。`expected` 必须原样复制控件名称，包含空名称；窗口/控件句柄、进程起点、runtime ID、名称或旧值发生变化时拒绝旧索引。写操作会原子消耗快照，执行后必须重新读取。`patterns` 中的 `Win32Value/Win32Invoke` 和结果 `backend:win32` 明确区分于 UIA，不冒充不存在的 UIA 模式；仅适用于已核对句柄、进程、父窗口、类名和样式的 EDIT/BUTTON，消息有独立超时，不开放任意消息 API。Invoke/BM_CLICK 返回都不证明应用业务已经完成，仍要观察后续控件或截图。

这三项工具分别以 read/write 风险经过原有审批，自动模式沿用后台应用的授权口径；只读子代理不能因此获得写操作。宿主只允许明确列出的后台映射，不把未知操作当截图，也不接受通过参数切换前台。UIA 不支持、应用拒绝后台表面或无法验证时明确失败，不悄悄激活窗口、移动指针或重放有副作用的操作。它不是任意软件、任意 Canvas 或游戏都可后台操控的承诺。

启动页关闭或窗口新增后，先调用 `background_app_windows` 刷新并选择窗口。已经关闭的窗口 ID 会立即失败，不会等到操作超时，也不会把操作转到另一个窗口。存在多个窗口时，点击、填写、输入和按键必须明确指定 `windowId`。操作中窗口关闭会结束旧渲染器上的等待，其他窗口继续运行。

坐标点击和按键通过目标渲染器的输入通道完成，Canvas 可收到真实指针事件，编辑框支持全选、Tab 焦点移动和 Enter 默认提交；文字输入不借助系统剪贴板。完整截图坐标会转换成当前渲染器坐标，已验证 150% 页面缩放。被遮挡的选择器、越界坐标、没有编辑焦点时的输入会返回明确错误。直接操作截图时，界面会处理预览缩放和留白。

工具参数现在优先使用明确的 JSON Schema；后台应用、浏览器 URL / 文件二选一参数和 MCP 原始结构参数都会保留类型与必填关系。旧提示推断也不会再从相邻数字误判字符串字段。OpenAI Chat、Responses、Anthropic 和 Gemini 请求均有协议回归；Gemini 的用户图片和工具截图按图片数据发出，不再丢失多模态部分。本轮验证检查本地请求体，没有调用付费模型做在线视觉验收。

## 原生文件选择框

新标签页的工件格通过 `files.pick` 打开系统文件选择框。主进程只允许一次选择一个文件，过滤器会清洗扩展名，起始目录固定为当前工作区；渲染进程再把返回的绝对路径换成工作区相对路径，越界文件会被拒绝。取消选择不会产生错误提示，真正的读取失败会保留明确错误。

真实 Windows 验收入口为 `npm run test:native-dialog`，覆盖选中文件和 `Esc` 取消；纯逻辑边界由 `tests/file-picker.test.cjs` 覆盖。

## 数据与支持范围

独立应用数据位于工作区 `.aicode/background-apps/<appId>/`，截图位于 `.aicode/screenshots/`。工具历史保存图片类型和路径，完整图片通过消息图片部分送入模型，避免在工具记录中重复存储 Base64。现有历史不迁移、不重写。

窗口强制隐藏和离屏渲染，阻止显示、聚焦、最大化显示、开发者工具及网页弹出新窗口。截图使用新渲染帧，PNG 像素尺寸和逻辑视口分别返回。支持不同 Windows 缩放设置，后台渲染使用固定比例。

ESM 通过独立进程里的模块加载钩子接入同一套隐藏窗口；默认导入、具名导入、动态导入及 Electron 子路径别名都使用该实现。目标模块的异步初始化在 `app.ready` 前完成，主进程的协议注册等初始化可以保持原有时序。

Windows 启动应用代码前先建立独立 Job Object。守护进程验证目标 PID、唯一数据目录标记与进程创建时间后才建立归属关系；应用派生的进程自动进入同一 Job。关闭应用、启动或操作超时、应用崩溃、宿主进程异常退出时都会关闭 Job 并回收所属进程树。该机制不按程序名称批量结束进程；独立运行的其他 Node / Electron 应用不受影响。守护进程使用隐藏的 PowerShell 子进程，不改动全局执行策略或权限配置。

此功能执行受信任的工作区代码，不是代码安全沙箱。智能体可通过 `computer_open` 在 shell 审批下启动工作区内或已开启“任意应用”的 `.exe/.lnk`，不接受命令行参数；启动后可用窗口枚举、控件树和后台截图继续观察。仍不支持原生文件选择框的专用后台 API，也不会自动改用前台桌面操作。键盘能力的证据覆盖渲染器默认编辑与网页表单动作，不保证原生菜单或系统级快捷键。Windows 进程树回收有真机测试证据，其他操作系统未做同范围验证。

## 验证

- `npm run test:bg-app`：真实 Electron 子进程、隐藏状态、新 PNG 帧、交互后的像素变化、真实 preload / IPC、会话隔离、进程关闭。
- `npm run test:gui-live`：真实 Windows 窗口枚举、控件读取、原生窗口离屏截图、PNG 像素返回和前台焦点不变；遇到拒绝打印的覆盖层会明确跳过并选择可打印窗口。
- `node scripts/background-app-smoke.cjs --self`：额外隐藏启动 YOYcode 真实主入口并截图。
- `npm run test:bg-app-compatibility`：`.mjs`、模块 `.js`、嵌套 ESM 与嵌套 CommonJS 四种入口；校验异步初始化时序、全部 Electron 导入别名、真实 preload / IPC 和截图。
- `npm run test:bg-app-lifecycle`：Windows 下正常关闭、启动失败、启动卡死、操作卡死、应用崩溃、宿主崩溃六种路径，确认应用及其派生 worker 都退出，并确认不相关的 Node 进程仍然存活。
- `npm run test:bg-app-windows`：关闭启动页、刷新列表、拒绝多窗口歧义写入、按指定窗口截图、只关闭辅助窗口；旧行为的失败证据保留在 `out/background-app-windows/baseline.json`。
- `npm run test:bg-app-input`：真实截图坐标、可信输入事件、Unicode、Tab / Enter、Canvas 双击与右键、遮挡与越界拒绝、150% 缩放。
- `npm run test:capture-core`：截图总期限、旧帧拒绝、调试连接归属、取消/关闭/导航清理。
- `npm run test:bg-app-frames`、`npm run test:bg-browser-frames`：连续颜色切换和带模糊背景弹层的错误文字像素验收，检查磁盘 PNG 与返回图片字节一致。
- `npm run test:app-background-ui`：完整 App 进入电脑操控设置页，确认手动后台工作台不再挂载，再通过正式 preload / IPC 直接验证 Agent 后台应用工具。
- `npm run test:app-workflows`：合并本地 Git 阅读、写入、同步及后台应用入口流程。
- CLI 的 `tests/background-app.test.ts`：参数、审批、图片校验、真实智能体下一轮图片输入、工具记录去重和只读子智能体权限边界。
- CLI 的 `tests/provider-schema-vision.test.ts`：四种请求格式的结构参数、MCP 长嵌套参数、旧类型推断回归与 Gemini 图片请求体。

证据保存在 `out/background-app-review/`、`out/background-app-compatibility/`、`out/background-app-lifecycle/`、`out/background-app-windows/`、`out/background-app-input/` 和 `out/app-review/`。构建和验证不会对用户源码仓库提交或创建分支；Git 提交仅用于带归属标记的本地测试仓库。
