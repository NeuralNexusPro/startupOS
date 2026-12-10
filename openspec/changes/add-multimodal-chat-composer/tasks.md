## 1. 准备与批准

- [x] 1.1 审查 Story OS.24 与 Proposal，记录用户明确批准；负责人为主 agent，仅写规格文档。证据：strict validation 与批准记录。
- [ ] 1.2 批准后从最新 dev 建立 Proposal 集成分支与独立 subagent Task worktree，确认 A/B 类型契约和上传大小限制；依赖 1.1，串行，证据为分支及写入范围记录。

## 2. 并行基础实现

- [ ] 2.1 A：运行时 subagent 实现配置缺省、真实会话能力、图片协议、受控读取与发送门控；写入 core 配置/消息/运行时（不含 hooks 与协作 UI）、desktop 适配及 web API 边界和对应测试。依赖 1.2，可与 B 并行；必测旧配置、实际模型选择、关闭拒绝、真实图片块、路径/类型/大小拒绝、HTTP/IPC 一致。证据：测试结果、文件清单、commit。
- [ ] 2.2 B：UI subagent 实现毛玻璃多行 ChatInputBar、安全 Markdown 预览和类型化粘贴/异步提交回调；仅写 web components/ui 及对应组件测试。依赖 1.2，可与 A 并行；必测输入法、换行、原文保持、预览安全、图文粘贴、失败草稿、无语音/模型切换。证据：测试结果、文件清单、commit。

## 3. 串行接入

- [ ] 3.1 主 agent 审查 A/B 提交并集成，解决冲突后运行受影响测试；依赖 2.1/2.2，证据：审查结论与集成结果。
- [ ] 3.2 C：集成 subagent 在独立 worktree 修改 settingsStore/SettingsDialog、Web/Core 上传 hooks、所有 ChatInputBar 调用方、协作 uiDeps 和所需消息 hooks；依赖 3.1，串行。必测识图设置保存恢复、模型变化重置、纯图片、并发上传/切会话、所有入口、失败恢复。证据：测试结果、文件清单、commit。

## 4. 验证与交付

- [ ] 4.1 主 agent 审查集成 C；创建并执行“通过 Story OS.24 定义的测试 case”的自动化测试验证 goal，完成组件/服务/IPC 回归并记录人工验证限制；依赖 3.2，串行。写 testing.md 与任务证据。
- [ ] 4.2 运行 pnpm lint、pnpm lint:boundaries、架构检查器 self-test、core exports verify 和 OpenSpec strict validation；更新 docs/changes/changelog.md、当前版本归档及 Epic/Story 状态；依赖 4.1，串行。证据为真实命令结果，存量失败需明确区分。
- [ ] 4.3 完整审查后按仓库流程合并 Proposal 到 dev，清理已合并 Task/Proposal worktree；依赖 4.2，串行。证据为合并记录与清理结果；部署后另行归档。

## 实施记录

2026-12-10：用户明确批准“开始实施”。已同步 origin/dev，在 proposal/add-multimodal-chat-composer 集成分支保留当前 feature/interaction-ux 的两项前置 UI/会话修复。主工作区只做编排与集成；应用源码由隔离的子任务工作区修改。

公共组件契约：onSubmit 返回 void | boolean | Promise<void | boolean>，false/抛错保留草稿；onPasteFiles 接收 File[]；uploadedFiles 可附带 mimeType；supportsVision 由调用方提供，实际运行时再次校验。图片限制：单张 10 MiB、每次最多 10 张，总计 20 MiB，现有更严格限制优先。
