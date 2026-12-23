# Story OS.25 Agent 对话窗双侧栏与单行标题栏

布局、配置和独立工作区已实现，AC1 至 AC12 的自动化验证通过。Owner 为 Web 桌面交互。

作为使用 Agent 的用户，我希望能快速切换历史会话，在有结果时展开工作台，把其余空间用于对话。

验收覆盖单行标题栏、分组与收起、历史恢复、纯聊天无工作台、有效结果可重开及窄窗键盘操作。OS.25-T1 对应 redesign-agent-dialog-panels。

[需求](requirements.md) · [交互](interaction.md) · [架构](architecture.md) · [实施](implementation.md) · [测试](testing.md)

2026-12-23 根据截图、已确认的原型和工作台可选性要求创建。

2026-12-23 OS.25-T1 完成宿主、会话导航与按需工作台的集成验证。

2026-12-23 用户追加并确认 OS.25-T2，使用 Agent.md 配置工作台入口和欢迎语。提案为 configure-agent-dialog-presentation。验收包括入口三种模式、问候首段和无配置兼容性。

2026-12-23 OS.25-T2 完成配置接入和验证。参见[配置指南](../../../guides/agent-dialog.md)和[测试记录](testing.md)。

2026-12-23 用户确认 OS.25-T3，对应 separate-agent-workspace-and-workbench。独立打开文件工作区，常驻工作台等待工具结果，并为用户指定的本地三维助手开启常驻入口。

2026-12-23 OS.25-T3 已验证独立文件窗口、空工作台、模型预览和本机指定配置。见[工作台预览地址说明](../../../guides/agent-dialog.md#工作台如何找到预览页面)。
