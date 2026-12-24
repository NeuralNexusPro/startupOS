# 通过 Agent.md 配置工作台入口和欢迎语

## 动机

- epic-id: OS
- story-id: OS.25
- task-id: OS.25-T2
- owner: Web 桌面交互
- 来源 [OS.25](../../../docs/specs/epic-OS/story-OS.25/README.md)，用户明确确认两项配置一起接入。

纯聊天、偶尔显示结果和重度使用 GUI 的 Agent 需要不同的工作台入口。普通助手目前忽略已写入 Agent.md 的欢迎语。

## 变更内容

读取文件头的 workbench 和二级标题“欢迎语”下的首段。缺省时沿用按需工作台及各类型现有问候。非目标包括设置面板、改写用户文件、修改工具授权以及改变历史记录。

## 能力

### 新增能力

- `agent-dialog-presentation-settings` 定义 Agent 对话窗配置到界面的映射。

### 修改能力

OS.25-T1 的按需入口作为默认值保留，新增显式覆盖选项。

## 影响

仅 packages/web。依赖已有 getAgentContent 的 Web 与 Electron 分支和现有展示校验。无新 API、存储、IPC、依赖和打包变更。随应用发布，回退改动即恢复默认行为，不删除用户配置。
