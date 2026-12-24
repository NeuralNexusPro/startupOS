# ACB.10 实施拆分

文件相对仓库根目录。任务按表中顺序推进，每项分别走一个 OpenSpec Proposal。各提案均已通过严格校验，实施进度和证据见对应任务清单。

| Task | 交付单元 | OpenSpec 提案 | 状态与任务 | 验收范围 |
|---|---|---|---|---|
| ACB10-T1 | 提供只读批次快照与增量更新 | [`expose-collaboration-batch-progress`](../../../../openspec/changes/expose-collaboration-batch-progress/proposal.md) | [本地联合验收通过](../../../../openspec/changes/expose-collaboration-batch-progress/tasks.md) | AC1–3、AC6–7 |
| ACB10-T2 | 生成阶段汇总并按原门控正式交接 | [`finalize-collaboration-batch-deliveries`](../../../../openspec/changes/finalize-collaboration-batch-deliveries/proposal.md) | [本地联合验收通过](../../../../openspec/changes/finalize-collaboration-batch-deliveries/tasks.md) | AC3–8 |

## ACB10-T1 提供只读批次快照与增量更新

1. 在 `packages/core/src/modules/collaboration-runtime/facade/task-board-projection.ts` 和 `index.ts` 提供带版本的受限查询。在 `packages/web/src/app/api/collaboration/task-board/batch-progress/route.ts` 仅映射输入、权限和响应。
2. 复用 `packages/web/src/services/agent-collaboration/board.ts`、`packages/web/src/services/conversation-workbench.ts` 与 `packages/web/src/components/workbench/WorkbenchSidebar.tsx` 的展示入口，核对 `packages/core/src/lib/features/agent/presentation/navigation.ts` 限制。提供模拟汇总页联调，私有页面留在 Agent 侧。

## ACB10-T2 生成阶段汇总并按原门控正式交接

1. 在 `packages/core/src/modules/collaboration-runtime/facade/` 的 `standalone-board.ts`、`contract-execution.ts` 与 `standalone-run-executor.ts` 分离本轮统计、父交付检查和正式汇总认领。
2. 经 `packages/core/src/lib/features/agent-collaboration/index.ts` 复用已有验收判定，验证部分产出、全量产出、重复推进、正式汇总失败重试和旧任务回归。对照 `packages/web/src/components/os/task-board/useTaskDrawer.ts` 的快照语义，核查旧审批请求被拒绝。

## 迁移、兼容与回滚

查询从原账本派生，历史普通任务无新增必填字段。回滚时先停进度订阅，保留账本与文件访问校验。切勿通过放宽普通交接条件恢复工作台。

## 审查要点

重点核对首次打开时没有触发正式执行，重连不重复计数，预览与下载不会代替审核。批量打包和业务界面不列入平台任务。
