# ACB.8 架构设计

## 现状与影响模块

`board-request.ts` 接收单次要求，`standalone-agent-worker.ts` 普通交付返回会话 ID 与文字证据。受信分发还返回结构化工具回执。`standalone-work-item-plan.ts` 从已发布计划建立固定工作项，直接把 20 项追加为顶层工作项会破坏冻结计划校验。

## 数据、接口与状态

分发回执已接入。子项和逐次尝试按以下结构继续实现。

| 记录 | 最小信息 | 写入者 |
|---|---|---|
| 清单 | schemaVersion、batchId、entries 中的 sourceKey、displayName、inputRef、digest，另列 exclusions | 分发工具交付，平台复核并计算清单摘要 |
| 子项 | runId、workItemId、itemId、ordinal、sourceKey、inputRef、digest、revision | 平台在清单验收后一次创建 |
| 尝试 | attemptId、operationId、sessionId、status、artifactRefs、evidenceRef | 运行时从当前执行及可信工具回执记录 |

沿用 `binding.json` 的单次要求和请求幂等索引。短引用只是查找线索，服务端绑定原所有者和输入授权。受信工具返回结构化清单或可解析的受控引用，必须关联分发节点的实际会话、操作和已验收证据。用户文本不能直接构造有效清单。

在冻结的逐项节点下增加可选子项集合。`inspectStandaloneRun` 继续严格比对顶层计划，并校验子项数量、键、归属和摘要。以运行、交付、清单摘要与来源键稳定分配子项标识，按子项和尝试隔离相对产物目录。提交时核对当前尝试、输入摘要、文件引用和来源，多个文件归为同一次提交。

### 授权与工具回执

宿主用 `createStandaloneBatchWorker(host)` 绑定用户、工具和授权函数。工作项须已认领并完成真实会话确认，分发在本次新会话内运行。模型可触发一次指定工具，参数由宿主提供。授权授予本次运行和工具操作后，`listInputs` 才可读取候选集。输入引用只作定位，禁止从聊天文本、工具自报路径或客户端推导权限。

工具使用 `manifest-only` 模式。平台按来源类别、授权引用和输入引用生成来源键，按工具返回的顺序校验每个有效项及排除项。每个候选输入须恰好出现一次。工具详情不进入公开事件。清单和来源摘要绑定可审阅的证据文本。

首次接纳必须用 `isCapturedStandaloneBatchReceipt` 验证本进程捕获的回执对象。重启后用 `verifyStandaloneBatchReceipt` 对照已确认尝试与账本证据复核，不能仅凭 JSON 内的自报摘要接纳新清单。

### 账本与重启

`CollaborationExecutionStore` 仅接受宿主注入的 `standaloneBatchHost`。首次提交核实原认领、会话、操作和工具回执。机器验收通过或已有人工标准获准后，在同一次账本替换中完成分发并在逐项父节点写入 `batch.items` 和 `materialize` 操作。父节点状态为 `running`，无普通执行租约。其他节点及冻结计划不扩展。

每个 `StandaloneBatchItem` 由运行、父工作项、清单摘要与来源键确定身份，序号从 1 开始。落盘时状态为 `pending`，版本为 0。重读时按原操作与回执核对顺序、成员、输入版本和排除记录。相同请求返回原快照，原批次号不能替换为另一份清单。

带 `artifact_exists` 的分发先在独立尝试目录准备清单，锁外核对内容，锁内复查版本与文件身份，再独占发布到契约路径。对外证据是计数与回执摘要，证据文件按摘要命名，不含会话号。重启只核对既有交付与账本，不根据目录残留补写子项。

## 性能与安全

一次校验并持久化整份清单，禁止逐行边写边派发。真实路径、引用归属和文件摘要在使用时复查。目录授权、链接和路径穿越由有权读取的工具与宿主共同约束。平台不解析 CAD 文件。

## 依赖方向与架构规约

Core 运行门面 → Agent 公共工具回执接口与协作定义门面 → 本地文件。沿用 JSON 账本，业务工具与文件留在本地 Agent 目录，宿主构建和测试不依赖私有资产。

遵循 [AGENTS.md](../../../../AGENTS.md) 和[共用边界](../batch-execution.md#boundaries)。本文接口名称为设计建议，公共接口和持久化变更在对应实施提案中定稿。
