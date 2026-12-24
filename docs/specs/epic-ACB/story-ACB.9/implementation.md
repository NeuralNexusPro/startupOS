# ACB.9 实施拆分

文件相对仓库根目录。任务按表中顺序推进，每项分别走一个 OpenSpec Proposal。各提案均已通过严格校验，实施进度和证据见对应任务清单。

| Task | 交付单元 | OpenSpec 提案 | 状态与任务 | 验收范围 |
|---|---|---|---|---|
| ACB9-T1 | 按账本容量认领并安全合并结果 | [`schedule-bounded-collaboration-items`](../../../../openspec/changes/schedule-bounded-collaboration-items/proposal.md) | [代码已集成，待联合验收](../../../../openspec/changes/schedule-bounded-collaboration-items/tasks.md) | AC1–4、AC6–7 |
| ACB9-T2 | 后台持续推进并滚动补位 | [`drive-standalone-batches-in-background`](../../../../openspec/changes/drive-standalone-batches-in-background/proposal.md) | [已批准，待实施](../../../../openspec/changes/drive-standalone-batches-in-background/tasks.md) | AC1–7 |

## ACB9-T1 按账本容量认领并安全合并结果

1. 在 `packages/core/src/modules/collaboration-runtime/facade/contract-execution.ts` 与 `contract-execution-lock.ts` 中扩展原子认领、提交与版本冲突验证，锁外只执行已认领项。
2. 在同目录 `standalone-run-executor.ts` 和 `standalone-agent-worker.ts` 中落实隔离执行、失败分类与容量释放。用同步屏障复现并发提交冲突。

## ACB9-T2 后台持续推进并滚动补位

1. 从 `packages/core/src/modules/collaboration-runtime/facade/standalone-board.ts` 及 `index.ts` 接入显式唤醒和调度循环，普通路径保留原有顺序。
2. 由 `packages/web/src/app/api/agent-collaborations/runs/route.ts` 与 `packages/desktop/src/main/services/collaboration-service.ts` 接入命令。检查 `packages/web/src/components/os/task-board/useBoardRuns.ts` 不再承担批量补位职责，覆盖关闭窗口和重复唤醒。

## 迁移、兼容与回滚

旧节点继续单次执行。回滚先停新认领，等待已启动项回写并核对占用，保留未完成清单，禁止旧推进器把批量父节点当作一次普通任务调用。

## 审查要点

检查是否在锁外调用模型、跨进程共同计数、单项错误不会中止兄弟项。确保处理并发提交冲突时只复用已取得的结果。
