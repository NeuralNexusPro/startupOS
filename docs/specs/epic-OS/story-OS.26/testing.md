# OS.26 验收矩阵

使用临时数据根、同名的 A 和 B、第二个窗口 C、两个独立工具目录和同目录共享文件。用可控制首字、分段、工具、终止及落盘时序的模拟提供方，记录脱敏的请求次数和事件次序。禁止使用真实业务工作区或依赖固定延时判定并发。

| 用例 | 覆盖 | 操作与可验证结果 |
| --- | --- | --- |
| T01 | AC1 | 让 A 等待首字，在 B 发送同样的“你好”。在释放任意回复前断言两次请求都已到达，按两个顺序完成，核对各自一问一答。 |
| T02 | AC2 | 在 A 首字前、半句和工具阶段分别新建 B、最小化再切回。核对同一流、显示顺序、无中止、无二次初始化和新增模型调用。 |
| T03 | AC3 | 查看 B 时 A 完成、报错、生成预览或等待选择。检查未读仅在成功查看后清除，工具答复、标题、用量、欢迎语及输入不串。 |
| T04 | AC4 | 反序完成两次选择，注入绑定失败、历史损坏和切换中发送。验证选择与原执行，计数未更新时拒绝误复用和删除，空闲删除不触发选择。 |
| T05 | AC5 | 重复发送、停止 A、启动下一轮，再注入旧轮批次和停止回执。验证 B 不停、新轮不被覆盖、同会话任务与聊天互斥。 |
| T06 | AC5 | 伪造另一窗口身份、入口或执行标识，重放旧窗口操作，确认 IPC 与 HTTP 拒绝且不泄露标题和正文。 |
| T07 | AC6 | 工具跨异步等待交错读取相对路径，移除上下文后重试，模拟两个过期写入，确认目录、权限、回执和冲突均正确。 |
| T08 | AC6 | 并发保存两份会话及任务回执、更新和重建索引，重复发结束事件，重新读取确认两项存在且无重复。 |
| T09 | AC7 | 当前空闲、后台两条执行。通过原生按钮、快捷键、应用内关闭及重复请求验证只提示一次。取消、Esc 后执行和 Dock 保留。仅暂停或空闲时直接关闭。 |
| T10 | AC8 | 首字前、半句、工具阻塞、任务规划和续跑间隙分别确认关闭。验证停止与落盘先于关闭，C 继续，重开显示已停止或原进度且无新请求。 |
| T11 | AC9 | 确认中自然完成、目标轮次变化、查询失败、停止超时或写盘失败。检查跳过已完成项、必要时重新确认、失败留窗、重试仅保存一次。 |
| T12 | AC9 | 多窗口正常退出，先取消再确认。检查全局清理顺序、无重复弹窗、迟到回调不能复活执行。 |
| T13 | AC10 | 旧记录、千条历史、空闲回收、宽窄窗口及角色、技能、项目回归。记录反馈与主线程耗时，核对无残留订阅、无敏感日志。 |

## 计划执行命令

新增测试文件统一以 `assistant-window` 为名称前缀，分别在所属包运行，确认收集到新用例。T01、T02、T06 和 T09 至 T12 必须补充真实边界的脚本化验收，不能仅使用组件替身。

```sh
pnpm --filter @originos/core exec vitest run assistant-window client-hooks-session-isolation session-restore session-index working-directory
pnpm --filter @originos/web exec vitest run assistant-window src/components/os/agent-dialog src/components/workbench src/components/ui/__tests__/chat-
pnpm --filter @originos/desktop exec vitest run assistant-window assistant-session-ownership agent-session-window-binding agent-task-runtime-ipc
pnpm --filter @originos/web build
pnpm --filter @originos/desktop build
openspec validate enable-concurrent-assistant-sessions --strict
```

在有图形环境的 macOS 和 Windows 复验原生关闭、快捷键、最小化、应用退出及 400 × 300 键盘操作。若平台不可用，记录未执行项、复验步骤与风险。强杀进程和已发生的外部副作用无法保证弹窗或撤销。实施完创建目标“通过该 Story 中定义的测试 case”，将实际结果、失败证据和剩余风险补入本页。

## 实施前基线

2026-12-23 在 macOS、Node 24.22.2、pnpm 9.15.9 上验证 `b7e35780`。基于 `de0a095d`，已含 OS.25 侧栏、可选工作台和本轮静态欢迎语保留。仅普通助手替换 OS.20 的切换取消行为，保留入口归属、乱序选择和其他单会话入口。此时本地 dev 为 `7797dd01`，尚未包含 OS.25。

- 先构建 `pnpm --filter @originos/pi-agent-adapter build`，再执行上列三组 Vitest，去掉待新增的 assistant-window 过滤词，Web 补测 AppWindowManager 和 appWindowStore。Core 68/68，Web 189/189，Desktop 16/17。唯一失败为 agent-task-runtime-ipc 的 waiting_user 回复断言，实际传递了第二个 undefined 参数，原测试预期只有一个参数。
- Core 的 client-hooks-session-isolation 用例 TC-U4/TC-I1 在 A 发起后、首字前恢复 B，监听数从 2 降到 1，A 的迟到增量和完成消息丢弃。普通助手原先调用相同的 usePiAgent.restoreSession，内部 detachActiveStream(true) 在读取 B 前取消 A 订阅并调用 abortAgentSession，桌面旧中止处理调用 removeAgent。原生关窗原先在发出请求后立即调用 handleNativeWindowClosed，无法保留取消时的 Dock。
- 四项架构与 lint 检查通过。Web lint 既有 3628 条警告，架构扫描 1088 个生产文件、零诊断。

### 补充对照

- 使用临时 DATA_ROOT 和两套工具上下文。A 进入绑定工具后挂起，执行 B，再放行 A。A 读取到 B，删除 A 后再次调用仍读取到 B。对同一项目的两个空会话交错并发调用 12 次 addMessage，每个会话 6 次。基线一次实测 12 次调用均返回成功，重读一份只有 1 条，另一份 JSON 解析失败，重建后列表仅 1 项。该故障依赖操作交错，复验以两份各 6 条且索引一致为准。
- 前置构建 `pnpm --filter '@originos/perception-plugin-*' build` 后，Desktop 与 Web 基线构建成功。Web 构建跳过类型检查，独立执行 `pnpm --filter @originos/web type-check` 已有 2 条诊断（structure-memory-markdown.ts、chat-input-bar.test.tsx），`pnpm --filter @originos/core exec tsc --noEmit` 已有 9 条，均在 ontology/legacy-migration.ts。
- 扩展对照包括 Electron 会话服务、任务、工具、Agent 管理、历史、输入图片及事件批处理。Core 214/258，全部 44 个失败来自旧版 hooks/__tests__/use-pi-agent.test.ts，它模拟本地 Agent Store，当前 hooks.ts 已使用 HTTP/IPC 客户端。Web 13/13，Desktop 13/13。与 Story 指定矩阵分开统计。

```sh
pnpm --filter @originos/core exec vitest run electron/services/__tests__/agent-session agent-manager.test session-llm-config session-title session-presentation agent-launcher.test stream-dedupe use-pi-agent.test pi-agent/task-runtime/ pi-agent/tools/__tests__
pnpm --filter @originos/web exec vitest run src/app/api/agent/sessions/ src/services/__tests__/agent-task-runtime src/store/__tests__/appWindowStore src/services/__tests__/AppWindowManager
pnpm --filter @originos/desktop exec vitest run stream-event-batcher assistant-stream-state agent-session-images
```
