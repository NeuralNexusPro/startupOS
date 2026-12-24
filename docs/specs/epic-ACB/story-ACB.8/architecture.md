# ACB.8 架构设计

## 现状与影响模块

`board-request.ts` 接收单次要求，`standalone-agent-worker.ts` 当前归还会话 ID 与文字证据。`standalone-work-item-plan.ts` 从已发布计划建立固定工作项，直接把 20 项追加为顶层工作项会破坏冻结计划校验。

## 数据、接口与状态

建议分为三类记录，字段名仅用于说明职责。

| 记录 | 最小信息 | 写入者 |
|---|---|---|
| 清单 | schemaVersion、batchId、entries 中的 sourceKey、displayName、inputRef、digest，另列 exclusions | 分发工具交付，平台复核并计算清单摘要 |
| 子项 | runId、workItemId、itemId、ordinal、sourceKey、inputRef、digest、revision | 平台在清单验收后一次创建 |
| 尝试 | attemptId、operationId、sessionId、status、artifactRefs、evidenceRef | 运行时从当前执行及可信工具回执记录 |

沿用 `binding.json` 的单次要求和请求幂等索引。短引用只是查找线索，服务端绑定原所有者和输入授权。受信工具返回结构化清单或可解析的受控引用，必须关联分发节点的实际会话、操作和已验收证据。用户文本不能直接构造有效清单。

在冻结的逐项节点下增加可选子项集合。`inspectStandaloneRun` 继续严格比对顶层计划，并校验子项数量、键、归属和摘要。以运行、交付、清单摘要与来源键稳定分配子项标识，按子项和尝试隔离相对产物目录。提交时核对当前尝试、输入摘要、文件引用和来源，多个文件归为同一次提交。

## 性能与安全

一次校验并持久化整份清单，禁止逐行边写边派发。真实路径、引用归属和文件摘要在使用时复查。目录授权、链接和路径穿越由有权读取的工具与宿主共同约束。平台不解析 CAD 文件。

## 依赖方向与架构规约

Core 运行门面 → Agent 公共工具回执接口与协作定义门面 → 本地文件。沿用 JSON 账本，业务工具与文件留在本地 Agent 目录，宿主构建和测试不依赖私有资产。

遵循 [AGENTS.md](../../../../AGENTS.md) 和[共用边界](../batch-execution.md#boundaries)。本文接口名称为设计建议，公共接口和持久化变更在对应实施提案中定稿。
