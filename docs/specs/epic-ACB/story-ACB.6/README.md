# ACB.6 从任务看板查看执行会话与模型

**状态** Review　 **优先级** P0　 **Owner** 协作构建组

[构建 Agent 协作](../README.md) · [批量执行路线](../batch-execution.md) · 依赖 [ACB.3](../story-ACB.3/README.md)、[ACB.5](../story-ACB.5/README.md)

## User Story

作为任务发起人，我想从看板打开某张图对应的 Agent 会话，运行时看执行进度，结束后检查三维模型，排查失败时也能回看当次记录。

## 验收摘要

普通交付和逐项任务共用一个「查看执行会话」入口。切换图纸、重试、重启后均可定位正确的执行记录。找不到可信会话时明确说明原因。

## 文档导航

[需求和验收标准](requirements.md) · [交互](interaction.md) · [架构](architecture.md) · [实施任务](implementation.md) · [测试矩阵](testing.md)

## 变更历史

- 2026-12-24　两项独立提案均已通过严格校验。绑定、Web 与桌面查询、旧接口字段限制已集成，只读服务和会话展示已接入，双文件模型回执已复测，看板入口已集成。C1–C5 联合验收通过，范围和环境见测试矩阵。
