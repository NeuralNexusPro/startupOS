## 1. 实施工作包

从看板复用会话和工作台，对应 ACB6-T2。提案获批后，每个源码工作包由指定子代理在独立任务分支和工作树中完成，范围含对应测试。每包提交改动清单、提交号、审查结果、测试输出及剩余风险。

- [x] 1.1 读取代理（获批且 ACB6-T1 就绪后先行）。限改 Web 的 services/agent-collaboration/board.ts 和只读查询适配。连接既有查询并处理取消及游标。验证并记录断线、返回顺序倒置和无写请求。
- [ ] 1.2 展示代理（依赖 1.1，与 1.3 可并行）。限改 Web 的 components/os/agent-dialog、components/workbench。隔离普通初始化，复用消息和受信模型预览。验证并记录ACB.6-C1、C2、C5 的零新建、失效模型和禁用输入。
- [ ] 1.3 看板代理（依赖 1.1，与 1.2 可并行）。限改 Web 的 components/os/task-board 和窗口入口登记。按定位打开窗口并保留选择，恢复焦点，隐藏无效选项。验证并记录ACB.6-C3、C4 和窄窗键盘操作。

## 2. 集成与交付

- [ ] 2.1 集成人（依赖全部 1.x，串行）。逐包审查并合入提案分支，每次重跑受影响用例。记录合并提交和结果，更新任务证据、Story、两处变更记录和涉及的公共契约规约。
- [ ] 2.2 验证人（依赖 2.1，串行）。创建目标“通过 ACB.6 中定义的测试 case”，运行[测试矩阵](../../../docs/specs/epic-ACB/story-ACB.6/testing.md)中本任务的 AC1–5 和受影响回归。记录实际执行的命令、提交、环境、结果和留给后续任务的用例，不以模拟结果替代实机证据。
- [ ] 2.3 集成人（依赖 2.2，串行）。记录 `openspec validate open-task-board-worker-sessions --strict`、`pnpm lint`、`pnpm lint:boundaries`、`node scripts/check-architecture-boundaries.cjs --self-test` 和 `node scripts/expand-core-exports.cjs --verify` 的结果。
- [ ] 2.4 发布负责人（依赖 2.3，串行）。经用户明确同意后按授权范围提 PR 和合并，记录目标分支与合并提交。确认合并后清理已合入的工作树和分支，部署后按流程归档。

## 实施证据

- 1.1　提案分支快进至 `04d81696`，功能分支对应 `0a0ee560`。新增 42 项只读订阅测试。提案分支合并回归 18 个文件、301 项，功能分支 Web 29 个文件、394 项通过。Web 类型检查未新增诊断。
