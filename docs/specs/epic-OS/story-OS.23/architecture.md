# 架构 - Story OS.23

**最后更新:** 2026-12-22

## 设计

在 `packages/core/src/lib/integrations/pi-agent/` 增加无状态、纯函数的 context-budget 边界。`OriginOSAgent` 只编排预算、投影和日志；Desktop/Web 继续消费既有 Agent 事件与可选 metadata，不能复制预算规则。

```mermaid
flowchart TD
  A[agent.state.messages 原始历史] --> B[context-budget.ts 纯函数]
  S[stable prompt/session/recall/tool schemas] --> B
  B --> C[Projection + ContextBudgetDiagnostic]
  C --> L{需省略有效对话且可容纳摘要}
  L -->|否| D[Pi Agent convertToLlm / provider]
  L -->|是| H[复用或生成临时摘要，失败沿用规则投影]
  H --> D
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

## OS.23-T3

纯规则投影确定被省略的消息组。进程内 OriginOSAgent 仅在需要时以当前模型和鉴权执行一次有界、无工具、可取消的独立摘要请求。缓存属于单个 Agent，主请求的临时参考计入预算。失败沿用原投影，取消终止该轮。此扩展仅在现有 Pi 集成层内调用同层依赖，不增加跨层接口。

### L2 的触发与上限

规则投影仍然先处理大回执、临时召回和无效协议。只有预算要求省略带可见对话的有效组，且有空间容纳摘要时，才尝试 L2。生成失败时主请求使用原规则投影，不牺牲额外历史。

- 摘要调用复用当前模型和鉴权，不带工具。输入估算最多 12,000 token，包含摘要指令，输出上限取 1,024、模型输出上限和输入预算六分之一中的较小值，剩余空间不足时进一步收紧。少于 64 token 则跳过。
- 旧对话按首尾交替采样，每条过长文本取首尾片段，最后按原时间顺序排列。工具仅保留回执数量和失败数。隐藏提示、思考块、工具参数、原始回执及图片不进入摘要请求。采样和模型提炼都可能丢失细节。
- 为后续短追问预留最多 2,048 token 的空间。单个 Agent 仅保留一份摘要和覆盖范围、来源文本的哈希值。相同配置重建时可复用，切换模型、清空或替换历史时失效，恢复会话后按原文重建。
- 独立请求限时 12 秒，失败后 60 秒内不再请求摘要。取消会中止摘要和本轮主请求。上下文超限的收紧重试沿用规则处理。
- 在 `[LLM ContextBudget]` 的可选 `semanticCompaction` 字段查看 `generated`（生成）、`reused`（复用）和 `fallback`（回退）。不写入摘要正文。只执行规则或处于冷却期时省略该字段。

## OS.23-T4 窗口来源和预算

`server-config.ts` 在创建模型时确定可用的本地窗口。对使用自定义 OpenAI 兼容服务的会话，Pi 请求前按当前配置读取模型列表，用完整模型 ID 匹配有效的 `context_window` 或 `context_length`。两个值冲突取较小值。查询失败、无匹配或无总窗口时，用常见型号内置值及匹配的 Pi 注册表数据。均未知时按 512,000 估算。调用方直接提供的完整模型对象保留显式窗口。

- 鉴权、服务地址和模型切换必须隔离。只读查询限于当前服务，禁止跨地址重定向。短期缓存只留在内存，诊断记录取值和来源，不能包含凭证及网关响应正文。首次查询可能增加延时，不增加模型推理。
- 在 [OpenAI GPT-5.4](https://developers.openai.com/api/docs/models/gpt-5.4) 和 [GPT-5.5](https://developers.openai.com/api/docs/models/gpt-5.5) 等型号上，官方 API 规格与随项目安装的 Pi 版本存在差异。内置数据按完整型号维护，避免把同一系列的限额推断给所有变体。[Claude 的窗口清单](https://platform.claude.com/docs/en/build-with-claude/context-windows) 也区分了 1M 与 200K 型号。
- `maxTokens` 独立预留输出，安全余量为窗口的 5% 向上取整，最多 4,000。压缩阈值取窗口的 75% 向下取整和可用输入量的较小值。预留 16,384 输出时，512,000 的默认窗口对应 384,000 的压缩阈值。默认估算可能高于未收录模型的真实窗口，此时仍可能超限，沿用一次收紧重试。

文字按 UTF-8 字节数除以三向上取整，图片每张估计 1,600。这里的输入占用是本地估算，模型服务的实际计量可能不同。

### 派发与历史隔离

- 预算投影与 Pi 请求序列化使用同一轮解析出的上下文窗口。模型配置保留原值，防止短期查询结果变成永久配置。Pi 在发送前还会按窗口和输入估算限制输出，验收需要检查最终请求体。
- 助手消息中的用量对应产生该消息时的完整前缀。裁剪或替换前缀后，发送副本不能再用旧用量估计当前输入。原始消息保留真实用量供会话统计。
- 清空、恢复或替换历史会使旧轮次失效。若 Pi 还在执行，新的历史使用独立的 Pi 会话状态，隔离取消后追加的消息。历史失效信号还覆盖 Pi 主请求结束后的完成判定，迟到的判定不得触发续发或结束新轮次。
- 恢复时遵守助手消息的内部可见性标记。工具组按结构化失败和已有失败信号保留最近一次失败，截断回执仍要保留失败标识。摘要只接收工具状态计数。
