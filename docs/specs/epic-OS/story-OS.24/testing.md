# 测试计划与证据

状态：仅规格完成，尚未执行应用测试。

每条 requirements.md 的 Scenario 对应一条验收 case，Given 为其所属 Requirement 的配置/上下文，When/Then 按场景执行。

| 测试组 | 数据与断言 | 自动化层 |
|---|---|---|
| 键盘 | 多行代码块、缩进、中文组合输入、Enter/Shift+Enter、空白、纯图片 | 组件 |
| 预览 | 标题/列表/代码、script、javascript URL、外部图片；原文不变 | 组件 |
| 上传 | PNG/JPEG/WebP、混合文本、重复粘贴、超限、失败、移除、并发和切会话 | hook/组件 |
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
