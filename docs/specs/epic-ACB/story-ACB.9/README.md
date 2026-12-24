# ACB.9 限流调度、滚动补位与单项异常隔离

**状态** Planning　 **优先级** P0　 **Owner** 协作运行时组

[构建 Agent 协作](../README.md) · [批量执行路线](../batch-execution.md) · 依赖 [ACB.7](../story-ACB.7/README.md)、[ACB.8](../story-ACB.8/README.md)

## User Story

作为批量任务发起人，我希望平台始终在并发上限内处理图纸。哪张先结束就先补下一张，缺尺寸或失败的图不会拦住其他图。

## 验收摘要

20 项、上限 4 时最多 4 项同时执行。第 2 项先完成就启动第 5 项，无需等待第 1 项。关闭工作台后，只要运行服务仍在线，队列就能继续。

## 文档导航

[需求和验收标准](requirements.md) · [交互](interaction.md) · [架构](architecture.md) · [实施任务](implementation.md) · [测试矩阵](testing.md)

## 变更历史

- 2026-12-24　两项独立提案均已通过严格校验。两项均获批，按前置依赖顺序实施。
