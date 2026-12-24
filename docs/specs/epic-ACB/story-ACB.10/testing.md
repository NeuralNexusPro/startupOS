# ACB.10 测试矩阵

**状态** 规划用例，尚未执行。目标是覆盖[全部验收标准](requirements.md)并保留现有路径的回归证据。

## 测试数据

一个带观察能力的测试 Agent、一个普通下游和一个未授权观察者。固定清单 20 项，准备部分产出和全量验收两套账本、重复版本事件及失效文件。

## 用例与断言

| 用例 | 对应标准 | 层次 | 操作与可核对结果 |
|---|---|---|---|
| ACB.10-C1 | AC1 | 集成 | 在启动首个 Worker 前停住，读取首帧。断言 20 个唯一 ID、0 份产物、0 次汇总模型调用。 |
| ACB.10-C2 | AC2 | 接口 | 模拟第 2 项多个文件引用，核对只有这一行变化，当前可读的文件与本项一致，无额外 Agent 推理调用。 |
| ACB.10-C3 | AC3 | 恢复 | 按 4、6、5、6 顺序投递版本，缺口触发重取。与直接读账本的结果逐行比对，替换尝试后旧产物不再可选。 |
| ACB.10-C4 | AC4 | 并发集成 | 检查本轮汇总键只有一份，待处理列表准确，检查普通下游和正式汇总调用数均为 0。 |
| ACB.10-C5 | AC5 | 自动交接 | 仅设机器检查，关闭工作台。最后一项检查通过前正式调用为 0，通过后自动变为 1。重复推进、查看和导出后仍为 1，全程无审批待办。 |
| ACB.10-C6 | AC6 | 接口与实机 | 校验失效引用不能读取正文，下载动作不改变账本。检查工作台沙箱策略保持原样，合法本地导出仍可用。 |
| ACB.10-C7 | AC7 | 故障注入 | 断开观察端再连，令正式汇总失败后手动重试，核对建模调用和已有候选摘要保持不变。 |
| ACB.10-C8 | AC8 | 既有审批回归 | 为建模节点开启人工确认。固定打开 A 的证据摘要与 revision，查看、导出后投递 B。核对抽屉仍为 A，旧请求无法批准 B，正式汇总调用为 0。复核 B 并通过后重复推进只执行一次。 |

## 自动化命令

在仓库根目录执行。实施时将本表用例补入对应测试目录，核对用例名和断言，目录内已有测试通过不能代替新增用例。

```bash
pnpm --filter @originos/core exec vitest run src/modules/collaboration-runtime/facade/__tests__/standalone src/modules/collaboration-runtime/facade/__tests__/task-board-projection src/lib/features/agent-collaboration/__tests__/delivery-gate src/lib/features/agent/__tests__/session-presentation
pnpm --filter @originos/web test src/components/os/task-board src/components/workbench src/app/api/collaboration/task-board
```

## 实机验证与剩余风险

使用本地汇总 Agent 在 Web 和 Electron 打开同一批次。先预览一份，再选多份保存或导出，断网后重连，对照工作台与原文件摘要。模拟观察者不能验证内嵌页面下载策略、真实授权和大文件保存。

## 结果记录

实施完成后创建目标“通过 ACB.10 中定义的测试 case”，逐项记录提交、环境、命令、结果、未覆盖项和证据。
