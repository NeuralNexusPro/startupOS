# OS.26 实施与交付

唯一任务 OS.26-T1 的[工作包、责任和证据](../../../../openspec/changes/enable-concurrent-assistant-sessions/tasks.md)以提案为准。工作包已按批准的提案在独立任务分支实施，并逐项集成复验。

1. 在已有的 OS.25 会话导航和欢迎语修复基础上，冻结窗口身份和控制协议，复现 A 被切换中止的行为。保留旧单会话测试。
2. 在 Core 的 `lib/integrations/pi-agent/client-hooks/`、`hooks.ts`、`tools/`、`agent-manager.ts` 和 `lib/features/agent/session-service.ts` 落实客户端控制、工具隔离、终态仲裁和持久化。
3. 在 Desktop 的 `assistant-session-ownership.ts`、`agent-session-service.ts`、`agent-task-runtime-ipc.ts`、`window-manager.ts` 及 `main.ts` 接入授权与关闭。在 Web 的会话路由和服务适配层接入相同控制边界。
4. 在 Web 的 `AgentDialogContent.tsx`、会话侧栏、`AppWindowManager.ts` 和窗口状态接入管理器。审查重复关闭、错误回退及旧回调清理，核验其他入口不变。
5. 按[测试矩阵](testing.md)验证后方可交付。既有数据不迁移。回滚前先确认停止并保存，客户端和宿主一起回退，旧版本可能不展示停止标记。

## 交付检查

2026-12-24 以 `git merge-base --is-ancestor` 确认 9 个 Task 分支的提交均在提案分支中。[任务证据](../../../../openspec/changes/enable-concurrent-assistant-sessions/tasks.md#执行证据)记录各包合入顺序和复验结果。

远端 `dev` 为 `7797dd01`，尚缺截至提案开发基线 `de0a095d` 的 OS.25 导航和欢迎语等 7 个提交。直接提 PR 会把这些前置差异一起带入。并行的 `feature/agent-dialog-workbench` 已推进到 `2251b38c`，只读试合并显示客户端消息类型、恢复投影、对话内容组件和多模态输入测试共 4 个文件存在冲突。未合入该分支的其他工作。交付前须按目标分支实际状态复核前置提交，处理冲突后重新运行矩阵及跨端验收。提 PR 与合并需分别获得授权。

关窗性能复验按 OS.26-T1 工作包 5.1 至 5.4 实施。memory-core 合并写入和增量输入，pi-agent 与 agent 功能层协调派生记忆维护。沿用原 JSON 和重试协议，不改变其他入口。

确认释放后，`CognitiveManager` 交接本实例已接收的回合并裁剪旧召回引用。`AssistantMaintenanceQueue` 由进程内的 `AgentManager` 持有，按助手目录排队。增量整理用原始用户消息 ID 区分恢复后的新回合。每批证据按库同步提交，知识写入前复核当前文件，模式摘要返回时若目标已更新则跳过旧结果。取消或准备失败不触发释放。
