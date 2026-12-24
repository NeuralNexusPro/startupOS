## 1. 实施工作包

定义、校验与冻结执行方式，对应 ACB7-T1。提案获批后，每个源码工作包由指定子代理在独立任务分支和工作树中完成，范围含对应测试。每包提交改动清单、提交号、审查结果、测试输出及剩余风险。

- [x] 1.1 契约代理（获批后先行）。限改 packages/core/src/lib/features/agent-collaboration/ 的 types、editor、definition 和 index。定义执行方式、字段定位、草稿与发布校验及默认关闭的宿主能力。验证并记录ACB.7-C1、C3 的非法值矩阵和 C6 的发布拒绝。
- [x] 1.2 计划代理（依赖 1.1，串行）。限改 Core 协作定义下的 execution-plan、run-binding 和运行门面的 standalone-work-item-plan、standalone-board、standalone-run-executor、contract-execution。冻结版本，在绑定、直接认领和推进前拒绝不受支持的逐项执行。验证并记录ACB.7-C4、C5 的计划语义及 C6 的零派发，真实逐项次数由 ACB.9 联调。
- [x] 1.3 接口代理（依赖 1.1，与 1.2 可并行）。限改 packages/web/src/app/api/agent-collaborations/route.ts 及对应测试。映射草稿与发布的校验错误，拒绝请求体覆盖宿主能力。验证并记录ACB.7-C3、C6 的直接请求失败和既有草稿保存。

- [ ] 1.4 接口联调（依赖 1.2、1.3）。仅调整 Web 定义接口同目录的 `runs/route.ts` 和对应测试。将 ACB.7-C6 的能力拒绝映射为有字段位置的校验失败，验证发起、重放、执行和推进无写入，保留真正的请求冲突和存储错误。

## 2. 集成与交付

- [ ] 2.1 集成人（依赖全部 1.x，串行）。逐包审查并合入提案分支，每次重跑受影响用例。记录合并提交和结果，更新任务证据、Story、两处变更记录和涉及的公共契约规约。
- [ ] 2.2 验证人（依赖 2.1，串行）。创建目标“通过 ACB.7 中定义的测试 case”，运行[测试矩阵](../../../docs/specs/epic-ACB/story-ACB.7/testing.md)中本任务的 AC1、AC3–6 和受影响回归。记录实际执行的命令、提交、环境、结果和留给后续任务的用例，不以模拟结果替代实机证据。
- [ ] 2.3 集成人（依赖 2.2，串行）。记录 `openspec validate define-collaboration-node-execution --strict`、`pnpm lint`、`pnpm lint:boundaries`、`node scripts/check-architecture-boundaries.cjs --self-test` 和 `node scripts/expand-core-exports.cjs --verify` 的结果。
- [ ] 2.4 发布负责人（依赖 2.3，串行）。经用户明确同意后按授权范围提 PR 和合并，记录目标分支与合并提交。确认合并后清理已合入的工作树和分支，部署后按流程归档。

## 实施证据

- 1.1　提交 `cd82dc2f`。新增 38 项契约测试，覆盖旧绑定键序、严格模式与上限、来源和默认拒绝。审查后在提案分支执行 ACB.7 的 Core 命令，5 个文件 73 项全部通过。运行计划冻结与发起保护留在 1.2。
- 1.3　提交 `41581db3`。草稿和发布的错误均返回字段位置。提案分支 ACB.7 Web 回归 7 个文件 45 项全部通过，新增 17 项。功能分支 Web 合并回归 23 个文件 297 项全部通过。
- 1.2（部分）　计划与绑定提交 `388896cc` 合入 `d0f16046`。普通与看板绑定、重放及版本隔离回归通过。Core 82 项、Web 45 项通过。工作项和运行门面仍在实施。
- 1.2　运行入口提交 `a8715b1d` 合入 `cb0452ec`，与计划提交 `388896cc` 一起验证。Core 92 项、Web 45 项通过，扩展 Core 136 项通过。功能分支 `4cd4d019` 同时核对会话确认，合并回归 480 项通过。逐项调用次数由 ACB.9 联调。
