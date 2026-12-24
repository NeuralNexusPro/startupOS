# ACB.6 实施拆分

文件相对仓库根目录。任务按表中顺序推进，每项分别走一个 OpenSpec Proposal。各提案均已通过严格校验，实施进度和证据见对应任务清单。

| Task | 交付单元 | OpenSpec 提案 | 状态与任务 | 验收范围 |
|---|---|---|---|---|
| ACB6-T1 | 保存真实会话绑定并提供只读查询 | [`bind-standalone-worker-sessions`](../../../../openspec/changes/bind-standalone-worker-sessions/proposal.md) | [本地联合验收通过](../../../../openspec/changes/bind-standalone-worker-sessions/tasks.md) | AC1、AC3–5 |
| ACB6-T2 | 从看板复用会话和工作台 | [`open-task-board-worker-sessions`](../../../../openspec/changes/open-task-board-worker-sessions/proposal.md) | [本地联合验收通过](../../../../openspec/changes/open-task-board-worker-sessions/tasks.md) | AC1–5 |

## ACB6-T1 保存真实会话绑定并提供只读查询

1. 从 `packages/core/src/modules/collaboration-runtime/facade/` 的 `standalone-work-item-plan.ts`、`contract-execution.ts`、`standalone-agent-worker.ts` 和 `standalone-run-executor.ts` 接通认领、启动确认、失败和历史查询。
2. 通过同目录 `task-board-projection.ts` 与 `index.ts` 暴露最小信息。核查 `packages/core/src/lib/features/agent/session-service.ts` 的公开历史持久化，以及 `packages/desktop/src/main/services/assistant-session-ownership.ts` 的归属检查。
3. 在 Web 的 `app/api/agent-collaborations/runs/response.ts` 统一构造旧运行响应。错误消息与任务看板共用 `services/agent-collaboration/worker-error.ts`，保留原始账本。

## ACB6-T2 从看板复用会话和工作台

1. 接入 `packages/web/src/components/os/task-board/` 下的 `TaskKanban.tsx`、`useTaskDrawer.ts` 与 `SupervisorTaskBoardWindow.tsx`。只读加载走 `packages/web/src/services/agent-collaboration/board.ts`。
2. 使用 `packages/web/src/components/os/agent-dialog/WorkerSessionView.tsx` 展示只读记录，通过 `packages/web/src/components/workbench/WorkbenchSidebar.tsx` 展示受信模型。普通会话的初始化和输入不挂载。核对桌面 `packages/desktop/src/main/services/collaboration-worker-session-ipc.ts` 与 Web 行为一致。

## 迁移、兼容与回滚

仅读取已存在的历史绑定，缺失时不回填。关闭查看入口仍可使用原看板验收，保留新增会话引用和已有记录。

## 审查要点

用执行中断点验证会话早于结果可读，检查所有只读入口均不会唤醒 Worker。复查权限失败、切换竞态和普通项目会话回归。
