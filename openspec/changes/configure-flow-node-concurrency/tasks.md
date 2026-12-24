## 1. 实施工作包

在现有检查器展示两项设置，对应 ACB7-T2。提案获批后，每个源码工作包由指定子代理在独立任务分支和工作树中完成，范围含对应测试。每包提交改动清单、提交号、审查结果、测试输出及剩余风险。

- [x] 1.1 状态代理（获批且 ACB7-T1 就绪，与 1.2 可并行）。限改 Web 的 store/agentCollaborationBuilderStore.ts。处理切换、清除、撤销及节点隔离。验证并记录ACB.7-C1、C2、C5 的布局与配置往返。
- [x] 1.2 服务代理（获批且 ACB7-T1 就绪，与 1.1 可并行）。限改 Web 的 services/agent-collaboration/definitions.ts 和定义 API 响应适配。传递可信能力和结构化字段错误。验证并记录ACB.7-C3、C6 的拒绝路径和旧响应兼容。
- [ ] 1.3 界面代理（依赖 1.1 和 1.2，串行）。限改 Web 的 components/os/agent-collaboration/flow 和同级 AgentCollaborationBuilder.tsx。将宿主能力传给本地校验和检查器，接入输入、聚焦与回显。验证并记录 ACB.7-C1 至 C6 的界面断言、两个尺寸、快捷键保存与错误聚焦。

## 2. 集成与交付

- [ ] 2.1 集成人（依赖全部 1.x，串行）。逐包审查并合入提案分支，每次重跑受影响用例。记录合并提交和结果，更新任务证据、Story、两处变更记录和涉及的公共契约规约。
- [ ] 2.2 验证人（依赖 2.1，串行）。创建目标“通过 ACB.7 中定义的测试 case”，运行[测试矩阵](../../../docs/specs/epic-ACB/story-ACB.7/testing.md)中本任务的 AC1–6 和受影响回归。记录实际执行的命令、提交、环境、结果和留给后续任务的用例，不以模拟结果替代实机证据。
- [ ] 2.3 集成人（依赖 2.2，串行）。记录 `openspec validate configure-flow-node-concurrency --strict`、`pnpm lint`、`pnpm lint:boundaries`、`node scripts/check-architecture-boundaries.cjs --self-test` 和 `node scripts/expand-core-exports.cjs --verify` 的结果。
- [ ] 2.4 发布负责人（依赖 2.3，串行）。经用户明确同意后按授权范围提 PR 和合并，记录目标分支与合并提交。确认合并后清理已合入的工作树和分支，部署后按流程归档。

## 实施证据

- 1.2　提交 `c6721709`，功能分支对应 `c29144aa`。定义接口和服务新增 12 项。提案分支 Web 测试加服务目录后 8 个文件、57 项通过。功能分支 Web 合并回归 306 项通过，另跑服务测试 10 项通过，Web 类型诊断未增加。
- 1.1　提交 `e929061a` 与服务适配合入 `e5cba3ce`。提案回归 9 个文件、78 项通过，含 21 项新增输入状态用例。功能分支 `a120bc6d` 的 Web 扩展回归 347 项通过，未新增类型错误。
