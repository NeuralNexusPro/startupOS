## 1. 准备与批准

- [x] 1.1 审查 Story OS.24 与 Proposal，记录用户明确批准；负责人为主 agent，仅写规格文档。证据：strict validation 与批准记录。
- [x] 1.2 批准后从最新 dev 建立 Proposal 集成分支与独立 subagent Task worktree，确认 A/B 类型契约和上传大小限制；依赖 1.1，串行，证据为分支及写入范围记录。

## 2. 并行基础实现

- [x] 2.1 A：运行时 subagent 实现配置缺省、真实会话能力、图片协议、受控读取与发送门控；写入 core 配置/消息/运行时（不含 hooks 与协作 UI）、desktop 适配及 web API 边界和对应测试。依赖 1.2，可与 B 并行；必测旧配置、实际模型选择、关闭拒绝、真实图片块、路径/类型/大小拒绝、HTTP/IPC 一致。证据：测试结果、文件清单、commit。
- [x] 2.2 B：UI subagent 实现毛玻璃多行 ChatInputBar、安全 Markdown 预览和类型化粘贴/异步提交回调；仅写 web components/ui 及对应组件测试。依赖 1.2，可与 A 并行；必测输入法、换行、原文保持、预览安全、图文粘贴、失败草稿、无语音/模型切换。证据：测试结果、文件清单、commit。

## 3. 串行接入

- [x] 3.1 主 agent 审查 A/B 提交并集成，解决冲突后运行受影响测试；依赖 2.1/2.2，证据：审查结论与集成结果。
- [x] 3.2 C：集成 subagent 在独立 worktree 修改 settingsStore/SettingsDialog、Web/Core 上传 hooks、所有 ChatInputBar 调用方、协作 uiDeps 和所需消息 hooks；依赖 3.1，串行。必测识图设置保存恢复、模型变化重置、纯图片、并发上传/切会话、所有入口、失败恢复。证据：测试结果、文件清单、commit。

## 4. 验证与交付

- [x] 4.1 主 agent 审查集成 C；创建并执行“通过 Story OS.24 定义的测试 case”的自动化测试验证 goal，完成组件/服务/IPC 回归并记录人工验证限制；依赖 3.2，串行。写 testing.md 与任务证据。
- [x] 4.2 运行 pnpm lint、pnpm lint:boundaries、架构检查器 self-test、core exports verify 和 OpenSpec strict validation；更新 docs/changes/changelog.md、当前版本归档及 Epic/Story 状态；依赖 4.1，串行。证据为真实命令结果，存量失败需明确区分。
- [ ] 4.3 完整审查后按仓库流程合并 Proposal 到 dev，清理已合并 Task/Proposal worktree；依赖 4.2，串行。证据为合并记录与清理结果；部署后另行归档。

## 实施记录

2026-12-10：用户明确批准“开始实施”。已同步 origin/dev，在 proposal/add-multimodal-chat-composer 集成分支保留当前 feature/interaction-ux 的两项前置 UI/会话修复。主工作区只做编排与集成；应用源码由隔离的子任务工作区修改。

公共组件契约：onSubmit 返回 void | boolean | Promise<void | boolean>，false/抛错保留草稿；onPasteFiles 接收 File[]；uploadedFiles 可附带 mimeType；supportsVision 由调用方提供，实际运行时再次校验。图片限制：单张 10 MiB、每次最多 10 张，总计 20 MiB，现有更严格限制优先。

工作包 B：commit 8b14e707 已审查并集成。独立子任务完成 24 项输入栏测试、UI 回归 30 项；覆盖率行 97.96%、分支 89.56%。主工作区同时保留外部提交 15b3e6a（设置弹窗明暗对比修复）。运行时 A 尚在实施，未执行最终端到端验收。

集成预审发现：CUIDialogPanel.handleFileUploaded 丢弃 path，wrappedSendMessage 提前清空附件；InterviewWindow.handleSendMessage 使用 catch(console.error) 吞掉拒绝。C 必须保留 path/MIME、将 images 传至最底层消息服务、返回可判断接纳结果，消除提前清空与吞错。公共输入栏当前 catch 使用通用错误，C 须确保后端识图拒绝的指定提示不会被通用消息遮盖。

A 已集成：5630cecb。审查图片路径/内容校验与实际模型门控，主工作区复跑 core 图片边界、Pi 图片输入、协作图片测试 14/14 通过；B 集成复跑 24/24 通过。A 子任务报告 core 157、Web 7、Desktop 25 项通过，全量类型检查与 HITL 自动状态问句存在已复现基线失败。下一步 C 集成。


工作包 C（2026-12-10）：接通 SettingsDialog/settingsStore、共享上传 hook、Agent/Skill/CUI/Interview/Solution/Collaboration 及消息 hooks。全部 provider 持久化 supportsVision，换模型重置；实际会话能力与最新配置匹配，结构化拒绝原文返回输入栏。附件按草稿隔离，纯图片提交、并发计数、失败文件重试、迟到上传保留在原草稿，接纳后仅清本次附件。历史图片展示名称/路径引用，不展示或持久化客户端 base64。

C 阻断修复：Web workspace 适配器原本把 base64 字符串当二进制上传，现先解码并保留 MIME；Project HTTP 适配器原本漏传 images，现已透传并保留结构化错误；拒绝的 Project IPC 请求清理订阅；运行时旧配置不能覆写已保存的识图开关。core 新增显式公开 ./lib/hooks/use-file-upload，Web 只做重导出，保留设置弹窗原明暗对比类。

C 验证：Web 12 文件 / 56 tests 通过（含所有入口纯图片、设置 UI/Store、失败保留）；Core 11 文件 / 82 tests 通过（含上传二进制/MIME/路径、并发与切会话、HTTP/IPC 接纳、历史引用、配置与图片边界）。pnpm lint 0 errors；lint:boundaries 0 诊断；architecture self-test 51 用例 × 2 CWD 通过；exports verify 与 OpenSpec strict 通过。全量 Web/Core tsc 仍有存量错误，改动文件的独立 TypeScript 语义检查无诊断。旧 client-hooks-session-isolation 2 条订阅数量断言在父分支与 C 均失败（常驻任务监听加入后预期过时），不记为通过。未进行真实模型、桌面应用与浏览器视觉验收，交由 4.1 集成验证。

C 可复跑测试命令（均在仓库根运行；Core 命令用包目录作为 CWD）：

```bash
pnpm --filter @originos/web test src/components/ui/__tests__/chat-input-bar.test.tsx src/components/interview/__tests__/CUIDialogPanel.multimodal.test.tsx src/components/interview/__tests__/CUIDialogPanel.handoff.test.tsx src/components/interview/__tests__/InterviewWindow.handoff.test.tsx src/components/interview/__tests__/InterviewWindow.autostart.test.tsx src/components/solution/__tests__/SolutionDesign.test.tsx src/components/solution/__tests__/SolutionDesignPublishing.integration.test.tsx src/store/__tests__/settingsStore.vision.test.tsx src/components/skills/__tests__/skill-task-history.test.tsx src/components/os/agent-dialog/__tests__/agent-composer.multimodal.test.tsx src/components/os/settings/__tests__/SettingsDialog.vision.test.tsx src/modules/__tests__/collaboration-composer.test.tsx
pnpm --dir packages/core exec vitest run src/lib/hooks/__tests__/chat-attachments.test.tsx src/lib/integrations/electron/services/__tests__ src/lib/integrations/pi-agent/__tests__/client-hooks-multimodal.test.ts src/lib/integrations/pi-agent/__tests__/use-persistent-agent-greeting.test.tsx src/modules/collaboration-runtime/ui/__tests__/MultiAgentLauncher.logic.test.ts src/lib/features/user-config/__tests__/user-config.test.ts src/lib/integrations/pi-agent/__tests__/chat-images.test.ts src/modules/collaboration-runtime/facade/__tests__/chat-images.test.ts src/lib/integrations/pi-agent/__tests__/session-restore.test.ts
```

- [x] 4.4 视觉修订子任务：透明周边、输入卡片叠加内容与真实毛玻璃，动态高度滚动留白。依赖 3.2，用户明确授权；独立子任务 worktree 实施并回归。

最终集成证据见 docs/specs/epic-OS/story-OS.24/testing.md。4.3 保留未完成：未发布/合并 dev，用户当前并行工作区保留；未虚报实机视觉或真实模型验收。
