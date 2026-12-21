# 实施 - Story OS.23

**最后更新:** 2026-12-22

## OS.23-T2 普通会话空回复恢复

在一次恢复请求期间记录工具校验结果，恢复提示要求核对必填项。结束时优先处理等待用户回答、主动停止或取消，再区分有效回复、参数失败和连续空回复。缺参提示仅展示安全工具名和字段名，允许在原会话继续。恢复状态随请求清理，同一轮只释放一次结束事件。保持原有任务运行时、调用参数校验和无进展保护阈值。

## OS.23-T1 请求前压缩

本次覆盖 OriginOSAgent 进程内请求，包括每次工具续轮、空 length 的一次收紧恢复和智谱模型窗口识别。原始会话保持不变。独立 worker 适配、持久化诊断和 UI 展示由后续任务负责。

## 实施顺序

1. 在现有长会话日志样本上建立 token 预算基线：记录稳定 prompt、session context、工具 schema、recall 和每条工具结果估算。
2. 新建 `context-budget.ts` 与定向测试，先实现预算、完整 trace 分组、oversize tool-result 摘要和 projection；不接入 Agent。
3. 将 `recent-trace-compression.ts` 的消息条数行为迁到新 pure API，保持现有测试中的工具协议保护语义。
4. 修改 `core/agent.ts`：在 provider 边界使用 projection；删除 `prompt()` 中对 `state.messages` 的 destructive compression 和持久工作摘要追加。
5. 为 context-limit provider 错误接入一次收紧投影重试，并对用户端映射为可恢复的普通消息。
6. 将 `ContextBudgetDiagnostic` 作为可选 metadata 贯通 PersistentAgent / worker 输出；补充脱敏日志。
7. 分别验证普通 Agent、Skill、RoleAgent、Project Agent 与多 Agent worker，最后运行架构边界和 core exports 检查。

## 文件级范围

| 操作 | 文件 |
| --- | --- |
| NEW | `packages/core/src/lib/integrations/pi-agent/context-budget.ts` 及测试 |
| MODIFY | `packages/core/src/lib/integrations/pi-agent/core/agent.ts` |
| MODIFY | `packages/core/src/lib/integrations/pi-agent/recent-trace-compression.ts` 及测试 |
| MODIFY | `packages/core/src/lib/integrations/pi-agent/token-usage.ts` / 类型与导出（若需要） |
| MODIFY | 会话持久化与 worker 适配中可选 diagnostics 传递点 |
| MODIFY | `packages/core/package.json` exports（仅当下游消费新类型时） |

## 兼容性与回滚

- 已存会话不迁移、不重写；诊断字段全为可选。
- 运行时开关保留为内部配置，首次发布可关闭新 projection 并回到现有安全截断；不得关闭工具协议完整性校验。
- 不修改 `@earendil-works/*` 版本、patch 或 `pi-agent-goal`。这些内容属于 Story 0.8。

## 审查重点

- 是否任何路径把 ephemeral summary 写回持久历史？
- 是否任意调度路径绕过 pure budget API？
- 被截断输出是否仍泄漏敏感内容或引用不存在的工具 ID？
- 是否把估算值误当 provider 真实 token usage？
