# 测试 - Story OS.23

**最后更新:** 2026-11-29

## 自动化验收

| 用例 | 类型 | 断言 |
| --- | --- | --- |
| `context-budget.test.ts`：9 条、每条 80k 字符的工具结果 | 单元 | 即使消息数低于 20 也在 provider 调用前投影；总估算不超过预算 |
| `context-budget.test.ts`：并行 tool call/result | 单元 | 保留或移除完整组，不产生孤立协议消息 |
| `context-budget.test.ts`：失败、纠偏和当前任务 | 单元 | pinned 信息始终保留且顺序正确 |
| `context-budget.test.ts`：大文档/PDF 工具结果 | 单元 | 投影含受限摘要、工具 ID 和截断说明，原数组未变 |
| `agent.test.ts`：连续 30 prompt | 集成 | `[Working Summary]` 不进入持久 state，diagnostic 可读取 |
| `agent.test.ts`：模拟 context-length 错误 | 集成 | 只重试一次更紧投影；第二次失败产生结构化失败 |
| session restore / persistent agent 测试 | 集成 | 新旧会话均可恢复，未知 diagnostic 字段被安全忽略 |
| worker runtime 测试 | 集成 | worker 与 in-process Agent 使用同一预算策略 |

## 手工验证

1. 用 Skill 连续读取大文档、列目录、执行工具超过 30 轮，确认日志出现一次预算诊断而 UI 不显示内部 summary。
2. 在 Project Agent 与 RoleAgent 中重复该流程，切换会话后确认完整原始会话仍在历史中。
3. 触发 provider 的上下文超限（测试模型或 mock），确认用户只看到可恢复说明，重试不会重复历史消息。

## 命令

```bash
pnpm --filter @originos/core test -- context-budget recent-trace-compression agent-token-estimate
pnpm --filter @originos/core test -- agent persistent-agent session-restore
pnpm lint:boundaries
node scripts/expand-core-exports.cjs --verify
```

## 完成门槛

- 所有新增定向测试通过，且现有 long-session / cross-entry-loop-protection 测试不回归。
- 日志样本证明 projection 在 token 压力下触发，而不是仅在消息数大于 20 时触发。
- Windows 与 macOS 开发态会话 smoke test 无消息重复、无崩溃。
