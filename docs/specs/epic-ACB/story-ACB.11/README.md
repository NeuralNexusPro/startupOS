# ACB.11 单项补料重试与中断恢复

**状态** In Progress　 **优先级** P0　 **Owner** 协作运行时组

[构建 Agent 协作](../README.md) · [批量执行路线](../batch-execution.md) · 依赖 [ACB.6](../story-ACB.6/README.md)、[ACB.9](../story-ACB.9/README.md)、[ACB.10](../story-ACB.10/README.md)

## User Story

作为处理异常的用户，我希望只补充缺失资料或重试失败的那一张。宿主重启后，之前生成的模型仍在，未确认是否完成的任务不会被悄悄再做一次。

## 验收摘要

补料和重试回到原行，其他项保持不变。长耗时任务可续租，重启先核对既有回执，拒收旧尝试的迟到结果。取消后停止派发并保留历史。

## 文档导航

[需求和验收标准](requirements.md) · [交互](interaction.md) · [架构](architecture.md) · [实施任务](implementation.md) · [测试矩阵](testing.md)

## 变更历史

- 2026-12-25　开始 ACB11-T1。已核对不续租时的执行权失效、未决项占位和迟到提交。

- 2026-12-24　两项独立提案均已通过严格校验。两项均获批，按前置依赖顺序实施。
