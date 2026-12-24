## 1. 实施工作包

保存真实会话绑定并提供只读查询，对应 ACB6-T1。提案获批后，每个源码工作包由指定子代理在独立任务分支和工作树中完成，范围含对应测试。每包提交改动清单、提交号、审查结果、测试输出及剩余风险。

- [x] 1.1 运行时代理（获批后先行）。限改 Core 运行门面下的 standalone-work-item-plan、contract-execution、standalone-agent-worker 和 standalone-run-executor。实现认领、启动确认和尝试历史，隔离静态计划与动态字段。验证并记录启动失败、重复确认、迟到回调、历史账本重开及认领冲突。
- [ ] 1.2 查询代理（依赖 1.1，串行）。限改 Core 运行门面的查询模块、task-board-projection、index 及 Agent 公共历史接口。按授权上下文返回有界公开事件和展示引用。验证并记录ACB.6-C1、C3 的数据隔离部分及 C4，确认只读无写入。
- [ ] 1.3 Web 代理（依赖 1.2，与 1.4 可并行）。限改 packages/web/src/app/api/collaboration/task-board/ 的查询适配。以宿主身份解析定位参数并映射只读响应。验证并记录ACB.6-C5 的跨运行拒绝、有效读取和账本前后字节。
- [ ] 1.4 桌面代理（依赖 1.2，与 1.3 可并行）。限改 packages/desktop/src/main/ 的协作查询服务与对应 IPC 边界。校验来源、身份和归属，保持普通会话所有权约束。验证并记录ACB.6-C5 的桌面侧拒绝与重启读取，以及普通助手历史回归。

## 2. 集成与交付

- [ ] 2.1 集成人（依赖全部 1.x，串行）。逐包审查并合入提案分支，每次重跑受影响用例。记录合并提交和结果，更新任务证据、Story、两处变更记录和涉及的公共契约规约。
- [ ] 2.2 验证人（依赖 2.1，串行）。创建目标“通过 ACB.6 中定义的测试 case”，运行[测试矩阵](../../../docs/specs/epic-ACB/story-ACB.6/testing.md)中本任务的 AC1、AC3–5 和受影响回归。记录实际执行的命令、提交、环境、结果和留给后续任务的用例，不以模拟结果替代实机证据。
- [ ] 2.3 集成人（依赖 2.2，串行）。记录 `openspec validate bind-standalone-worker-sessions --strict`、`pnpm lint`、`pnpm lint:boundaries`、`node scripts/check-architecture-boundaries.cjs --self-test` 和 `node scripts/expand-core-exports.cjs --verify` 的结果。
- [ ] 2.4 发布负责人（依赖 2.3，串行）。经用户明确同意后按授权范围提 PR 和合并，记录目标分支与合并提交。确认合并后清理已合入的工作树和分支，部署后按流程归档。

## 实施证据

- 1.1　提交 `35622050`。新增 14 项测试，覆盖首次认领、真实启动确认顺序、失败重试、迟到回调和旧回执核验。提案分支运行 ACB.6 Core 命令，9 个文件、60 项通过。公开历史和授权查询由 1.2 验证。
