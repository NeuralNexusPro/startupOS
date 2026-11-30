# Story 0.8: Pi Runtime 1.x 升级兼容性与迁移

**Epic:** 0 — 技术架构实施层 / Pi Agent 核心调度系统
**状态:** Planning
**优先级:** High
**Owner:** Platform Runtime
**创建 / 更新:** 2026-11-29

## 用户故事

作为 OriginOS Runtime 维护者，我希望在不破坏 Agent、Goal、工具、会话恢复或桌面打包的前提下，评估并迁移到受支持的 Pi 1.x 版本，以获得上游长期会话、compaction 和 provider 修复，而不是继续锁定在 0.80.10。

## 已确认事实

- 当前依赖为 `@earendil-works/pi-agent-core`、`pi-ai`、`pi-coding-agent`、`pi-tui` 的 `0.80.10`，并有两个针对该精确版本的 patch。
- 当前 `pi-agent-goal@2026.7.18` 的 peer 范围是 `pi-coding-agent >=0.80.5 <0.81.0`，因此不能与 Pi 1.x 直接共存。
- 上游当前发布 `@earendil-works/pi-agent-core@1.7.0`；其间已修复 compaction/branch-summary 路由、重试、长会话加载与部分上下文估算问题，但 0.81、0.82 起存在 SessionStorage、streamFn 和工具上下文等破坏性 API 变化。

## 简要验收

- [ ] 输出可审计的 `0.80.10 → 1.x` API / 打包 / Goal 扩展兼容矩阵与升级决策记录。
- [ ] 在隔离分支和 lockfile 中完成最小升级 spike；主线依赖在决策前不变。
- [ ] 选定可行路径后，所有核心 Agent 类型、Goal 生命周期、Windows/macOS 包和运行时包校验通过。
- [ ] 若 Goal 无上游兼容版本，明确采用迁移、替换或受控 fork 的决策；禁止以 peer 忽略方式发布。

## 文档导航

- [需求](./requirements.md)
- [交互](./interaction.md)
- [架构](./architecture.md)
- [实施](./implementation.md)
- [测试](./testing.md)
- [Story 0.7](../story-0.7/README.md)

## 依赖与边界

- 前置：Story 0.7 的跨平台桌面包验证收尾。
- 与 OS.23 独立：OS.23 先在 0.80.10 上修复 OriginOS 的预算投影；本 Story 评估升级后可采用的上游能力。
- 任何包升级均在 `packages/agent` 适配层收敛；Core/Web/Desktop 不得直接绑定 Pi 私有 API。

## 变更历史

| 日期 | 变更 |
| --- | --- |
| 2026-11-29 | 基于长会话稳定性调研创建，明确与 OS.23 分离 |
