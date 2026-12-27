# ACB.7 在 Flow 节点配置按需并发

**状态** Review　 **优先级** P0　 **Owner** 协作构建组

[构建 Agent 协作](../README.md) · [批量执行路线](../batch-execution.md) · 依赖 [ACB.1](../story-ACB.1/README.md)、[ACB.2](../story-ACB.2/README.md)、[ACB.3](../story-ACB.3/README.md)

## User Story

作为协作创建者，我希望只在建模节点选择「按需并发」并填写最大并发数，换一批图时继续使用同一个 Flow。

## 验收摘要

默认按原方式执行一次。选择按需并发后，最大并发为 4 表示该次运行的这个节点同时最多处理 4 项。单项失败、逐项反馈和文件关联均使用平台默认规则。

## 文档导航

[需求和验收标准](requirements.md) · [交互](interaction.md) · [架构](architecture.md) · [实施任务](implementation.md) · [测试矩阵](testing.md)

## 变更历史

- 2026-12-25　C1–C6 本地联合验收通过。同一组三个输入，上限 1 时串行调用三次，切回执行一次后调用一次。真实宿主启用条件见测试矩阵。

- 2026-12-24　两项独立提案均已通过严格校验。运行契约与节点检查器已集成。宿主未开放批量执行时保持只读保护，实际调用次数随 ACB.9 验证。
