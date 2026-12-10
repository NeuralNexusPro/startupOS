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
