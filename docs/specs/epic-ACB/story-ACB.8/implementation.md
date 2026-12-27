# ACB.8 实施拆分

文件相对仓库根目录。任务按表中顺序推进，每项分别走一个 OpenSpec Proposal。实施进度和证据见对应任务清单。

| Task | 交付单元 | OpenSpec 提案 | 状态与任务 | 验收范围 |
|---|---|---|---|---|
| ACB8-T1 | 接收受信清单并生成子项 | [`materialize-collaboration-batch-items`](../../../../openspec/changes/materialize-collaboration-batch-items/proposal.md) | [本地联合验收通过](../../../../openspec/changes/materialize-collaboration-batch-items/tasks.md) | AC1–3、AC6 |
| ACB8-T2 | 隔离并核对每次执行的输入输出 | [`bind-collaboration-item-artifacts`](../../../../openspec/changes/bind-collaboration-item-artifacts/proposal.md) | [本地联合验收通过](../../../../openspec/changes/bind-collaboration-item-artifacts/tasks.md) | AC4–6 |
| ACB8-T3 | 逐项复用原生 Agent 会话 | [`reuse-agent-sessions-for-collaboration-items`](../../../../openspec/changes/reuse-agent-sessions-for-collaboration-items/proposal.md) | [本地集成](../../../../openspec/changes/reuse-agent-sessions-for-collaboration-items/tasks.md) | AC7–9 |
| ACB8-T4 | 按流程自动装配批量能力 | [通用批量运行](../../../../openspec/changes/generalize-collaboration-batch-execution/proposal.md) | [本地集成](../../../../openspec/changes/generalize-collaboration-batch-execution/tasks.md) | AC10–12 |
| ACB8-T5 | 交付物路径模板 | [路径模板](../../../../openspec/changes/move-batch-policy-to-dispatch-agent/proposal.md) | [本地验收通过](../../../../openspec/changes/move-batch-policy-to-dispatch-agent/tasks.md) | AC13–15 |

## ACB8-T5 输入和清单解耦

编辑器校验路径模板，普通上游会话交付文件，执行端按验收结果固定分组和版本。每组进入独立下游会话。旧清单和普通单文件仍沿用原协议。回归结果见[本地验收](testing.md#acb8-t5-本地验收)。文件范围、回滚和审查见[设计](../../../../openspec/changes/move-batch-policy-to-dispatch-agent/design.md)。

## ACB8-T4 去掉独立授权

1. Core 的 `standalone-item-managed.ts` 和 `standalone-item-session.ts` 通过公开的 `readManagedItemSessionResult` 核验最终写入。受控文件工具在隔离会话中记录写入前后的版本、字节数和内容摘要。
2. 桌面 `local-batch-inputs-flow.ts` 和 `local-batch-inputs.ts` 按请求号核对冻结的执行计划、清单来源及当前尝试。首次列举前确认范围，保护本批的输入记录。
3. 桌面 `flow-batch-tools.ts` 提供通用清单和普通下游，`flow-batch-assets.ts` 核对助手已声明的工具，`native-candidate-reader.ts` 复核原生导出。
4. 桌面 `main.ts`、`local-batch-host.ts` 自动安装服务。`collaboration-standalone-batch-ipc.ts` 和 `collaboration-standalone-recovery.ts` 先通过只读接口核对历史记录，再按用户和工具身份判定能否继续。旧尝试仍占用未释放的名额。

回滚时停止新派发，保留原文件和账本，不重放已提交项。以下各节为原实现基线。

## ACB8-T3 普通会话与协作交付

沿用现有清单和调度。先让 Core 会话服务与工具装载器支持逐项附件隔离，再调整 `standalone-agent-worker.ts` 及回执验证，最后让双端宿主分别核验能力。桌面 `local-batch-host.ts` 要区分普通逐项助手与清单、汇总工具。旧授权不能静默升级，禁止修改用户助手以满足启动条件。详见[执行与回滚设计](../../../../openspec/changes/reuse-agent-sessions-for-collaboration-items/design.md)。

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
