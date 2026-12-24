# 测试计划与证据

已执行自动化测试。各轮验证结果与未覆盖项见下文。

每条 requirements.md 的 Scenario 对应一条验收 case，Given 为其所属 Requirement 的配置/上下文，When/Then 按场景执行。

| 测试组 | 数据与断言 | 自动化层 |
|---|---|---|
| 键盘 | 多行代码块、缩进、中文组合输入、Enter/Shift+Enter、空白、纯图片 | 组件 |
| 预览 | 标题/列表/代码、script、javascript URL、外部图片；原文不变 | 组件 |
| 上传 | PNG/JPEG/WebP、混合文本、重复粘贴、超限、失败、移除、并发和切会话 | hook/组件 |
| Agent 已发送附件 | 当前会话单独发送和混发文件、图片、正文。图片直接可见，卡片显示文件名和大小，点击打开对应文件。验证重名、失败重试、切会话隔离、手写附件文本不触发文件访问，模型请求保持原样。 | hook/组件、Web 与桌面适配 |
| Agent 历史附件 | 切换会话或重启后恢复图片、文档和混发顺序，重名打开正确文件，兼容旧图片引用和旧上传格式。缺失、伪造路径、越界和跨会话访问安全降级，不影响其余消息。验证 Web、桌面和通道发送均只保存引用，不修改模型输入和旧记录。 | 持久化、恢复、组件和文件访问 |
| 流式发送 | 在浏览器中发送附件，首段回复超过 4 个字符时应能正常补齐内容，结束或取消时清理定时器，已接纳的用户消息仍可见。 | 调度器、Chrome |
| 配置 | true/false/缺失值、保存重启、改模型、取消设置 | store/服务集成 |
| 门控 | 设置 tab 与会话模型不同、运行中修改开关、绕过前端请求 | core/Web/IPC 集成 |
| 图片传输 | 捕获模型输入，断言真实图片块和 MIME；越权路径/假图片拒绝 | core/适配集成 |
| 恢复 | 拒绝不清空、接纳清空、历史图片引用归属 | 集成 |
| 入口回归 | Agent/Skill/访谈/方案/协作，文字 HITL 不误接图片 | 组件/集成 |

实施后在此填写实际测试文件、命令、结果与未通过项。使用仓库 Vitest 配置执行受影响测试；pnpm lint、pnpm lint:boundaries、node scripts/check-architecture-boundaries.cjs --self-test；改动 core 导入/exports 时运行 node scripts/expand-core-exports.cjs --verify；openspec validate add-multimodal-chat-composer --strict。

Story 验证 goal：通过本 Story 定义的测试 case。实施完成后创建并执行。

人工验收：Web/Electron 浅深色和最小窗口宽度观察毛玻璃、工具栏不溢出；实际系统剪贴板粘贴截图；用确认支持识图的模型询问图片内容。无可用模型凭据时自动化可验证模型输入块，但实际识图质量仍须人工验证，不虚报通过。

## 2026-12-10 最终集成验证

实现已集成至 proposal/add-multimodal-chat-composer；透明悬浮修订 b79a016e 已合并。主工作区用户并行的首页/会话/Toast 修改保留，布局冲突保留 min-h-0 与用户紧凑标题栏。

- Web 主工作区复测：8 文件 43/43 通过（chat-input-bar、chat-composer-layout、chat-composer-styles、agent-composer.multimodal、CUIDialogPanel.multimodal、collaboration-composer、SettingsDialog.vision、settingsStore.vision）。命令：pnpm exec vitest run --config packages/web/vitest.config.ts，后接上述测试文件完整路径。
- Core 主工作区复测：图片边界/Pi 图片输入/协作图片 3 文件 14/14；上传附件/多模态 transport/消息 hooks 3 文件 14/14。命令：在 packages/core 执行 pnpm exec vitest run，文件分别为 src/lib/integrations/pi-agent/__tests__/chat-images.test.ts、src/lib/integrations/pi-agent/core/__tests__/agent-images.test.ts、src/modules/collaboration-runtime/facade/__tests__/chat-images.test.ts、src/lib/hooks/__tests__/chat-attachments.test.tsx、src/lib/integrations/electron/services/__tests__/multimodal-transport.test.ts、src/lib/integrations/pi-agent/__tests__/client-hooks-multimodal.test.ts。
- 最终 pnpm lint：0 errors / 3426 warnings；lint:boundaries：1030 文件 0 诊断；架构自测：51 × 2 通过；exports：139 显式/0 通配验证通过；OpenSpec strict 通过。
- Agent 测试中将 restoreSession mock 稳定化，修复并行会话 effect 依赖变化引起的测试循环。
- 子任务更广回归结果见 Proposal tasks.md；全量类型检查及少数旧订阅/HITL 测试有已确认存量失败，不能声称全仓库测试通过。

未执行真实模型请求、Electron 实机与浏览器视觉验收。自动化验证了透明浮层/指针命中类、动态留白、滚动跟随、输入高度和图片协议；真实毛玻璃观感与系统剪贴板仍按上方人工步骤验收。未发布或构建安装包，未合并 dev/清理工作区，以保留当前用户并行开发现场。

两行高度修订：33 项输入栏、样式和浮层回归通过。Electron 隔离窗口加载真实组件和编译样式，在高对比度正文上测得 blur(64px)、浅色底面 alpha 0.85，输入区空态 72px，输入 16 行时显示 10 行，清空后回到 2 行。此验证针对组件，不含完整桌面窗口。

### 2026-12-24 · Agent 当前会话的已发送附件

- 使用 `pnpm exec vitest run` 定向复测，Web 244 项、Core 92 项、Desktop 3 项全部通过。覆盖 `agent-composer.multimodal`、`open-sent-file`、`sent-attachments`、`chat-input-bar`、`chat-attachments`、`client-hooks-*`、`local-fs-open` 及相关回归。Lint 无错误，架构扫描、自测、exports 和现有提案的严格校验通过。
- Chrome 与独立 Electron 窗口接入真实上传处理器，验证单发、混发、同名 PDF、粘贴图片、GLB 和 glTF 的桌面打开路径。另验证 Web 中文预览、下载、发送失败重试、新建会话释放预览和 400px 窄窗。测试替代模型响应和系统应用启动，未验证真实模型或本机文件关联。历史恢复见下节。
- 全包类型检查仍有旧诊断。额外的 Skill 纯图用例在改动前后均因 mock 缺失 `subscribe` 失败，在隔离副本补齐该 mock 后通过。

### 2026-12-24 · Agent 历史附件与流式回复

- `pnpm exec vitest run` 定向回归通过 580 项（Web 285、Core 248、Desktop 47），含 `history-attachments`、`session-attachments`、`agent-composer.multimodal` 和 `stream-render-scheduler`。Lint 无错误，架构扫描、自测、exports 和现有提案的严格校验通过。
- Chrome 和 Electron 隔离窗口验证了重载、混发、重名、缺失附件与跨会话隔离。Chrome 另验证删除图片后切回、中文预览、下载内容和长首段回复的结束与取消。只读核对 4 个旧会话，3 个文件可读，1 个已缺失。测试替代了模型响应和系统应用启动。如需验证本机文件关联，在桌面端重开会话并点击 DWG 卡片，核对默认应用打开的文件。
- 全包类型检查与基线一致，Core 和 Web 分别保留 9 条和 1 条旧诊断。另测的 4 个 Skill 历史用例仍因测试替身缺少 `subscribe` 失败，仅在隔离测试中补齐后均通过，未计入上方总数。
