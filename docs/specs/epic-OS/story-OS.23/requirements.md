# 需求 - Story OS.23

**最后更新:** 2026-12-21

## 来源与问题陈述

用户反馈会话经常中断，怀疑上下文压缩没有有效控制体积。审计确认：现有压缩以 `messages.length > 20` 判断，而非实际 token；工作摘要写入历史；在最终 `convertToLlm` 中才执行尾部裁剪。该路径不能稳定处理大文档、PDF 文本、并行工具结果和长任务工具循环。

## 功能需求

### FR1：统一上下文预算

- 每次 provider 调用前，计算稳定 system prompt、会话上下文、工具 schema、turn recall、历史消息与本次用户输入的近似 token。
- 预算为 `contextWindow - maxOutputTokens - safetyReserve`；模型缺失窗口时使用已记录的安全默认值，并标记为估算。
- 达到上下文窗口的 75% 或安全输入预算时自动压缩，以较小值为准。禁止把超预算上下文直接发给 provider。智谱官方 GLM-5.3-Flash 使用 1,000,000 token 窗口，单次输出上限单独配置。

### FR2：无损会话、受控投影

- JSON 会话原文及 `agent.state.messages` 的长期记录不得因预发送压缩而删除或改写。
- 仅为本次 provider 调用生成 projection；下一轮从原历史与新的 checkpoint 重建。
- 工具调用和对应工具结果不可拆开；无法形成完整组的协议消息不得进入 projection。

### FR3：保留与摘要规则

- 必保留：当前用户请求、最近完成的用户-助手轮次、最近完整工具 trace、最近失败、用户/主管纠偏、运行时任务合约。
- 大工具输出只能以带工具名、调用 ID、长度和截断说明的受限摘要进入 projection；完整原文仍在会话记录中。
- 工作摘要为 ephemeral turn context，不写回历史，不得递归总结自身。

### FR4：诊断与失败体验

- 记录 `contextWindow`、预算、各分区估算、触发阈值、保留/丢弃条数与 token、超大工具结果数量及触发原因。
- Provider 返回 context-length 相关错误时，记录结构化代码并用一次更紧投影重试；仍失败时向会话输出“上下文过大，已保留当前任务，可继续重试”的用户可理解提示，不能只显示内部错误码。
- 日志中不得记录密钥、原始敏感工具输出或完整用户文本。

## 验收标准

### AC1：少量大消息触发预算投影

**Given** 历史少于 20 条但含一个超过预算 40% 的工具结果
**When** Agent 发起下一次 provider 调用
**Then** token-aware projection 在调用前触发
**And** provider 收到的上下文小于安全预算，原始结果仍可从会话记录恢复。

### AC2：完整 trace 与约束被保留

**Given** 长会话包含工具调用/结果、失败和“不要重复”纠偏
**When** 预算投影发生
**Then** 最近完整 trace 与纠偏在 projection 中可见
**And** 不会出现孤立 toolResult 或孤立 toolCall。

### AC3：工作摘要不增长历史

**Given** 连续执行 30 个用户 turn
**When** 每 turn 都生成工作摘要
**Then** 持久消息中不存在上一轮注入的 `[Working Summary]`
**And** 历史增长只来自真实输入、模型输出和工具结果。

### AC4：压力可诊断

**Given** 触发阈值或 context-length provider 错误
**When** 会话完成或失败
**Then** 结构化预算诊断可在日志和最终消息 metadata 获得
**And** 用户得到非技术化的可恢复说明。

## 非功能与边界

- 预算计算和投影为纯 TypeScript，本地额外开销目标小于 20ms（不含已有 recall）。
- 不调用额外 LLM 来做基础压缩；语义摘要升级另行设计，不能使每 turn 成本翻倍。
- 不改变前端消息协议的既有必填字段；新诊断为可选 metadata。
- 不在本 Story 更换 Pi 依赖、重写 memory-core、调整 completion/goal 策略或改变工具权限。
