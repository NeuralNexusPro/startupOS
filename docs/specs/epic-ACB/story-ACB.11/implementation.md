# ACB.11 实施拆分

文件相对仓库根目录。任务按表中顺序推进，每项分别走一个 OpenSpec Proposal。各提案均已通过严格校验，实施进度和证据见对应任务清单。

| Task | 交付单元 | OpenSpec 提案 | 状态与任务 | 验收范围 |
|---|---|---|---|---|
| ACB11-T1 | 续租、取消和重启核对 | [`recover-standalone-batch-attempts`](../../../../openspec/changes/recover-standalone-batch-attempts/proposal.md) | [本地联合验收通过](../../../../openspec/changes/recover-standalone-batch-attempts/tasks.md) | AC3–6 |
| ACB11-T2 | 只重试或补充指定项并完成全流程验收 | [`resume-individual-collaboration-items`](../../../../openspec/changes/resume-individual-collaboration-items/proposal.md) | [本地联合验收通过](../../../../openspec/changes/resume-individual-collaboration-items/tasks.md) | AC1–2、AC5、AC7 |

## ACB11-T1 续租、取消和重启核对

1. 在 `packages/core/src/modules/collaboration-runtime/facade/` 的 `contract-execution.ts`、`standalone-run-executor.ts`、`standalone-board.ts` 中实现所有者续期、取消优先与中断核对。用可控时钟验证租约和迟到提交。
2. 由同目录 `index.ts` 暴露命令。核查 `packages/desktop/src/main/services/collaboration-service.ts` 和 `packages/web/src/app/api/agent-collaborations/runs/route.ts` 的宿主接入，隔离读请求和恢复命令。

## ACB11-T2 只重试或补充指定项并完成全流程验收

1. 在 `packages/core/src/modules/collaboration-runtime/facade/standalone-work-item-plan.ts`、`standalone-board.ts` 和 `contract-execution.ts` 实现新尝试、附加资料与历史归属，沿用原调度与增量投影。
2. 通过 `packages/web/src/services/agent-collaboration/board.ts` 及 `packages/web/src/components/os/task-board/` 的 `useTaskDrawer.ts`、`SupervisorTaskBoardWindow.tsx` 复用任务操作。用 20 项验收脚本复核全链路和旧定义回归。
3. Web 由 `board-host.ts` 统一提供定义能力，桌面由 `collaboration-standalone-batch-ipc.ts` 处理能力、清单、发布与既有审批。入口沿用 Flow 和任务看板。未提供受信登记时继续支持普通单次任务。

## 迁移、兼容与回滚

旧运行缺少尝试或归属信息时保持可读、限制危险操作。回滚前停止新认领，核对活跃租约，保留停止标记、尝试记录和操作回执。直接降级可能重复执行。

## 审查要点

以强制中断覆盖写入前后窗口，核对旧回执、续租和重试互斥。正常查询不能触发恢复，补料和重试也不能绕开人工验收。
