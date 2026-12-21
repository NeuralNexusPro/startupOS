## Why

- epic-id: OS
- story-id: OS.23
- task-id: OS.23-T1
- owner: Agent Runtime
- 来源：[OS.23](../../../../docs/specs/epic-OS/story-OS.23/README.md)

工业图纸会话在工具执行成功后收到两次空 length 响应。原有按条数压缩和统一 128K 窗口无法反映大段 CAD 证据、工具定义和模型差异。需要每次模型调用之前计算压力，保留当前意图和可恢复证据。

## What Changes

- 按模型实际配置识别窗口，智谱官方 GLM-5.3-Flash 采用 1M。每次请求包含工具续轮，估算占用达 75% 时自动压缩。
- 只压缩发给模型的副本，按完整工具组保留最近结果，优先精简旧大结果。空 length 的一次既有恢复用更紧的预算。
- 非目标包括升级 Pi、重写长期记忆、改变工作流授权、修改图纸证据、变更用户界面或计费。

## Capabilities

### New Capabilities

- `pi-context-budget` 规范模型窗口、工具组预算和无损请求压缩。

### Modified Capabilities

无。

## Impact

限定 core 的 Pi Agent 集成层及测试，复用现有依赖和恢复机制，不改变存储、IPC、公共导出和桌面打包协议。集成测试通过后用开发版验证原会话。回退时恢复前一编译版本，保留会话及工具回执。
