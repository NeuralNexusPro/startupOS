# Story OS.24：多模态对话输入与识图配置

状态：已实现并集成，自动化验证通过，待实机视觉验收；Owner：Codex；日期：2026-12-10。

作为用户，我希望在毛玻璃对话输入栏中编写多行 Markdown、粘贴图片，并通过 LLM 设置控制识图能力。

验收：多行与输入法正常；安全预览；图片上传和真实模型输入闭环；关闭识图时明确拒绝并保留草稿；Web/Electron 一致。

唯一实施 Task：OS.24-T1，对应 add-multimodal-chat-composer。

文档导航：[需求](requirements.md)、[交互](interaction.md)、[架构](architecture.md)、[实施](implementation.md)、[测试](testing.md)。

变更历史：2026-12-10 根据用户需求与参考图创建，已完成实现与集成，验证限制见 testing.md。
