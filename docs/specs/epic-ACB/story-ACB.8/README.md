# ACB.8 按输入清单拆分子任务并关联产物

**状态** In Progress　 **优先级** P0　 **Owner** 协作运行时组

[构建 Agent 协作](../README.md) · [批量执行路线](../batch-execution.md) · 依赖 [ACB.7](../story-ACB.7/README.md)

## User Story

作为提交一批图纸的用户，我想一次交给分发 Agent，并且在任何时候都能查到每个模型来自哪一张图、哪一次建模。

## 验收摘要

20 个有效输入生成 20 个待执行子项。编号和输入版本固定，允许同名和乱序完成。每项只接收自己的产物，同一清单重复提交不会多建任务。

## 文档导航

[需求和验收标准](requirements.md) · [交互](interaction.md) · [架构](architecture.md) · [实施任务](implementation.md) · [测试矩阵](testing.md)

## 变更历史

- 2026-12-24　两项独立提案均已通过严格校验。清单接收、验收及子项登记已集成，每次尝试的文件授权已接入，正在实现整组产物的登记和回看。
