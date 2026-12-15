# 实施计划

状态：未开始。Proposal：openspec/changes/add-multimodal-chat-composer。

1. 审查并批准 Proposal，建立从 dev 派生的独立集成分支及隔离 subagent Task worktree。
2. core/desktop 配置与消息协议、模型能力和图片读取门控；公共 ChatInputBar 组件可并行实施。
3. 串行整合 settingsStore、SettingsDialog、Web/Core use-file-upload、AgentDialogContent、SkillDialog、CUIDialogPanel、MultiAgentLauncher 及 uiDeps；覆盖所有公共输入栏入口。
4. 完成测试、架构门禁、审查、变更记录、集成与清理。

审查重点：实际模型与开关一致、图片真实输入、错误不丢草稿、路径权限、普通附件兼容、跨包无反向依赖。回滚保留文件与会话历史。
