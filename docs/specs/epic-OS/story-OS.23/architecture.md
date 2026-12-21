# 架构 - Story OS.23

**最后更新:** 2026-12-21

## 设计

在 `packages/core/src/lib/integrations/pi-agent/` 增加无状态、纯函数的 context-budget 边界。`OriginOSAgent` 只编排预算、投影和日志；Desktop/Web 继续消费既有 Agent 事件与可选 metadata，不能复制预算规则。

```mermaid
flowchart TD
  A[agent.state.messages 原始历史] --> B[context-budget.ts 纯函数]
  S[stable prompt/session/recall/tool schemas] --> B
  B --> C[Projection + ContextBudgetDiagnostic]
  C --> D[Pi Agent convertToLlm / provider]
  C --> E[日志与最终消息 metadata]
  A --> F[既有持久化 JSON 会话]
```

OS.23-T1 先实现进程内的 `transformContext` 请求边界与诊断。每轮以当前模型为准，触发值取窗口的 75% 与扣除输出、安全余量后可用输入的较小值。智谱 GLM-5.3-Flash 采用 1,000,000，保留独立的输出配置。仅在发给模型的副本上缩短回执，保留工具名、调用标识和摘录。恢复时根据失败请求的实际或估算输入收紧一次预算，固定开销仍需满足安全上限。

## 模块与依赖

| 路径 | 责任 | 依赖方向 |
| --- | --- | --- |
| `packages/core/src/lib/integrations/pi-agent/context-budget.ts` | 估算、阈值、完整 trace 分组、投影与诊断类型 | Layer 1，仅 shared types |
| `.../recent-trace-compression.ts` | 迁移为 context-budget 的兼容门面或删除 | 同层，不能各自定义不同策略 |
| `.../core/agent.ts` | 调用 pure API、临时注入 working summary、记录诊断和一次重试 | Layer 1 → 同层公共 API |
| `.../token-usage.ts` | 统一安全的近似估算器 | 同层公共 API |
| `persistent-agent.ts` / worker adapter | 持久化可选诊断，不改变原始消息 | 上层消费 integration 公共 API |

不得从 core 导入 Web/Desktop；Desktop/Web 只能通过 `@originos/core` 已导出的公共类型/事件读取结果。若增加跨包导入，必须先补显式 core export。

## 核心类型

```ts
interface ContextBudget {
  contextWindow: number;
  maxOutputTokens: number;
  safetyReserveTokens: number;
  usableTokens: number;
  triggerTokens: number;
}

interface ContextBudgetDiagnostic {
  estimated: true;
  reason: 'within_budget' | 'pressure' | 'provider_context_error';
  budget: ContextBudget;
  partitions: Record<'stableSystem' | 'sessionContext' | 'toolSchemas' | 'turnRecall' | 'history', number>;
  retainedTokens: number;
  omittedTokens: number;
  oversizedToolResults: number;
  retryCount: 0 | 1;
}

interface ContextProjection {
  messages: AgentMessage[];
  ephemeralMessages: AgentMessage[];
  diagnostic: ContextBudgetDiagnostic;
}
```

## 算法约束

1. 计算总额后先处理单条大工具结果，再从旧到新移除可省略的历史，直到到达预算。
2. 工具调用与结果为原子组；当前任务、最近完整 trace、失败/约束为 pinned 区，不能被普通裁剪淘汰。
3. projection 不写入 `agent.state.messages`；working summary 只加入该次 `transformContext` 结果。
4. 遇到 provider context-limit 只允许一次更紧投影，避免重试循环。

## AGENTS.md 符合性

- 使用 TypeScript 与既有本地 JSON 会话，不引入数据库或服务端框架。
- 业务运行时留在 core integration 层；Web/Desktop 不承载压缩逻辑。
- 无循环依赖；跨 feature 只通过公共入口导入。
- 纯函数有 Vitest 覆盖，主线程不执行额外同步 I/O。
