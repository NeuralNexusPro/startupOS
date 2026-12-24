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

## Story 指定的回归命令

新增测试文件统一以 `assistant-window` 为名称前缀，分别在所属包运行，确认收集到新用例。T01、T02、T06 和 T09 至 T12 必须补充真实边界的脚本化验收，不能仅使用组件替身。

```sh
pnpm --filter @originos/core exec vitest run assistant-window client-hooks-session-isolation session-restore session-index working-directory
pnpm --filter @originos/web exec vitest run assistant-window src/components/os/agent-dialog src/components/workbench src/components/ui/__tests__/chat-
pnpm --filter @originos/desktop exec vitest run assistant-window assistant-session-ownership agent-session-window-binding agent-task-runtime-ipc
pnpm --filter @originos/web build
pnpm --filter @originos/desktop build
openspec validate enable-concurrent-assistant-sessions --strict
```

## 集成验证记录

2026-12-24，macOS 26.5 arm64，Node 24.22.2，pnpm 9.15.9，Next.js 14.2.35，Electron 42.7.0。在集成提交 `f5210272` 上完成代码复核，`d9301e61` 记录工作包 4.1 的结果。随后创建并执行“通过该 Story 中定义的测试 case”验证目标。T01 至 T13 自动化验收通过，未实测的环境和手工项见下文。测试在临时数据根运行。跨端脚本使用隔离的应用配置、本机受控模型和事件闸门，不读取业务数据。

### 复跑

在仓库根目录使用已安装的工作区依赖和 Electron。运行下列命令构建依赖、准备 Electron 运行时并执行跨端脚本。单元和组件回归使用上面的三条 Vitest 命令。

```sh
pnpm --filter @originos/pi-agent-adapter build
pnpm --filter '@originos/perception-plugin-*' build
pnpm --filter @originos/web build
pnpm --filter @originos/desktop build
node packages/desktop/scripts/prepare-core-runtime.js
node packages/desktop/scripts/prepare-core-dev-runtime.js
node packages/web/scripts/assistant-window-http.cjs
node packages/web/scripts/assistant-window-http.cjs --private-tool
env -u ELECTRON_RUN_AS_NODE node packages/desktop/scripts/assistant-window-ipc.cjs
env -u ELECTRON_RUN_AS_NODE node packages/desktop/scripts/assistant-window-ipc.cjs --private-tool
env -u ELECTRON_RUN_AS_NODE node packages/desktop/scripts/assistant-window-react.cjs
```

### 用例结果

| 用例 | 断言和证据 |
| --- | --- |
| T01 | 两个“你好”在首字前都到达受控模型。分别先完成 A、先完成 B，均只有两次模型请求，重读两份历史各一问一答。 |
| T02 | 首字前、部分回复与工具阻塞时切换、新建、最小化和恢复，执行标识一致。真实 React 窗口复现长片段仅渲染前四字符后断流，修正计时器调用后可见完整增量，未重发。 |
| T03 | 组件回归覆盖后台完成、失败、工具答复及预览。抽屉遮挡和最小化期间保留未读，实际展示后清除。欢迎语、输入、标题、用量与工作台分开维护。 |
| T04 | 延迟恢复 B 后先选 C，注入绑定失败和损坏历史。旧选择不能覆盖 C，失败时 A 保留新消息，过期预约释放。切换期间禁发，在途会话不可删除或按空会话复用。 |
| T05 | 重复受理复用原回执，异内容复用请求标识被拒。停止 A 后 B 继续，下一轮忽略旧批次及迟到的停止回执，聊天与正式任务互斥。 |
| T06 | 真实 IPC 和 HTTP 拒绝跨窗口访问、伪造入口、轮次和旧凭据。受管会话不能被旧 Launcher 刷新上下文，关闭后旧入口可用。非法页面清理请求返回 403。 |
| T07 | 上下文跨异步等待保持对应目录，失效绑定拒绝调用。并发写同一旧版本仅一次成功。私有工具按会话创建，拒绝越界链接，生产构建可以加载授权模块。 |
| T08 | 交错写入和索引重建后，原始正文、索引及任务回执一致。重复结算不追加第二条，故障注入后可重试，已删除会话不被迟到保存复活。 |
| T09 | 本窗空闲前台加两个后台执行，重复关闭合并。400 × 300 下两按钮可见，默认取消。Tab 循环、Esc 后恢复焦点，两个请求仍存活。Cmd+W 和原生 close 事件进入同一预检，仅暂停时直接关闭。 |
| T10 | 首字前、部分回复、工具及正式任务停止后重开，原问题与可见片段保留，C 独立完成。规划撤销、续跑暂停，无额外派发。断连只影响对应原轮。 |
| T11 | 保留自然完成，确认目标变化时重新预检。查询失败、真实停止超时、故障写入均不关窗，重试不重复保存。 |
| T12 | Electron 真实 app.quit() 先取消再确认，每次只汇总一次。停止上游并读到历史后才关闭。另以主进程测试覆盖部分收尾失败后取消退出，两个窗口都能继续发送。 |
| T13 | 旧历史按需恢复，千条列表不创建千个运行时。冷会话释放后保留未读。角色、技能、项目及旧客户端在大小写敏感临时卷复跑 63/63。Web 页面刷新后可从抽屉恢复原回复，另一页面继续运行。 |

### 执行数据

| 范围 | 结果 |
| --- | --- |
| Story 指定矩阵 | Core 220/220，Web 226/226，Desktop 36/36，共 482/482。13 个新增 `assistant-window` 测试文件全部收集。 |
| 生产跨端 | Web HTTP/SSE、Electron IPC 分别在内置命令和私有工具模式运行，四组分别收到 15 次模型请求、2 次工具调用和 7 次完成判断。React 脚本另收到 4 次模型请求和 2 次完成判断。五组均通过且在途请求归零。 |
| 响应时间 | jsdom 计时从点击到出现“切换中”6 ms，千条历史首次挂载 25 ms。另用临时数据根构造千份 JSON，移除索引后冷读，耗时 58 ms，5 ms 定时器最大间隔 9 ms，未创建 Agent 实例。 |
| 补充实验 | 受控客户端与真实 Core 的临时联调 12/12，通过双页面、迟到选择、全局退出和受限连接数等用例。另以真实搜索工具交错查询两个目录 24 次，结果隔离，撤销后旧绑定拒绝调用。检查测试日志未发现夹具正文、提示词和凭据标记。 |
| 覆盖率 | 扩展定向测试 Core 408/408、Web 255/255、Desktop 源码 215/215。按 V8 覆盖报告与 `b7e35780` 的差异统计可计量变更行，Core 4567/4767（95.80%）、Web 1633/1734（94.18%）、Desktop 470/504（93.25%）。包含旧代码的整文件行覆盖率分别为 84.19%、79.60%、49.33%。这些数字不含独立跨端脚本。 |
| 构建和静态检查 | Web 生产构建、Desktop 编译均通过。pnpm lint 报 0 个错误、3561 个警告。架构扫描 1115 个生产文件、0 条诊断，自测 51 个导入用例在两个工作目录均通过。Core exports 校验和 git diff --check 通过。 |

```sh
pnpm lint
pnpm lint:boundaries
node scripts/check-architecture-boundaries.cjs --self-test
node scripts/expand-core-exports.cjs --verify
openspec validate enable-concurrent-assistant-sessions --strict
```

严格校验输出为 `Change 'enable-concurrent-assistant-sessions' is valid`。

### 既有失败对照

另取 `b7e35780` 的源码和测试配置，在临时目录复跑下列三个套件。逐项比较失败用例名称，集成版和基线一致，未修改旧测试规避失败。以下数字与上面的成功矩阵分别统计，各套件间有重叠。

- Core 扩展对照 239/283。44 项失败来自旧 `use-pi-agent.test.ts`，它仍模拟本地 Store，现有单会话客户端已走 HTTP/IPC。
- Web 扩展对照 39/43。`skill-task-history.test.tsx` 的 4 项因旧替身缺失 subscribe 失败。仅在临时副本补齐订阅和结构化恢复返回值后 4/4 通过，原测试仍失败。
- Desktop 全包 238/239。`verify-windows-package.test.mjs` 的模拟包缺 Web 端 Pi adapter 及可解析的 Culture 服务。该用例不能证明 Windows 实机打包正常。
- Core 和 Web 单独类型检查分别保留 9 和 2 条诊断，文件与实施前相同。Web 生产构建跳过类型检查，因此两项结果分别记录。

```sh
pnpm --filter @originos/core exec vitest run use-pi-agent.test
pnpm --filter @originos/web exec vitest run skill-task-history.test
pnpm --filter @originos/desktop exec vitest run verify-windows-package.test
pnpm --filter @originos/core exec tsc --noEmit
pnpm --filter @originos/web type-check
```

### 环境限制及手工复验

1. macOS 实测真实窗口、主进程、preload、IPC 和 Cmd+W。原生提示框由夹具选择按钮，Web 的 Tab、Esc 与焦点使用真实 Chromium 键盘事件。未人工点击系统关闭按钮或逐项核对 Dock 视觉效果。手工复验时从 Dock 打开助手，发送两轮并最小化再恢复，点击系统关闭按钮并按 Esc，确认窗口、Dock 项和两条回复均保留。再次确认后检查保存成功才移除 Dock 项。
2. 当前没有 Windows 图形主机。Windows 上在相同构建后清除环境变量 ELECTRON_RUN_AS_NODE，用 Node 分别运行上面的两个桌面脚本，再实测 Ctrl+W、系统关闭、最小化、400 × 300 下 Tab 和 Esc，以及两窗退出先取消后确认。工具阻塞时确认子进程树退出，重开无自动续跑。Windows 快捷键、打包依赖和子进程回收仍有平台风险。
3. React 脚本首次集成运行等待页面清理超时。相同脚本随后连续通过 3 次，临时观测服务端与浏览器两端又有 6 次 DELETE 204，最终验证目标中原脚本通过。首次超时的具体原因未确定。keepalive 在强杀或断网时无法保证送达，未送达时会话可能仍由原宿主进程占用。宿主内的预约和文件队列不覆盖跨进程写入，已发出的外部操作不能撤销。
4. 项目记忆测试需要 `Memory.md` 与 `MEMORY.md` 同时存在。默认 macOS 卷将两者映射到同一文件。切换到区分大小写的临时卷作为 TMPDIR 后，运行 `pnpm --filter @originos/core exec vitest run pi-agent/role-agent/ pi-agent/project-agent/ features/services/launcher/ client-hooks-session-isolation`，63 项全部通过。

原生手工验收按 T09 至 T12 对照窗口、Dock 和落盘顺序。系统强杀时无法保证弹窗，外部工具已经完成的副作用无法撤销。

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

## T14 关窗性能（AC11）

使用临时数据根和模拟模型。准备约 70 MB 历史和约 3.7 MB 认知库，分别关闭新建、恢复、多个空闲、刚完成回复和仍在生成的会话。记录关闭请求至实际关闭的耗时、主线程停顿和同步读写次数。验收以无全量重读、无空闲重写、同批证据只提交一次及慢分析不阻塞为准。复跑 T09 至 T12 以验证原关闭协议。

### T14 复跑

使用本节前面的构建及两个运行时准备命令。基线在 `a9b7bb07` 上仅引入 `10510921` 的验收脚本，脚本的 `--baseline` 选项只记录数据，不能代替回退到旧实现。优化版使用默认模式，分析端在窗口发出 `closed` 后再回复，以读写次数、证据归属和关闭先后关系作为断言，避免固定秒数对机器负载敏感。

```sh
env -u ELECTRON_RUN_AS_NODE node packages/desktop/scripts/assistant-window-close-bench.cjs --baseline
env -u ELECTRON_RUN_AS_NODE node packages/desktop/scripts/assistant-window-close-bench.cjs
pnpm --filter @originos/core exec vitest run assistant-window client-hooks-session-isolation session-restore session-index working-directory src/modules/memory-core cognitive agent-manager
```

2026-12-24，macOS arm64、Electron 42.7.0。每轮使用新的临时数据根、真实 BrowserWindow 和 IPC。模拟历史 72 个文件、3861 回合、70,146,040 字节，认知库 604 条、3,677,242 字节。旧版空闲关闭重复扫描目录，对最近 50 回合的 87 条证据逐条写入，主进程还要等模型和模式整理完成。

### 额外故障注入

- 在模拟分析上加 3.5 秒闸门，旧版 3610 ms 后才关闭。集成 `752f6dcc` 后 204 ms 关闭，分析仍在等待时，立即重开同一会话、在另一个会话发送、在恢复会话发送。最终 3 批维护串行结束，3 条新回答各自保留来源，旧回答没有重复导入。空闲重开不触发维护。
- 保存失败时窗口仍在，没有启动整理。重试后仅提交一次。分析永不返回时实测等待 1003 ms 后退出维护等待。正常退出只为派生整理预留合计 1 秒，超时或强制退出可能缺少最新的派生摘要，不影响已确认保存的聊天和任务。
- 对 3,654,063 字节模拟认知库输入 87 条混合证据，忽略随机记录 ID 和更新时间后，内容、证据、置信度及标签与逐条写入结果一致。旧版读 87 次、写 174 次，共 637,269,714 字节，1418 ms。批量读 1 次、写主文件及快照各 1 次，共 7,344,344 字节，18 ms。相同数据再送不写，非法输入不改变原文件。
- 暂停模型和归档向量生成，重开会话并写入新内容。旧版会覆盖新内容。复验时保留新 persona、早先的 scratchpad 增量、认知库及两条归档。
- 首轮集成发现两个知识提供方按旧缓存写入，只保留其中一个实体。修复后，先后向同一目录写入两个实体，再让旧会话提交，保留两个实体。另以 3861 回合和真实 IPC 重做关窗后重开发送，修复前知识只剩 2 条，排队实例最多引用 3863 条召回记录。修复后 3 条知识全部保留，召回历史最多引用 50 条，首关、再关和空闲关闭分别为 206、205、203 ms。超过 50 条的新增回合仍逐条保留确定性证据，不截断磁盘历史。

### 工作台分支复验

在临时目录从 Git 合并结果构建，保留工作台分支的附件处理。表中为 3 轮中位数，关闭从发起请求计至原生 `closed`，流中停止以夹具立即确认。主线程间隔由 5 ms 定时器采样，含原生窗口关闭过程。最后一行从关窗后调用 `app.quit()` 计至 `will-quit`，不代表完整应用启动或退出耗时。

| 场景 | 原耗时 ms | 优化后 ms | 主线程最大间隔 ms（前 → 后） | 历史文件读取次数（前 → 后） |
|---|---:|---:|---:|---:|
| 空闲新建 | 1886.8 | 206.4 | 1718.5 → 205.4 | 72 → 0 |
| 仅恢复 | 245.8 | 205.6 | 140.0 → 205.1 | 72 → 0 |
| 新建加两条恢复 | 2462.3 | 204.3 | 2252.5 → 203.8 | 216 → 0 |
| 刚收到回复 | 2393.5 | 206.0 | 2148.4 → 205.4 | 73 → 0 |
| 流中确认停止 | 2336.5 | 216.0 | 2188.6 → 111.4 | 74 → 0 |
| 关窗后退出 | 0.8 | 0.8 | 0.8 → 0.8 | 0 → 0 |

多会话、刚答完和流中停止的主要停顿消失。仅恢复场景的关闭总时长略降，最大间隔增加，原生关闭仍可能占用约 200 ms。优化后空闲组无模型调用和认知写入。完成回复及确认停止后到退出共读一次认知库、替换一次并生成一份版本。两条证据均属于已完成的会话。不可用分析请求不阻塞关闭。以上为模拟数据下的结果，未量测用户真实历史，未在 Windows 上复测这次优化。

### 关窗优化验收结论

2026-12-24 在 `5d60fd83` 完成“通过该 Story 中定义的测试 case”验证。T01 至 T14 通过。提案分支定向回归 Core 443/443、Web 226/226、Desktop 36/36。V8 对比 `e4fc667b`，Core 生产代码新增可计量行 673/690（97.5%）。角色、项目、技能和旧入口另在区分大小写的卷上通过 63/63。工程门禁、Desktop 编译和 Web 生产构建通过。独立类型检查仍有 Core 9 条、Web 2 条原有诊断。

工作台分支 `a9b7bb07` 与本次修订的合并结果通过 Core 478/478、Web 267/267、Desktop 45/45。复跑时在对应包的定向命令后，Core 追加 `session-attachments history-attachments client-hooks-multimodal stream-render-scheduler`，Web 追加 `chat-file-receipts chat-attachments`，Desktop 追加 `agent-session-images`。独立类型检查与工作台原基线一致，Core 9 条在旧本体迁移，Web 1 条在记忆 Markdown 展示。两棵源码树均通过双端构建、两种 HTTP/SSE、两种 IPC 和 React 跨端验收，退出时在途请求均为 0。

手工验证时，使用 Mac 开发版打开同一普通助手，依次新建、恢复两条历史并关窗。随后完成一轮对话、关窗并立即恢复，检查最后一条回答。若有进行中的执行，先选取消确认仍可继续，另用测试会话确认停止、重开后检查部分回答。Windows 复验步骤同上。避免在真实资料目录运行故障注入。
