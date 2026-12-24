## 1. 实施工作包

生成阶段汇总并按原门控正式交接，对应 ACB10-T2。提案获批后，每个源码工作包由指定子代理在独立任务分支和工作树中完成，范围含对应测试。每包提交改动清单、提交号、审查结果、测试输出及剩余风险。

- [x] 1.1 统计代理（依赖 ACB10-T1，先行）。限改 Core 运行门面中的阶段统计、集合证据模块和测试。构建稳定轮次和完整性检查，区分缺料与未决状态。验证并记录ACB.10-C3、C4、C6 的重连、缺口和失效引用。
- [ ] 1.2 交接代理（依赖 1.1，串行）。限改 Core 的 contract-execution、standalone-board 和 standalone-run-executor。复用原验收并接入正式汇总认领与单独重试。验证并记录ACB.10-C5、C7、C8 的并发重复推进、自动交接、汇总重试和旧审批失效。

## 2. 集成与交付

- [ ] 2.1 集成人（依赖全部 1.x，串行）。逐包审查并合入提案分支，每次重跑受影响用例。记录合并提交和结果，更新任务证据、Story、两处变更记录和涉及的公共契约规约。
- [ ] 2.2 验证人（依赖 2.1，串行）。创建目标“通过 ACB.10 中定义的测试 case”，运行[测试矩阵](../../../docs/specs/epic-ACB/story-ACB.10/testing.md)中本任务的 AC3–8 和受影响回归。记录实际执行的命令、提交、环境、结果和留给后续任务的用例，不以模拟结果替代实机证据。
- [ ] 2.3 集成人（依赖 2.2，串行）。记录 `openspec validate finalize-collaboration-batch-deliveries --strict`、`pnpm lint`、`pnpm lint:boundaries`、`node scripts/check-architecture-boundaries.cjs --self-test` 和 `node scripts/expand-core-exports.cjs --verify` 的结果。
- [ ] 2.4 发布负责人（依赖 2.3，串行）。经用户明确同意后按授权范围提 PR 和合并，记录目标分支与合并提交。确认合并后清理已合入的工作树和分支，部署后按流程归档。

## 实施证据

- 1.1　任务 `d3fbaf33` 合入 `93a48fd2`，功能分支 `955b7eea`。Core 296 项、Web 138 项通过。四个读者重连、部分与全量产出、撤权和等长文件替换均已独立核对，详见[测试矩阵](../../../docs/specs/epic-ACB/story-ACB.10/testing.md)。

### 交接契约的实施范围

1.2 的父节点验收涉及 `contract-execution` 配套的类型、子项及父节点操作重放和 Worker 尝试校验。现有 `standalone-batch-ledger` 要求逐项父节点没有机器或审批回执，`standalone-worker-attempt` 把已生成清单的父节点固定为运行中。实施时同步校验新增父交付状态和真实集合证据，保留旧运行的重放约束。只变更 Core 协作运行门面及其测试。
