# 验证目标

通过 OS.25 定义的测试 case。使用模拟 Agent、会话列表和受信任或被拒绝的工具事件，不访问真实业务数据。

| 用例 | 操作与预期 |
|---|---|
| AC1 | 挂载有长名称的对话窗，检查新建、标题、状态和两侧按钮，折叠后仍可新建 |
| AC2 | 使用跨日和空会话，检查排序、分组、高亮、复用、新建、删除与偏好恢复 |
| AC3 | 模拟 1350、960 和更窄的窗口，验证左栏占位、浮层、键盘关闭、重新拉宽与右栏 |
| AC4 | 用无产物、错误、普通及非法展示事件确认工作台不出现 |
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

尚未使用真实 Electron 原生窗口或实际模型生成结果。960 px 临时打开历史会收起右侧分栏，视图保留，该问题已在 OS.25-T2 修复并回归验证。

## OS.25-T2 配置验证

| 用例 | 操作与预期 |
|---|---|
| AC7 | 模拟三种 workbench、已有视图和有效工具，检查空会话入口、自动打开与 off 不弹出 |
| AC8 | 注入含执行规则的欢迎语、角色会话和已有消息，确认首段静态显示，无额外模型请求 |
| AC9 | 模拟缺省、非法、读取失败和窗口切换，验证默认问候、初始消息优先和配置隔离 |

复用上述测试命令。使用样例 Agent.md 重开窗口，在 Web 与 Electron 确认模式和问候。真实环境使用用户目录时避免覆盖既有配置。
补充 AC7，960 px 分栏打开历史再按 Esc，验证原工作台仍在。

### OS.25-T2 验证记录

2026-12-23 在集成提交 09e262bd 验证 AC7 至 AC9 并回归 AC1 至 AC6。独立用例 197bcf4e 在旧宿主上有 13 项预期失败、8 项通过。合入 2dacc12d 后原有和新增定向测试共 147 项通过。合入独立用例后有 3 项发送测试失败，原因是测试替身直接改写初始化标志，未触发 React 更新。改用与真实 Hook 一致的状态更新后，21 项独立用例全部通过。

- `pnpm --filter @originos/web test src/components/os/agent-dialog src/components/workbench src/components/ui/__tests__/chat-` 17 个文件 168 项通过。复验了新建、恢复、发送、加载失败、切换 Agent、静态问候与初始任务的优先级。
- `pnpm --filter @originos/core exec vitest run session-restore.test.ts session-index.test.ts session-presentation.test.ts` 3 个文件 52 项通过。
- 隔离 Chromium 运行真实对话窗及配置读取适配器，分别模拟 Web HTTP 和 Electron IPC。三种工作台模式与非法值回退均符合预期。只读加载本机 engine-3d 已有的 Agent.md，两个适配器均仅展示欢迎语首段，后续执行规则没有显示。未改动本地 Agent 数据。
- 1350 px 复验左右分栏、深浅色与收起状态。960 px 右侧保持 420 px 分栏，打开历史再按 Esc，聊天区仍为 540 px，工作台保持打开。400 × 300 时两侧抽屉互斥，收起后聊天区恢复 400 px，无横向滚动。
- `pnpm --filter @originos/web test` 721 项通过，与 7797dd01 对照仍为同样 4 项 Skill 历史用例失败。Web 类型检查仍为对照中的两处错误。
- `pnpm lint` 0 错误、3627 条警告。`pnpm lint:boundaries` 扫描 1088 个生产文件，零诊断。架构检查器自测、Core exports 白名单检查与 `openspec validate configure-agent-dialog-presentation --strict` 通过。

隔离环境未启动原生 Electron 窗口或调用真实模型，无法覆盖打包后的 IPC 连接、原生拖动和真实工具事件。实机复核时可在测试 Agent 中依次配置三种模式，关闭并重开窗口，确认问候只出现首段，再生成模型结果并切换历史，核对入口与视图恢复。

## OS.25-T3 文件窗口与预览

| 用例 | 操作与预期 |
|---|---|
| AC10 | 覆盖 auto、always、off 和配置失败，验证宽窄会话栏均无工作区按钮或底栏，已有模型仍可收起重开。 |
| AC11 | 打开常驻工作台并收起重开，验证空状态没有目录、默认网页和新视图。在 400 px 抽屉下验证退出。 |
| AC12 | 注入合法、跨会话和不允许的地址，确认只有受信任的工具结果能展示。验证实际模型网址参数、收起重开、历史恢复及本地配置完整性。 |

复用上述回归命令与模拟 Web、Electron 适配器检查，另运行本提案严格校验。桌面实机复核步骤为重开指定 Agent，检查会话列表底部，触发模型预览并收起重开。

### OS.25-T3 验证记录

2026-12-24 复验 AC10。Web 定向 256 项、Core 73 项通过。隔离 Chrome 中，1350 × 800 和 400 × 300 的会话列表可滚动高度均增加 53 px，无底栏占位或横向溢出。切换会话栏不重载模型预览。未运行打包后的 Electron。

2026-12-23 在集成提交 258c8e54 复验 AC1 至 AC12。旧宿主上，常驻入口第一次打开时误添加一个 workspace 视图。独立测试提交 914aa1f4 新增 6 项用例，在旧版单文件执行有 5 项预期失败、22 项通过。界面提交 11812875 合入后，原范围 178 项通过。两项集成后配置用例 27 项全部通过。

- `pnpm --filter @originos/web test src/components/os/agent-dialog src/components/workbench src/components/ui/__tests__/chat- src/components/os/workspace/__tests__/WorkspaceWindow.initial-file.test.tsx src/components/os/workspace/__tests__/DirectoryTree.test.ts src/services/__tests__/AppWindowManager.test.ts src/store/__tests__/appWindowStore.test.ts` 21 个文件 184 项通过。
- `pnpm --filter @originos/core exec vitest run session-restore.test.ts session-index.test.ts session-presentation.test.ts use-workspace.test.ts workspace-paths.test.ts` 5 个文件 73 项通过。
- 在隔离 Chromium 中使用真实对话窗、AppWindowManager、窗口状态和工作台。只读调用 Agent 内容路由，核对本机 engine-3d 新增的 workbench 行，首段欢迎语及其余正文未变。分别走 Web 和模拟 Electron IPC 的读取及窗口创建路径。1350 px 与 960 px 下，文件窗口为 1200 × 800，重复打开复用已有窗口。400 × 300 可收起、重开和按 Esc 退出，无目录或默认页面请求。
- 用临时目录中的本机查看器副本、实际沙箱路由和合成 GLB 模型验证工具结果。拒绝跨会话及未授权路径，合法结果按工具提供的链接加载，查看器显示预览并生成正确的 GLB 与 STEP 链接。点击左栏打开工作区后模型未重载，右栏收起再展开可以再次预览。
- `pnpm --filter @originos/web test` 727 项通过，4 项失败与 T2 的 Skill 历史用例逐项一致。Web 类型检查仍为同两处既有错误。lint 无错误，3627 条警告。1088 个生产文件架构扫描零诊断。检查器自测、Core exports 白名单与 `openspec validate separate-agent-workspace-and-workbench --strict` 通过。

自动化使用模拟会话事件和原生窗口调用，未运行打包 Electron 和真实建模任务。上述实机步骤用于核对操作系统焦点、窗口位置以及实际建模产物。

## OS.25-T4 工作台操作

| 用例 | 操作与预期 |
|---|---|
| AC13 | 悬停与键盘访问，确认收起和关闭使用不同图标、清晰的中文说明，空面板没有 × |
| AC14 | 有多个预览时收起、重开，选中项保留。关闭当前项后其他预览仍在 |
| AC15 | 关闭最后一个预览，常驻模式回到等待提示，按需模式无可恢复结果时隐藏 |

### OS.25-T4 验证记录

2026-12-23 在 feature/agent-dialog-workbench 的 5728ccc0 上验证未提交差异。旧实现的两个 × 图形相同，均无悬停说明，关闭最后一项时常驻面板也随之消失。补充 6 项用例，组件测试按实际渲染的图标内容核对按钮。

- 复用 T3 定向命令，Web 21 个文件 190 项、Core 5 个文件 73 项通过。两个相关测试文件共 51 项通过。
- 在隔离 Chromium 内复用真实工作台、沙箱路由和本机三维查看器，使用测试模型，分别模拟 Web 与 Electron 的会话输入和原生窗口调用。验证图标、悬停说明、键盘 Enter 和空格操作，收起后重开保留两个预览及当前选择。关闭一个预览后另一项可见。400 px 常驻模式关闭最后一项回到等待页，收起按钮获得焦点。按需模式无可用结果时隐藏。独立文件窗口未影响模型预览。
- Web 全量从 727 项通过增加到 733 项，独立 Skill 历史的 4 项失败与基线一致。类型检查仍有 T1 记录的两处既有错误。lint 零错误，警告数量与基线一致。架构扫描 1088 个生产文件零诊断，检查器自测、Core exports 与提案严格校验通过。
- 未运行打包 Electron。实机可在常驻工作台打开模型，悬停两个图标检查系统提示，再收起重开、关闭最后一项，核对原生焦点和等待页。

### OS.25-T2 首条消息后保留欢迎语（2026-12-23）

新增 AC8 回归用例，旧实现首次发送后找不到欢迎语，修复后验证问候在首条用户消息前、流式回复及完成后只出现一次、恢复历史不补插、只发送一次用户输入。对话窗、工作台与聊天组件 181 项通过，会话恢复、索引与展示协议 52 项通过。额外运行 use-pi-agent.test.ts 有 44 项失败，在修复前的 97b983f4 上同样失败，涉及相对请求地址、Store 初始化和初始值断言。未实测 Electron 桌面端。
