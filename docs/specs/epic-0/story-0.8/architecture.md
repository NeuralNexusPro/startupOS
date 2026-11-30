# 架构 - Story 0.8

**最后更新:** 2026-11-29

## 原则

`packages/agent` 是唯一可以感知 Pi 主版本与上游 export 变化的 workspace 边界。Core 只能依赖 `@originos/pi-agent-adapter` 已声明的 public API；Web/Desktop 通过 `@originos/core/...` 的显式 export 消费运行时能力。

```mermaid
flowchart TD
  Pi[受控 @earendil-works/pi 1.x] --> Adapter[packages/agent\n@originos/pi-agent-adapter]
  Adapter --> Core[packages/core\nOriginOSAgent / runtimes]
  Core --> Desktop[packages/desktop main]
  Core --> Web[packages/web]
```

## 迁移面

| 面 | 当前风险 | 迁移规则 |
| --- | --- | --- |
| `Agent` / 流循环 | streamFn、event 类型变化 | adapter 归一化后再导出 |
| `SessionStorage` | 0.81 开始 API 变化 | 先适配 JSON 会话投影，旧文件格式不改写 |
| 工具 | 0.82 context-aware harness tools | OriginOS registry 继续持有工具 context，adapter 转译 |
| compaction | 版本间运行时行为不同 | 只作为 OS.23 投影之后的第二道保护 |
| Goal | 当前扩展 peer 阻断 | 先完成版本化兼容决策，不能旁路 |
| package | patch、CJS bundle、ASAR、pnpm 链接 | 使用真实最终 layout 校验，禁止只在源码 node_modules 通过 |

## 数据与安全

- 不迁移或删除用户会话、任务、记忆、本体或技能文件。
- 新 Runtime 不得允许 tool contract 绕过 OriginOS 权限、action gate 或工作目录围栏。
- Patch 仅用于可复现且有回归测试的上游缺陷；升级后必须重新计算 patch hash / package fingerprint。

## AGENTS.md 符合性

- 使用 pnpm workspace、TypeScript 与本地文件存储，不引入数据库或新服务。
- 不新增跨包相对导入；新增 core 暴露必须列入显式 `exports` 白名单。
- 上游 API 差异留在 adapter，避免 Core、Desktop、Web 与 Pi 形成反向或循环依赖。
