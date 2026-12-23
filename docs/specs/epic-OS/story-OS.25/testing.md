# 验证目标

通过 OS.25 定义的测试 case。使用模拟 Agent、会话列表和受信任或被拒绝的工具事件，不访问真实业务数据。

| 用例 | 操作与预期 |
|---|---|
| AC1 | 挂载有长名称的对话窗，检查新建、标题、状态和两侧按钮，折叠后仍可新建 |
| AC2 | 使用跨日和空会话，检查排序、分组、高亮、复用、新建、删除与偏好恢复 |
| AC3 | 模拟 1350、960 和更窄的窗口，验证左栏占位、浮层、键盘关闭、重新拉宽与右栏 |
| AC4 | 用无产物、错误、普通及非法展示事件确认无入口，手动打开工作区成功 |
| AC5 | 有效结果打开，收起保留，切换到无结果会话后不泄漏，恢复历史不会自动打开 |
| AC6 | 注入恢复延迟和失败，验证输入受保护、原会话保留并可重试 |

运行 `pnpm --filter @originos/web test src/components/os/agent-dialog src/components/workbench src/services/__tests__/conversation-workbench`、架构检查和提案严格校验。实机补验可从桌面分别打开聊天和模型 Agent，调整窗体尺寸、用键盘切换会话、收起再打开模型，检查原生拖动和深浅色对比度。模拟环境无法覆盖原生窗口与真实模型输出。

### 变更前对照

2026-12-23 在 7797dd01 的源码上使用 Node 24.22.2。Web 全量运行 645 项通过，独立 Skill 窗口的 skill-task-history.test.tsx 有 4 项因模拟对象缺失 subscribe 失败。Web 执行 `pnpm --filter @originos/web exec tsc --noEmit --incremental false --pretty false` 时，structure-memory-markdown.ts 第 47 行与 chat-input-bar.test.tsx 第 179 行已有类型错误。对话窗、工作台、输入栏与布局定向测试 86 项通过。

使用隔离 Chromium 挂载真实 AgentDialogContent、工作台、消息和输入组件，模拟 Agent 服务、9 条会话与桌面导出环境。1350 × 768 时原标题区高 89 px。对照测试确认原实现忽略指定欢迎语。Core 的历史恢复、展示协议与会话索引 52 项通过。

### OS.25-T1 验证记录

2026-12-23 在集成提交 efa32824 验证 AC1 至 AC6。先合入侧栏后对话窗 40 项通过，再合入宿主后 99 项通过，独立宿主用例在旧版的 14 项失败全部转为通过。

- `pnpm --filter @originos/web test src/components/os/agent-dialog src/components/workbench src/components/ui/__tests__/chat-` 16 个文件 113 项通过。分组测试另通过纽约时区复测。
- `pnpm --filter @originos/core exec vitest run session-restore.test.ts session-index.test.ts session-presentation.test.ts` 52 项通过。
- 隔离 Chromium 挂载真实宿主和输入组件，模拟服务与工作区内容。标题区从 89 px 降至 48 px。宽 1350 px 时会话、聊天与工作台分别为 224、706、420 px。宽 960 px 时会话使用浮层，400 × 300 时左右抽屉均未横向溢出。检查深浅色和长标题。1000 条记录首屏挂载 29 个选择按钮，滚动到第 501 项可选择并用键盘删除。
- `pnpm --filter @originos/web test` 666 项通过，独立 Skill 测试仍为同样 4 项失败。Web 类型检查仍为上述两处，不涉及本次文件。
- lint 无错误，存在 3632 条警告。架构扫描 1087 个文件零诊断，检查器自测、exports 和 OpenSpec 严格校验通过。

尚未使用真实 Electron 原生窗口或实际模型生成结果。960 px 临时打开历史会收起右侧分栏，视图保留，计划随入口模式配置完善独立开关行为。
