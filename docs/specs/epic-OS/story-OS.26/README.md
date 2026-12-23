# OS.26 助手窗口多会话并发与关闭确认

**状态**　已批准实施，集成验证中
**负责人**　Agent Runtime / Desktop UX
**所属 Epic**　[OS 交互基础](../README.md)

作为同时处理多个问题的助手用户，我希望在 A 等待回复时去 B 提问，回来能看到 A 的进度或答案。关窗前，我要知道哪些执行会停止，并能取消关闭。

## 验收摘要

- A、B 可以同时执行。切换、新建和最小化都保留执行，停止只影响所选会话。
- 侧栏反映进度、待答和未读，消息、工具及结果归属准确。
- 关闭时列明本窗仍在执行的会话。取消保留执行，确认后保存可见结果并结束本窗执行，重开不自动续跑。

唯一交付任务 [OS.26-T1](../../../../openspec/changes/enable-concurrent-assistant-sessions/proposal.md) 覆盖同一窗口从首次发送到关闭的完整生命周期。依赖 [OS.20](../story-OS.20/README.md) 的恢复契约和 [OS.25](../story-OS.25/README.md) 的助手会话导航。

[需求](requirements.md) · [交互](interaction.md) · [架构](architecture.md) · [实施](implementation.md) · [测试](testing.md)

## 变更历史

2026-12-23 根据助手首轮回复因切换而中断的反馈建立提案，确认后台执行范围限于打开的助手窗口。
