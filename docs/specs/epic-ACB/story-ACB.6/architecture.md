# ACB.6 架构设计

## 现状与影响模块

`packages/core/src/modules/collaboration-runtime/facade/task-board-projection.ts` 在独立协作视图用 `sessionId: runId` 表达运行，产物列表为空。`standalone-agent-worker.ts` 另有确定性会话标识。当前执行端在发送提示前确认真实会话，任务详情需要按尝试定位该会话。

## 数据、接口与状态

1. 保留原运行定位字段。按 `definitionId / runId / workItemId / itemId? / attemptId` 查账本绑定，返回可选的 `executionSession`，含 Agent 身份、会话 ID 和可用状态。普通交付省略子项 ID。
2. 单次工作项在认领时向 `workerAttempts` 追加记录，`attemptId` 等于本次认领操作号。启动后且发送提示前核对实际 Agent 与 `expectedSessionId`，写入 `confirmedAt` 与确认操作。失败和重试保留原记录。新记录未确认时禁止回退。旧账本仅在原认领、提交、确定性会话与归属均可核实时使用 `workerReceipt.sessionId`。
3. 经会话服务保留可回看的公开日志及合法工具展示回执。详情仅请求所选尝试，前端按当前运行、子项与尝试丢弃过期响应。重新打开历史不得调用 `launch`、`prompt` 或 `advance`。
4. 工作台从 `agent/presentation` 解析可信工具来源和资源，校验通过才展示模型。对无模型的普通 Agent 保留同样的会话入口。

## 性能与安全

运行与会话的归属均由服务端复核。订阅在关闭时释放，仅返回可展示内容，过滤系统提示、私有推理、未授权文件和凭据。复用工作台的来源和导航限制。

## 依赖方向与架构规约

看板组件 → Web 服务或桌面会话服务 → Core 运行门面与 Agent 公共接口。会话服务无需反向导入看板。Web 沿用 AppWindowManager、现有 React 组件与 Zustand，平台不引入建模依赖。

遵循 [AGENTS.md](../../../../AGENTS.md) 和[共用边界](../batch-execution.md#boundaries)。本文接口名称为设计建议，公共接口和持久化变更在对应实施提案中定稿。
