# OS.26 实施计划

唯一任务 OS.26-T1 的[工作包、责任和证据](../../../../openspec/changes/enable-concurrent-assistant-sessions/tasks.md)以提案为准。仅在评审和批准后实施。

1. 在已有的 OS.25 会话导航和欢迎语修复基础上，冻结窗口身份和控制协议，复现 A 被切换中止的行为。保留旧单会话测试。
2. 在 Core 的 `lib/integrations/pi-agent/client-hooks/`、`hooks.ts`、`tools/`、`agent-manager.ts` 和 `lib/features/agent/session-service.ts` 落实客户端控制、工具隔离、终态仲裁和持久化。
3. 在 Desktop 的 `assistant-session-ownership.ts`、`agent-session-service.ts`、`agent-task-runtime-ipc.ts`、`window-manager.ts` 及 `main.ts` 接入授权与关闭。在 Web 的会话路由和服务适配层接入相同控制边界。
4. 在 Web 的 `AgentDialogContent.tsx`、会话侧栏、`AppWindowManager.ts` 和窗口状态接入管理器。审查重复关闭、错误回退及旧回调清理，核验其他入口不变。
5. 按[测试矩阵](testing.md)验证后方可交付。既有数据不迁移。回滚前先确认停止并保存，客户端和宿主一起回退，旧版本可能不展示停止标记。
