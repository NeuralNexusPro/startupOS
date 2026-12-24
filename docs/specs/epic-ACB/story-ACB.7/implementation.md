# ACB.7 实施拆分

文件相对仓库根目录。任务按表中顺序推进，每项分别走一个 OpenSpec Proposal。各提案均已通过严格校验，实施进度和证据见对应任务清单。

| Task | 交付单元 | OpenSpec 提案 | 状态与任务 | 验收范围 |
|---|---|---|---|---|
| ACB7-T1 | 定义、校验与冻结执行方式 | [`define-collaboration-node-execution`](../../../../openspec/changes/define-collaboration-node-execution/proposal.md) | [代码已集成，待联合验收](../../../../openspec/changes/define-collaboration-node-execution/tasks.md) | AC1、AC3–6 |
| ACB7-T2 | 在现有检查器展示两项设置 | [`configure-flow-node-concurrency`](../../../../openspec/changes/configure-flow-node-concurrency/proposal.md) | [代码已集成，待联合验收](../../../../openspec/changes/configure-flow-node-concurrency/tasks.md) | AC1–6 |

## ACB7-T1 定义、校验与冻结执行方式

1. 在 `packages/core/src/lib/features/agent-collaboration/` 的 `types.ts`、`editor.ts`、`definition.ts`、`execution-plan.ts`、`run-binding.ts` 和 `index.ts` 打通缺省值、校验、读写和版本冻结。
2. 核对 `packages/core/src/modules/collaboration-runtime/facade/standalone-work-item-plan.ts` 和 `standalone-board.ts` 识别执行模式。未具备执行能力时明确拒绝，保持原路径可用。

## ACB7-T2 在现有检查器展示两项设置

1. 在 `packages/web/src/components/os/agent-collaboration/flow/Inspector.tsx` 与 `packages/web/src/store/agentCollaborationBuilderStore.ts` 实现切换、输入、出错定位和字段清理。
2. 核查 `packages/web/src/services/agent-collaboration/definitions.ts` 与 `packages/web/src/app/api/agent-collaborations/route.ts` 的透传和错误映射。联调前保持批量发布受运行端能力约束。
3. 在 `AgentCollaborationBuilder.tsx` 中将同一宿主能力传给本地校验和检查器。确认 `flow/index.tsx` 处理嵌套字段定位时能区分模式与上限，键盘保存和切换协作前保存均不能忽略未提交的非法输入。

## 迁移、兼容与回滚

旧版本缺省一次执行，历史无需批量改写。回滚先停新批量发布和发起，保留可识别新定义的读端，避免旧实现误把整批当成一项。

## 审查要点

检查草稿与发布的序列化往返、旧快照内容和请求覆盖。UI 不得把并发数写入画布布局或提示词。
