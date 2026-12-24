# ACB.6 架构设计

## 现状与影响模块

`packages/core/src/modules/collaboration-runtime/facade/task-board-projection.ts` 在独立协作视图用 `sessionId: runId` 表达运行，产物列表为空。`standalone-agent-worker.ts` 另有确定性会话标识。当前执行端在发送提示前确认真实会话，任务详情需要按尝试定位该会话。

## 数据、接口与状态

1. 保留原运行定位字段。按 `definitionId / runId / workItemId / itemId? / attemptId` 查账本绑定，返回可选的 `executionSession`，含 Agent 身份、会话 ID 和可用状态。普通交付省略子项 ID。
2. 单次工作项在认领时向 `workerAttempts` 追加记录，`attemptId` 等于本次认领操作号。启动后且发送提示前核对实际 Agent 与 `expectedSessionId`，写入 `confirmedAt` 与确认操作。失败和重试保留原记录。新记录未确认时禁止回退。旧账本仅在原认领、提交、确定性会话与归属均可核实时使用 `workerReceipt.sessionId`。
3. 经会话服务保留可回看的公开日志及合法工具展示回执。详情仅请求所选尝试，前端按当前运行、子项与尝试丢弃过期响应。重新打开历史不得调用 `launch`、`prompt` 或 `advance`。
4. 工作台从 `agent/presentation` 解析可信工具来源和资源，校验通过才展示模型。对无模型的普通 Agent 保留同样的会话入口。

### 公开记录与读取边界

执行中的 Worker 在发送提示前订阅模型事件，写到会话文件的独立可选字段 `workerHistory`。只保留最近 200 条公开事件，每条消息正文最多 4096 个字符。写入时合并连续更新，结束或失败时释放订阅并等待最后一次保存。公开事件不参与提示恢复。

`readStandaloneWorkerSession` 分开接收宿主已验证的访问上下文和尝试定位参数。运行门面复核冻结计划、操作记录和尝试，Agent 历史接口验证文件、用户、Agent 和真实会话。看板列表不加载历史，详情的 `executionSession` 提供可用状态与前次尝试编号。原有 `sessionId` 仍指向运行。

客户端用同一尝试的 `nextCursor` 作为下次查询的 `after`。切换尝试时重置游标，`truncated` 表示较早的事件已裁剪。客户端不能指定真实会话、用户或工具回执。返回 `unavailable` 时不创建或恢复会话。

### 宿主接入

Web 通过 `GET /api/collaboration/task-board/worker-session` 接收定位和可选游标。由本机同源浏览器发起，宿主按本地单用户 `default` 的冻结运行绑定授权。响应禁用缓存，成功返回公开记录，参数无效、来源不符和无法读取分别返回 400、403、404，响应正文统一为不可用。托管部署和反向代理未开放。看板旧入口对未授权的访问者隐藏会话摘要。

桌面通过 `window.electron.collaboration.readStandaloneWorkerSession(query)` 查询，返回相同的结果结构。仅允许本地首页和首页打开的原生看板主框架调用，返回前再次核对窗口和导航状态。不得经通用 IPC 转发或在拒绝后改用 Web 查询。

### 旧运行接口

`/api/agent-collaborations/runs` 在列表、详情和写入响应中按公开字段构造结果。`operations` 保留空数组，只有运行中交付返回用于恢复的当前 `claimOperationId`。保留冻结的执行配置、验收结果和证据引用，隐藏会话号、尝试与内部确认操作。Worker 异常原文可能包含预留会话号，运行操作报错、失败原因和看板对应的输出文案须同步处理。上述处理不修改账本，也不授权读取会话。

### 查看端订阅

看板通过 `workerSessionSelection` 从已授权的详情中选取当前或历史尝试。每个查看窗口单独创建 `createWorkerSessionReader()`。切换时取消旧订阅，并核对定位、Agent 和实际会话，丢弃迟到响应。桌面端查询被拒绝时不得回退到 HTTP。

查看端每 3 秒按游标读取，单次读取等待 15 秒后提示断线并尝试恢复。该时限只影响查看请求，执行中的任务继续运行。最多保留最近 200 条公开事件。定位不符或权限失效时清除记录和预览，模型引用还须核验会话、工具调用和导航目标。

## 性能与安全

运行与会话的归属均由服务端复核。订阅在关闭时释放，仅返回可展示内容，过滤系统提示、私有推理、未授权文件和凭据。复用工作台的来源和导航限制。

## 依赖方向与架构规约

看板组件 → Web 服务或桌面会话服务 → Core 运行门面与 Agent 公共接口。会话服务无需反向导入看板。Web 沿用 AppWindowManager、现有 React 组件与 Zustand，平台不引入建模依赖。

遵循 [AGENTS.md](../../../../AGENTS.md) 和[共用边界](../batch-execution.md#boundaries)。本文接口名称为设计建议，公共接口和持久化变更在对应实施提案中定稿。
