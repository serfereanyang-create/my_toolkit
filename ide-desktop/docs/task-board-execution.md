# 任务板暂停、验证与继续

任务板中的“暂停”会停止当前模型请求或验证命令，并保留已经完成的任务和文件操作。当前未完成任务返回待处理状态，会话的任务运行模式进入 `paused`；点击“继续执行”后，从该任务重新执行，依赖它的任务随后运行。

## 状态含义

| 场景 | 当前任务 | 任务板运行状态 | 后续行为 |
| --- | --- | --- | --- |
| 模型或工具执行中暂停 | 待处理 | 已暂停（任务板文件本身回到 active） | 明确继续后重跑当前任务 |
| 验证命令执行中暂停 | 待处理 | 已暂停（任务板文件本身回到 active） | 回收验证进程及所属子进程，不进入自动修复 |
| 一次修复期间暂停 | 待处理 | 已暂停（任务板文件本身回到 active） | 保留此前输出，不把取消报告为 blocked |
| 验证失败且修复未通过 | 阻塞 | 已暂停 | 显示真实失败原因，等待进一步处理 |
| 所有任务完成 | 已完成 | 空闲 | 不再显示执行中的暂停控件 |

暂停时任务板状态由 `pauseCancelledTask` 写回 `active`（`cli/src/tasks/runtime.ts:517`），会话里的 `taskRuntime.mode` 才是 `paused`（同文件 519-524）；界面显示的“已暂停”来自后者。暂停会清理任务的运行租约（执行循环的 `finally` 清租约，`runtime.ts:208-212`），避免下次恢复把已经结束的工作看成仍在执行。Git 保护单元在验证结束后记录最终结果（`runtime.ts:568`）；取消会记录为 cancelled，不会先记录成功再覆盖，且重复结束会被忽略（`cli/src/git-safety/service.ts:124-130`）。无 Git 的工作区会跳过提交预览（`cli/src/cli/repl.ts:441-452`）。

## 多会话与恢复

任务板操作明确携带当前会话 ID：渲染层调用 `desktop.agent.taskBoardAction(action, taskId, activeSessionId)`（`src/components/ConversationStream.tsx:208`），主进程按会话取桥接（`electron/main.cjs:522-530`）。不带会话 ID 时只有在恰好一个桥接存活时才会命中，多个桥接同时存活时直接报错而不是猜（`electron/bridge-registry.cjs` 的 `get()`）。

侧栏 Git 卡片的暂停/继续/确认/重新打开按钮调用同一接口时会传当前会话 ID（`src/components/GitPanel.tsx:400-409`）；主进程按该 ID 选择桥接（`electron/main.cjs:549-557`），因此多个会话同时运行时不会依赖单桥接回退。`src/components/GitPanel.silent-failure.test.tsx` 固定了会话传递与失败提示。

重新打开聊天或刷新界面时，会从现有桥接快照或保存的任务板恢复状态（桥接启动时按 `session.taskRuntime.boardId` 重新加载并推送，`cli/src/cli/desktopBridge.ts:199-203`；渲染层也从 `agent.start` 返回值恢复，`src/App.tsx:900,1501`）；暂停中的任务不会自动继续。

暂停后的计划保留当前任务标记和已完成任务的结果。聊天历史用简短任务标题显示内部执行轮次（`displayText: 执行任务：<title>`，`cli/src/cli/repl.ts:407`），完整执行提示和专家规则仍用于模型上下文（`cli/src/agent/agent.ts:639-644` 把完整 prompt 写入会话，`displayText` 只做展示）。显示文字使用可选 `displayText` 字段；旧会话没有该字段时回退到 `content`（`src/lib/state.ts:1182`），不批量改写历史文件。

## 验证命令

验证按项目现有的 `typecheck`、`test`、`build` 脚本依次执行（`cli/src/tasks/verify.ts:69-77,123-135`）；一旦某条命令失败就停在该命令，后续命令不再启动（`verify.ts:160-171`）。命令通过现有进程沙箱运行（`verify.ts:274-278` 调用 `runSandboxedCommand`），取消信号会停止当前进程树（`cli/src/safety/sandbox.ts:407-423`，Windows 用 `taskkill /T /F`）；单条命令默认超时 10 分钟（`verify.ts:7,121`），超时记为失败。没有这些脚本时会返回跳过信息，项目仍需要自己的验收依据。设置 `AICODE_VERIFY_TASKS=0`（或 false/off/no）会整体跳过验证（`verify.ts:42-45,90-96`）。

缺少脚本和项目配置损坏是不同结果：没有 `package.json`（ENOENT）或没有对应脚本时标为“验证未执行”（`verify.ts:108-118` 及逐条 `skipped`）；JSON 无效、脚本字段类型错误或配置无法读取时标为配置验证失败（`verify.ts:101-106`）。禁用验证也只记录为跳过，不会附加“已验证”标记（`verification-record.ts:24` 只有在存在通过检查时才写 `passed`）。

任务展开后可查看“验证记录”（`src/components/TaskVerification.tsx`）。每轮保留任务验证 / 修复后验证阶段、状态、起止时间，以及各命令的状态、退出码、耗时、输出与失败原因（记录结构见 `cli/src/tasks/types.ts:5-13`、`verify.ts:13-21`）；桌面卡片目前展示轮次、阶段、状态、命令、耗时、退出码、原因和输出，起止时间只在记录里，不在界面显示。一次修复成功后，最初失败的输出仍保留；重新打开会话可继续查看。验证中断也保存已经收到的部分输出（`verify.ts:184` 使用 `received?.output`；`cli/tests/task-verification-evidence.test.ts` 有真实子进程断言）。每条命令输出最多保存 12000 字符，超过时附 `...[truncated N chars]` 说明（`verify.ts:8,269-272`）。

修复后必须重新通过此前失败的检查（`cli/src/tasks/runtime.ts:642-648`）。只删除失败脚本、禁用检查，或运行另一条无关的成功脚本，不会把任务改为验证通过；任务保持阻塞并显示“验证不完整”（`runtime.ts:644-647,666-668`，界面标签见 `src/lib/taskVerification.ts:4`）。连续失败只进行既有的一次修复，随后保留记录，等待进一步处理。

旧任务没有保存验证记录时显示“验证未记录”，不从历史结果里的文字推断通过状态（`src/components/TaskBoardCard.tsx:152`）。结果摘要里的 `[verified]` / `[verification skipped]` 标记会被渲染前剥掉（`src/lib/taskVerification.ts:36-38`）。记录中出现错误格式时界面跳过无效部分，输出只作为纯文本渲染，不执行日志内容（`src/lib/taskVerification.ts:11-35`、`TaskVerification.tsx:27`）。

执行时只读专家保留只读工具边界（专家 `toolFilter` 与原有过滤器取交集，`cli/src/tasks/runtime.ts:304-316`；只读判定见 `cli/src/experts/profiles.ts:235-268`），动态注入不会重新放行写入或派生权限。任务结束后恢复主会话的工具集、作用域和取消处理，避免影响下一轮普通聊天（`runtime.ts:469-479`、`runtime.ts:165-181`；测试见 `cli/tests/task-cancellation.test.ts` 的“the board cancellation handler survives a completed model turn…”）。

## 本地验证入口

- CLI 的 `tests/task-cancellation.test.ts`：模型取消、验证取消、修复取消、继续当前任务、专家只读工具边界（断言 `write_file` / `spawn_subagent` 未被提供）、工具集与取消处理恢复、真实 npm 子进程回收，以及 Git 保护结果只结束一次。
- CLI 的 `tests/task-board-pause-bridge.test.ts`：执行中接收暂停消息、返回一次 cancelled、清租约、恢复任务板后继续执行并保留 `displayText`。
- CLI 的 `tests/task-verification-evidence.test.ts`：缺少检查、禁用检查、配置错误、失败脚本被删除、修复前后输出保留、持续失败次数限制和真实取消输出。
- `npm run test:app-tasks-ui`：加载 `dist/` 构建产物的 App，双会话、本地 HTTP SSE 接口夹具、真实 npm 验证进程、暂停后刷新及继续依赖任务。
- 上述 App 流程另含无测试、一次修复通过和持续失败三种场景；核对真实命令输出已保存，并在刷新后仍可展开阅读。
- `npm run test:app-workflows`：在已有 Git 阅读、写入、同步、后台应用和消息取消流程后，加入任务板验证与六个依赖图场景。

报告与日志保存在 `out/task-board-review/result.json`、`out/task-board-review/verification-evidence.json`、`out/task-graph-review/app-results.json` 和 `out/app-review/results.json`（没有 `out/task-board-*.log` 这类日志文件）。截图保存在 `out/app-review/`：`task-board-verification-paused.png`、`task-board-paused-reload.png`、`task-board-resumed-complete.png`、`task-board-restored.png`，以及 `task-graph-*.png`、`task-verification-*.png`。模型请求使用本地接口夹具，不等同远程付费模型的在线验收。
