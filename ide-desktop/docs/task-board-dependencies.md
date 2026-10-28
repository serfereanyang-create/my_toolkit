# 任务板依赖与恢复

任务板执行前会检查完整依赖图。缺失依赖、重复编号、自依赖、循环依赖、损坏任务记录、活动租约和不一致的完成标记都会停止执行并保留原任务与依赖；系统不会为了让计划“能跑”而静默删除依赖或改写任务（被拦下时只把任务板本身标记为 blocked 并写入原因）。

## 检查规则

- `dependsOn` 必须是字符串数组（空数组合法，表示没有依赖），每个元素必须是非空字符串；依赖编号必须存在且不能指向自身。
- 编号必须唯一；模型计划中的显式重复编号会在持久化前拒绝（`cli/src/tasks/planner.ts:131`）。自动编号会避开显式编号（同文件 134-143 行）。
- 依赖排序使用迭代拓扑检查（`cli/src/tasks/graph.ts:39-48`），长链和密集依赖不会通过递归导致栈溢出。
- 有效租约代表另一个执行者正在运行：租约在 5 分钟内刷新过，或持有进程仍存活（`process.kill(pid, 0)`，EPERM 也视为存活，`cli/src/tasks/store.ts:8,73-86`）。新的执行请求返回 busy，并保留原租约和任务文件（`cli/src/tasks/runtime.ts:189`）。
- 已取消的任务板不会自动执行；必须明确重新打开需要执行的任务（`cli/src/tasks/runtime.ts:192-197`）。应用启动时的崩溃恢复只处理遗留的 `in_progress`：存在有效租约时跳过，否则把任务标为 blocked 并清租约（`cli/src/tasks/store.ts:141-164`，启动时调用见 `cli/src/runtime/createRuntime.ts:77-84`）。
- 没有可执行任务但仍存在 pending / cancelled / blocked / in_progress 任务时，计划进入 blocked 并记录原因，不会显示完成（`cli/src/tasks/runtime.ts:225-231`）。
- 检查是“全有或全无”的：只要发现任何问题，就不再计算层级，也不返回可执行任务（`cli/src/tasks/graph.ts:37` 提前返回）；坏记录的编号不会进入 `tasks`，所以错误信息只用序号或原始编号指出问题。
- 未确认的 draft 任务板即使会话模式被设成 executing 也不会执行，返回 draft 结果（`cli/src/tasks/runtime.ts:198`）。
- `/plan show` 会按依赖图把会话模式设成 paused（坏图）或 awaiting_confirm（draft）并广播任务板（`cli/src/cli/commands.ts:668-680`）；桌面桥接的 `task_board_action` 只接受 confirm / pause / continue / skip / reopen 五个动作，`taskId` 必须是字符串（`cli/src/cli/desktopBridge.ts:28,682-686`）。

对话流中的任务板卡片（`src/components/TaskBoardCard.tsx`）使用同一套迭代图检查（`src/lib/taskGraph.ts`）显示阶段。坏图只显示“依赖异常”和具体任务编号，隐藏继续、跳过、确认和重新打开等执行按钮（`TaskBoardCard.tsx:104,175-179`）；正常图的层级来自拓扑层级，按 1–4 阶段分组，不会因为深链递归崩溃。依赖错误和任务状态保留；已有租约文件在 busy 拒绝时原样保留、不被清理（`cli/tests/task-graph.test.ts:59-69`、`scripts/app-task-graph-checks.cjs:51`），便于用户修正后再次打开。

侧栏 Git 工具卡片的“目标/执行步骤”区域（`src/components/GitPanel.tsx:628-682`）不走同一套检查：它用递归的 `computeStages`（`src/lib/gitPanelFormat.ts:48-66`）计算阶段，且不会因坏图隐藏暂停/继续按钮。

## 恢复边界

任务板确认前先做依赖检查（`cli/src/cli/commands.ts:683-687` 的 `/plan confirm` 分支），因此不会先创建 Git 分支再发现计划无效。继续、跳过和重新打开也会重新检查图。无 Git 工作区不会影响依赖检查；完成后的提交预览仅在存在 `gitProcess` 且工作区能发现 Git 仓库时执行（`cli/src/cli/repl.ts:435-453`），无 Git 时提示“跳过提交预览”。

取消执行返回 paused / cancelled：当前任务回到 pending，任务板回到 active（不是 paused），已经完成的任务保持 done（`cli/src/tasks/runtime.ts:511-531`；会话侧的 `taskRuntime.mode` 才是 `paused`）。继续从当前任务开始，依赖任务按顺序执行；另一个会话的桥接、文件和任务板不会被触碰（App 冒烟检查逐字节比较另一会话的会话文件，`scripts/app-task-board-checks.cjs:86,109`）。

## 证据

- CLI `tests/task-graph.test.ts`：循环、缺失依赖、重复编号、长链、密集图、活动租约、取消状态、草稿和不一致完成标记、自动编号避开显式编号。
- CLI `tests/taskBoardLease.test.ts`：无租约恢复、活租约跳过、死进程 + 过期租约恢复并清租约、TTL 内新鲜租约跳过、干净任务板不受影响。
- 桌面 `src/components/TaskBoardGraph.test.tsx`（不是 `TaskBoardGraph.tsx` 的测试）：坏图局部错误、坏图隐藏“继续任务计划”按钮、无坏图记录的卡片仍可渲染、5000 节点 / 80 节点密集图的迭代检查。
- `npm run test:app-tasks-ui`：构建产物 App 的六个坏图场景（循环、缺失、重复、记录损坏、已取消前置任务、活动租约），无模型调用、依赖不变、活动租约文件逐字节不被覆盖。
- `npm run test:app-workflows`：将依赖图、验证证据、暂停继续合入完整 App 流程。

测试使用带归属标记的本地任务板工作区和本地模型夹具；没有删除构建或测试证据。
