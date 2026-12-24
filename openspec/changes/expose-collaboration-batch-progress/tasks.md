## 1. 实施工作包

提供只读批次快照与增量更新，对应 ACB10-T1。提案获批后，每个源码工作包由指定子代理在独立任务分支和工作树中完成，范围含对应测试。每包提交改动清单、提交号、审查结果、测试输出及剩余风险。

- [x] 1.1 投影代理（获批且 ACB.6、ACB.8、ACB.9 相应接口就绪后先行）。限改 Core 的 task-board-projection、运行门面 index 与批次快照模块。校验直接依赖和主体，生成全量及版本视图。验证并记录ACB.10-C1 至 C3 的零派发、计数和断档重建。
- [ ] 1.2 宿主代理（依赖 1.1，与 1.3 可并行）。限改 Web 的 task-board 查询路由、文件授权服务及桌面受控文件适配。映射数据与受控引用，不增加通用文件访问能力。验证并记录ACB.10-C6 的授权失效及跨运行拒绝。
- [ ] 1.3 展示代理（依赖 1.1，与 1.2 可并行）。限改 Web 的 conversation-workbench 服务、任务详情与 WorkbenchSidebar。接入合法页面、按需加载与增量合并。验证并记录ACB.10-C1 至 C3、C6、C7 的开关窗和重连，保留实机导出证据。

## 2. 集成与交付

- [ ] 2.1 集成人（依赖全部 1.x，串行）。逐包审查并合入提案分支，每次重跑受影响用例。记录合并提交和结果，更新任务证据、Story、两处变更记录和涉及的公共契约规约。
- [ ] 2.2 验证人（依赖 2.1，串行）。创建目标“通过 ACB.10 中定义的测试 case”，运行[测试矩阵](../../../docs/specs/epic-ACB/story-ACB.10/testing.md)中本任务的 AC1–3、AC6–7 和受影响回归。记录实际执行的命令、提交、环境、结果和留给后续任务的用例，不以模拟结果替代实机证据。
- [ ] 2.3 集成人（依赖 2.2，串行）。记录 `openspec validate expose-collaboration-batch-progress --strict`、`pnpm lint`、`pnpm lint:boundaries`、`node scripts/check-architecture-boundaries.cjs --self-test` 和 `node scripts/expand-core-exports.cjs --verify` 的结果。
- [ ] 2.4 发布负责人（依赖 2.3，串行）。经用户明确同意后按授权范围提 PR 和合并，记录目标分支与合并提交。确认合并后清理已合入的工作树和分支，部署后按流程归档。

## 实施证据

- 1.1　任务 `1ca893ed` 合入 `c35cde17`，功能分支 `0643659d`。Core 240 项、Web 96 项通过。实测 20 行首帧、版本 9 仅第 2 行更新、断档恢复 20 行，核验失败不展示旧候选，零汇总调用。详见[测试矩阵](../../../docs/specs/epic-ACB/story-ACB.10/testing.md)。
