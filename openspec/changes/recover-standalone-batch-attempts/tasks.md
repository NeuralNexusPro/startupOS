## 1. 实施工作包

续租、取消和重启核对，对应 ACB11-T1。提案获批后，每个源码工作包由指定子代理在独立任务分支和工作树中完成，范围含对应测试。每包提交改动清单、提交号、审查结果、测试输出及剩余风险。

- [x] 1.1 账本代理（依赖 ACB9-T1 和 ACB9-T2，先行）。限改 Core 的 contract-execution、尝试与核对命令类型。实现持有者校验、续租、取消优先和幂等恢复提交。验证并记录ACB.11-C3、C4、C6 的假时钟、重复核对及取消竞争。
- [x] 1.2 执行代理（依赖 1.1，串行）。限改 Core 的 standalone-run-executor、standalone-board 和运行门面 index。负责定时续租、锁外停止和原回执核对。验证并记录ACB.11-C3 至 C6 的中断注入、退出证明与持续占位。
- [x] 1.3 Web 代理（依赖 1.2，与 1.4 可并行）。限改 Web 的 runs 命令路由、请求解析和协作宿主接入。分离受控恢复、取消和只读查询。验证并记录ACB.11-C4 至 C6 的请求重放和 GET 零写入。
- [ ] 1.4 桌面代理（依赖 1.2，与 1.3 可并行）。限改 桌面 collaboration-service、协作命令 IPC 和主进程启动接入。组装恢复与停止能力。验证并记录重启两次、非法 IPC、未确认停止和旧凭据拒绝。

## 2. 集成与交付

- [ ] 2.1 集成人（依赖全部 1.x，串行）。逐包审查并合入提案分支，每次重跑受影响用例。记录合并提交和结果，更新任务证据、Story、两处变更记录和涉及的公共契约规约。
- [ ] 2.2 验证人（依赖 2.1，串行）。创建目标“通过 ACB.11 中定义的测试 case”，运行[测试矩阵](../../../docs/specs/epic-ACB/story-ACB.11/testing.md)中本任务的 AC3–6 和受影响回归。记录实际执行的命令、提交、环境、结果和留给后续任务的用例，不以模拟结果替代实机证据。
- [ ] 2.3 集成人（依赖 2.2，串行）。记录 `openspec validate recover-standalone-batch-attempts --strict`、`pnpm lint`、`pnpm lint:boundaries`、`node scripts/check-architecture-boundaries.cjs --self-test` 和 `node scripts/expand-core-exports.cjs --verify` 的结果。
- [ ] 2.4 发布负责人（依赖 2.3，串行）。经用户明确同意后按授权范围提 PR 和合并，记录目标分支与合并提交。确认合并后清理已合入的工作树和分支，部署后按流程归档。

## 实施证据

- 1.1　任务 `a80e61f5` 合入 `d9906b21`。Story 矩阵 Core 276 项、Web 120 项及 ACB.9 回归通过。独立验证 35 分钟、重放、过期与取消共 5 个场景。详见[测试记录](../../../docs/specs/epic-ACB/story-ACB.11/testing.md)。
- 1.2　任务 `d6d563c9` 合入 `a0539c2f`，功能分支 `f87539ab`。新增监督测试 21 项，四项并发跨 37.5 分钟各续租 15 次。另在五个中断点分别退出进程、连续重启两次，未重复执行。详见[测试矩阵](../../../docs/specs/epic-ACB/story-ACB.11/testing.md)。
- 1.3　任务 `f0a8314a` 合入 `d565d247`。Core 317 项、Web 148 项通过。另用本机 HTTP 回环请求验证断开连接、取消与重放、两次宿主重建、三次只读查询和单项核对。只有可信退出证明释放占用，两个已提交文件的摘要均一致。见 [ACB.11 测试记录](../../../docs/specs/epic-ACB/story-ACB.11/testing.md)。
