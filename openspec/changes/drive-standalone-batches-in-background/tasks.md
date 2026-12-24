## 1. 实施工作包

后台持续推进并滚动补位，对应 ACB9-T2。提案获批后，每个源码工作包由指定子代理在独立任务分支和工作树中完成，范围含对应测试。每包提交改动清单、提交号、审查结果、测试输出及剩余风险。

- [x] 1.1 调度代理（依赖 ACB9-T1，先行）。限改 Core 的 standalone-board、运行门面 index 及宿主循环模块。实现受控登记、按退出事件补位、休眠和唤醒。验证并记录ACB.9-C1 至 C7 的峰值、关闭观察端、异常隔离和重复唤醒。
- [ ] 1.2 Web 代理（依赖 1.1，与 1.3 可并行）。限改 Web 的 services/agent-collaboration、runs 路由及 useBoardRuns。组装长驻宿主并移除对页面补位的依赖。验证并记录断开连接后继续运行、无宿主时拒绝与只读请求无写入。
- [x] 1.3 桌面代理（依赖 1.1，与 1.2 可并行）。限改 桌面 collaboration-service 与主进程生命周期接入。负责登记、资源通知和关窗解耦。验证并记录关窗、重复 IPC、主进程退出和重开核对。

## 2. 集成与交付

- [ ] 2.1 集成人（依赖全部 1.x，串行）。逐包审查并合入提案分支，每次重跑受影响用例。记录合并提交和结果，更新任务证据、Story、两处变更记录和涉及的公共契约规约。
- [ ] 2.2 验证人（依赖 2.1，串行）。创建目标“通过 ACB.9 中定义的测试 case”，运行[测试矩阵](../../../docs/specs/epic-ACB/story-ACB.9/testing.md)中本任务的 AC1–7 和受影响回归。记录实际执行的命令、提交、环境、结果和留给后续任务的用例，不以模拟结果替代实机证据。
- [ ] 2.3 集成人（依赖 2.2，串行）。记录 `openspec validate drive-standalone-batches-in-background --strict`、`pnpm lint`、`pnpm lint:boundaries`、`node scripts/check-architecture-boundaries.cjs --self-test` 和 `node scripts/expand-core-exports.cjs --verify` 的结果。
- [ ] 2.4 发布负责人（依赖 2.3，串行）。经用户明确同意后按授权范围提 PR 和合并，记录目标分支与合并提交。确认合并后清理已合入的工作树和分支，部署后按流程归档。

## 实施证据

- 1.1　任务提交 `deae2bf7` 合入 `2ab73eed`。新增 16 项宿主测试，Core 202 项、Web 96 项通过。两进程各有 3 个名额时，节点峰值仍为 4。单次发起后调低和恢复容量，宿主自动继续分配。详见[测试矩阵](../../../docs/specs/epic-ACB/story-ACB.9/testing.md)。
- 1.3　任务提交 `267a9d02` 合入 `a74c02db`。桌面 236 项通过。Electron 实测 3 次重复推进只执行 20 项，所有窗口关闭后继续启动 16 项，重开账本不变。Core 关闭期间的派发竞态由 1.1 补测，详见[测试矩阵](../../../docs/specs/epic-ACB/story-ACB.9/testing.md)。
