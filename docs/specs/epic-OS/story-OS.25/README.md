# Story OS.25 Agent 对话窗的会话导航与可选工作台

负责人为 Web 桌面交互。已实现并通过定向验证，待实机复验和 PR 审查。

作为 Agent 用户，我希望快速切换历史会话、按需预览工具结果，并在独立窗口中查看文件。验收覆盖单行标题栏、两侧面板、会话恢复、工作台模式、欢迎语和预览操作。

[需求](requirements.md) · [交互](interaction.md) · [架构](architecture.md) · [实施](implementation.md) · [测试](testing.md) · [配置指南](../../../guides/agent-dialog.md)

## 变更记录

2026-12-23 完成以下四项改动。此前合入本地 `dev` 的改动已撤回，当前差异保留在 `feature/agent-dialog-workbench`，尚未提交 PR。

- [OS.25-T1 会话导航与单行标题栏](../../../../openspec/changes/redesign-agent-dialog-panels/proposal.md)
- [OS.25-T2 工作台模式与欢迎语](../../../../openspec/changes/configure-agent-dialog-presentation/proposal.md)
- [OS.25-T3 独立工作区和模型预览](../../../../openspec/changes/separate-agent-workspace-and-workbench/proposal.md)
- [OS.25-T4 区分收起工作台与关闭预览](../../../../openspec/changes/distinguish-workbench-preview-controls/proposal.md)
