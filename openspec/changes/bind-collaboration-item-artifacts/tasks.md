## 1. 实施工作包

隔离并核对每次执行的输入输出，对应 ACB8-T2。提案获批后，每个源码工作包由指定子代理在独立任务分支和工作树中完成，范围含对应测试。每包提交改动清单、提交号、审查结果、测试输出及剩余风险。

- [x] 1.1 执行隔离代理（获批且 ACB8-T1、ACB6-T1 就绪后先行）。限改 Core 的 standalone-run-executor、standalone-agent-worker 和文件授权模块。按项按尝试限制输入输出并核对工具来源。验证并记录ACB.8-C4、C5 同名文件、反序完成和链接越界。
- [ ] 1.2 归档代理（依赖 1.1，串行）。限改 Core 的 contract-execution、task-board-projection 及对应文件回执类型。成组写入可信引用，按尝试重验归属。验证并记录ACB.8-C4 至 C6 的换件、旧尝试、部分文件缺失和重启回看。

## 2. 集成与交付

- [ ] 2.1 集成人（依赖全部 1.x，串行）。逐包审查并合入提案分支，每次重跑受影响用例。记录合并提交和结果，更新任务证据、Story、两处变更记录和涉及的公共契约规约。
- [ ] 2.2 验证人（依赖 2.1，串行）。创建目标“通过 ACB.8 中定义的测试 case”，运行[测试矩阵](../../../docs/specs/epic-ACB/story-ACB.8/testing.md)中本任务的 AC4–6 和受影响回归。记录实际执行的命令、提交、环境、结果和留给后续任务的用例，不以模拟结果替代实机证据。
- [ ] 2.3 集成人（依赖 2.2，串行）。记录 `openspec validate bind-collaboration-item-artifacts --strict`、`pnpm lint`、`pnpm lint:boundaries`、`node scripts/check-architecture-boundaries.cjs --self-test` 和 `node scripts/expand-core-exports.cjs --verify` 的结果。
- [ ] 2.4 发布负责人（依赖 2.3，串行）。经用户明确同意后按授权范围提 PR 和合并，记录目标分支与合并提交。确认合并后清理已合入的工作树和分支，部署后按流程归档。

## 实施证据

- 1.1　提案分支快进至 `cc6fe0d0`，功能分支 `051768d7`。新增 15 项，提案回归 Core 176 项、Web 55 项通过。功能分支 Core 29 个文件、359 项通过。独立进程验证了隔离工具产生的文件，成组登记与再次授权读取由 1.2 联调。
