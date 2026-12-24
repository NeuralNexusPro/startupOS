## 1. 实施工作包

接收受信清单并生成子项，对应 ACB8-T1。提案获批后，每个源码工作包由指定子代理在独立任务分支和工作树中完成，范围含对应测试。每包提交改动清单、提交号、审查结果、测试输出及剩余风险。

- [ ] 1.1 回执代理（获批且 ACB7-T1 就绪后先行）。限改 Core 的独立 Worker、协作清单类型和工具回执公共适配。定义结构化来源、输入授权与清单规范化。验证并记录ACB.8-C1、C2 的两种来源、伪造文本与重复键。
- [ ] 1.2 账本代理（依赖 1.1，串行）。限改 Core 运行门面的 standalone-work-item-plan、contract-execution 与清单校验模块。写入嵌套子项，复核冻结计划，拒绝覆盖。验证并记录ACB.8-C3、C6 的多进程提交、重启与损坏检测。

## 2. 集成与交付

- [ ] 2.1 集成人（依赖全部 1.x，串行）。逐包审查并合入提案分支，每次重跑受影响用例。记录合并提交和结果，更新任务证据、Story、两处变更记录和涉及的公共契约规约。
- [ ] 2.2 验证人（依赖 2.1，串行）。创建目标“通过 ACB.8 中定义的测试 case”，运行[测试矩阵](../../../docs/specs/epic-ACB/story-ACB.8/testing.md)中本任务的 AC1–3、AC6 和受影响回归。记录实际执行的命令、提交、环境、结果和留给后续任务的用例，不以模拟结果替代实机证据。
- [ ] 2.3 集成人（依赖 2.2，串行）。记录 `openspec validate materialize-collaboration-batch-items --strict`、`pnpm lint`、`pnpm lint:boundaries`、`node scripts/check-architecture-boundaries.cjs --self-test` 和 `node scripts/expand-core-exports.cjs --verify` 的结果。
- [ ] 2.4 发布负责人（依赖 2.3，串行）。经用户明确同意后按授权范围提 PR 和合并，记录目标分支与合并提交。确认合并后清理已合入的工作树和分支，部署后按流程归档。
