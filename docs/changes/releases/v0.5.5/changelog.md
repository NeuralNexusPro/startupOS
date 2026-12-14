# Changelog - v0.5.5

## 2026-12-09 — fix：防止运行中任务被空闲清理中断

**类型**：fix
**影响模块**：Pi Agent、长时间任务
**摘要**：修复任务执行超过空闲阈值时 Agent 被清理、随后报 `Cannot read properties of null (reading 'state')` 的问题。运行中的 Agent 不参与超时和数量上限清理，任务结束后才开始计算空闲时间。

**验证**：AgentManager 相关 6 项测试通过；架构扫描与 lint 通过。
