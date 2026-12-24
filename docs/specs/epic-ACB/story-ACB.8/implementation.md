# ACB.8 实施拆分

文件相对仓库根目录。任务按表中顺序推进，每项分别走一个 OpenSpec Proposal。各提案均已通过严格校验，实施进度和证据见对应任务清单。

| Task | 交付单元 | OpenSpec 提案 | 状态与任务 | 验收范围 |
|---|---|---|---|---|
| ACB8-T1 | 接收受信清单并生成子项 | [`materialize-collaboration-batch-items`](../../../../openspec/changes/materialize-collaboration-batch-items/proposal.md) | [本地联合验收通过](../../../../openspec/changes/materialize-collaboration-batch-items/tasks.md) | AC1–3、AC6 |
| ACB8-T2 | 隔离并核对每次执行的输入输出 | [`bind-collaboration-item-artifacts`](../../../../openspec/changes/bind-collaboration-item-artifacts/proposal.md) | [本地联合验收通过](../../../../openspec/changes/bind-collaboration-item-artifacts/tasks.md) | AC4–6 |

## ACB8-T1 接收受信清单并生成子项

1. 在 `packages/core/src/lib/features/agent-collaboration/` 的 `board-request.ts`、`run-binding.ts` 核查短引用与单次要求的传递。维持原请求长度、摘要和权限规则。
2. 在 `packages/core/src/modules/collaboration-runtime/facade/` 下扩展 `standalone-agent-worker.ts` 的结构化回执与 `standalone-work-item-plan.ts` 的子项类型，在 `standalone-run-executor.ts` 传递受信分发回执，在 `contract-execution.ts` 实现清单验收后的一次性写入及重读校验。

## ACB8-T2 隔离并核对每次执行的输入输出

1. 调整 `packages/core/src/modules/collaboration-runtime/facade/standalone-run-executor.ts` 与同目录 `standalone-agent-worker.ts` 的输入授权和分项输出位置，保证并行执行不会覆盖同名文件。
2. 在同目录 `contract-execution.ts` 与 `task-board-projection.ts` 验证来源、保存受控引用并串联 ACB.6 定位字段。为现有固定计划和带子项账本补读写测试。

## 迁移、兼容与回滚

历史固定计划保持只读兼容，不从目录重建已冻结批次。回滚时先阻止新批次，保留新账本读取能力，不能删除子项后让旧执行器重跑父节点。

## 审查要点

确认权限校验早于目录遍历和引用读取，清单提交与派发之间可安全重启。禁止按文件名、完成顺序或最后一句模型回复关联产物。
