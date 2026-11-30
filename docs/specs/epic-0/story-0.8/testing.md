# 测试 - Story 0.8

**最后更新:** 2026-11-29

## 阶段门禁

| 阶段 | 检查 | 通过条件 |
| --- | --- | --- |
| 准入 | `pnpm why`、peer matrix、patch inventory | 没有未解释的双 major、Goal 方案明确 |
| Adapter | `pnpm --filter @originos/pi-agent-adapter build` + export contract | 所有 OriginOS public export 可解析且类型稳定 |
| Core | OriginOSAgent / tool / persistent session / task runtime 定向 Vitest | 事件顺序、工具协议、会话恢复与 Goal 行为不回归 |
| Packaging | `test:pi-task-runtime-package`、`verify:pi-task-runtime`、`verify:win-package`、macOS 对等验证 | CJS/ASAR/unpacked 都从受控 layout 加载 |
| E2E | normal / Skill / Role / Project / multi-agent 会话 smoke | 真实流、错误显示、重开会话正确 |

## 必测场景

1. 旧会话恢复并继续工具调用。
2. 大工具结果和长会话 compaction；与 OS.23 的 token projection 一起运行。
3. `pi-agent-goal` 或获批替代物的创建、更新、完成、恢复与重复调用幂等性。
4. 受限工具、Windows 路径、WSL/PowerShell、macOS 与 Linux shell 环境。
5. 制品安装后（不是 repository node_modules）加载 adapter、pi-runtime 与 task runtime。

## 发布阻断

- peer dependency 被强制安装或同时出现 0.80/1.x 主版本。
- patch hash / controlled fingerprint 不匹配。
- 任何一个目标平台无法加载运行时，或应用启动后出现 `Cannot find module`。
- 未提供 Goal 兼容决策或端到端验证证据。
