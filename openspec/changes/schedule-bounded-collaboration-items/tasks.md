## 1. 实施工作包

按账本容量认领并安全合并结果，对应 ACB9-T1。提案获批后，每个源码工作包由指定子代理在独立任务分支和工作树中完成，范围含对应测试。每包提交改动清单、提交号、审查结果、测试输出及剩余风险。

- [x] 1.1 互斥代理（获批并满足前置任务后先行）。限改 Core 运行门面的 contract-execution-lock 及互斥测试。防止活锁被误删和原持有人误删继任者锁。验证并记录跨进程慢写、持有者切换、获取超时和异常释放。
- [x] 1.2 账本代理（依赖 1.1，串行）。限改 Core 运行门面的 contract-execution、子项类型与批量状态转换模块。原子认领、核验容量、合并兄弟项结果和拒收过期提交。验证并记录ACB.9-C2、C4、C6、C7 的并发屏障及完整性断言。
- [ ] 1.3 执行代理（依赖 1.2，串行）。限改 Core 运行门面的 standalone-run-executor 与 standalone-agent-worker。锁外处理独立调用和各类退出结果。验证并记录ACB.9-C1 至 C4、C6、C7 的启动数、失败分类和兄弟项保留。

## 2. 集成与交付

- [ ] 2.1 集成人（依赖全部 1.x，串行）。逐包审查并合入提案分支，每次重跑受影响用例。记录合并提交和结果，更新任务证据、Story、两处变更记录和涉及的公共契约规约。
- [ ] 2.2 验证人（依赖 2.1，串行）。创建目标“通过 ACB.9 中定义的测试 case”，运行[测试矩阵](../../../docs/specs/epic-ACB/story-ACB.9/testing.md)中本任务的 AC1–4、AC6–7 和受影响回归。记录实际执行的命令、提交、环境、结果和留给后续任务的用例，不以模拟结果替代实机证据。
- [ ] 2.3 集成人（依赖 2.2，串行）。记录 `openspec validate schedule-bounded-collaboration-items --strict`、`pnpm lint`、`pnpm lint:boundaries`、`node scripts/check-architecture-boundaries.cjs --self-test` 和 `node scripts/expand-core-exports.cjs --verify` 的结果。
- [ ] 2.4 发布负责人（依赖 2.3，串行）。经用户明确同意后按授权范围提 PR 和合并，记录目标分支与合并提交。确认合并后清理已合入的工作树和分支，部署后按流程归档。

## 实施证据

- 1.1　提交 `069a8530` 合入 `449d1b2d`。新增 11 项互斥测试，Core 153 项、Web 96 项通过。三进程慢写和持有者切换验证通过，6 进程 300 次写入无丢失。崩溃遗留锁保守拒绝，详见[测试矩阵](../../../docs/specs/epic-ACB/story-ACB.9/testing.md)。
- 1.2　提交 `66fb3263` 合入 `d7a88d18`。新增 15 项账本测试，Core 168 项、Web 96 项通过。双宿主竞争同一份 20 项清单，峰值为 4，18 项已提交，2 项单独记录异常。补位和异常分类由测试宿主触发，详见[测试矩阵](../../../docs/specs/epic-ACB/story-ACB.9/testing.md)。
