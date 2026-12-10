# Changelog - v0.5.6

## 2026-12-10 — fix：修复桌面助手窗口与交互会话

**类型**：fix
**影响模块**：桌面助手窗口、Pi Agent 会话、工具执行进度
**关联 PR**：[ #11 ](https://github.com/NeuralNexusPro/startupOS/pull/11)

**摘要**：修复从首页、Dock 和 Spotlight 打开助手时误进入工作区或显示 `Agent not found` 的问题。桌面端现在将工具调用的开始、结束和结果完整传给会话界面。Agent 调用 `ask_user_question` 后会等待用户回答，即使没有追加正文也不会触发隐藏的自动恢复。助手窗口关闭时按当前绑定的会话 ID 清理运行实例，避免同一助手有多个会话时清理错实例。

**验证**：PR 相关 Core 测试 54 项、Desktop 回归测试 4 项、Web 窗口管理测试 4 项通过；Web 生产构建、Desktop TypeScript 编译、架构扫描和 core exports 校验通过。桌面交互式端到端测试尚未执行，发布构建与安装包验证由 Desktop Release workflow 完成。

## 2026-12-10 — feat：多模态 Markdown 对话输入与识图开关

**类型**：feat
**影响模块**：公共对话输入、LLM 设置、上传、Pi Agent 与 Web/Desktop 消息适配
**摘要**：新增多行 Markdown 编辑预览与粘贴图片，实际模型识图开关控制图片发送；拒绝发送保留草稿附件。输入卡片悬浮于消息区，周边透明，毛玻璃背景与动态末尾留白支持消息滚动。未加入语音、输入栏模型切换或 @/$/斜杠命令。
**验证**：主工作区 Web 43 项、Core 两组各 14 项通过；lint 零错误，架构、exports 与 OpenSpec 校验通过。实机视觉与真实模型调用未执行，未发布安装包。
