# Story ACB.5 测试：ACB5-T1 看板会话发起

## 复现证据（2026-12-14，修复前）

- 真实 `desktop:dev` 端口 3100。只读 `GET /api/collaboration/task-board` 返回 1 个项目「ACB 简单两级写作验收」、2 张 `standalone` 卡和 0 条会话。全局无 `initialProjectId`，筛选只改 `projectFilter`。`SupervisorTaskBoardWindow.tsx` 的会话区和按钮都要求初始项目存在且非独立协作。
- `GET /api/agent-collaborations` 返回「冬日清晨 · 一句话写作」已发布 v1（两项均需验收）和「ACB 简单两级写作验收」草稿 v2。`runs/route.ts` 的准备接口只接收定义和版本。未发送任务、未做审批或修改用户数据。
- `openspec validate launch-collaboration-from-task-board --strict` 通过，4/4 规划产物齐全。功能用例的执行结果见下文。

## 测试矩阵

使用临时数据根，准备普通项目甲、乙，无项目空集，旧协作项目引用及独立运行，单独草稿、已发布 v1 + 草稿 v2、两节点写作 Flow、并列根节点。注入可记录输入、返回证据或抛出错误的 Worker；真实模型验收另记。

| 编号 | AC | 层级及操作 | 可观察结果 |
|---|---|---|---|
| T01 | 1 | 组件：从侧栏进入空看板、仅含独立任务的看板，点发起再折叠 | 均可输入；未发送零创建，草稿保留 |
| T02 | 1、6 | 组件：由旧项目链接进入独立运行，切换协作 | 显示实际目标，不启动旧项目 Supervisor，不修改旧运行 |
| T03 | 2 | Core/API：列出 v1 已发布且 v2 草稿、纯草稿；提交不存在的版本或失效 Agent | 仅可运行已发布 v1，非法请求无执行；缺少发布和读取失败提示不同 |
| T04 | 2 | 组件/API：空白、换行、中文输入法、4000/4001 个码点、未知动作 | 组词回车不发；合法上限可发，非法不落盘，旧准备接口兼容 |
| T05 | 3 | Core：发送「写一句冬日清晨，带上窗上的雾气」，分别检查上下游真实提示构造及发布文件 | 两个 Worker 均收到同一要求；冻结计划及发布字节不变，篡改计划被拒绝 |
| T06 | 3 | Core/API：并发双击、丢失响应、索引后或绑定后中断、重建服务重放 | 同一运行及唯一账本，首次 201、重放 200；同标识换目标或正文返回 409，新标识可同文再发 |
| T07 | 4 | 运行时：双根与串行链，提纲待验收、驳回、返工、通过、重复通过 | 可用根正常执行；未通过的依赖不释放，通过只推进一次，第二次验收后完成 |
| T08 | 4 | 集成：模型报错、有效租约、重复推进、失败后显式重试 | 界面显示原因，不谎报完成，不重复调用；仅合法重试产生新尝试 |
| T09 | 3、5 | 集成：受理后断网、丢失推进响应、重新进入并核对 | 找到原运行，未执行可继续；只读刷新不启动 Worker |
| T10 | 5 | 投影：独立运行、旧项目引用、旧绑定、损坏单条、超过 50 组 | 运行可找、统计不重、旧项目可读；分页定位无泄漏，坏条不拖垮看板 |
| T11 | 5、6 | 集成：发送中切换项目，模拟旧响应晚到及过期审批 | 不抢焦点、不混入消息、拒绝旧版本，核对后显示真实状态 |
| T12 | 6 | 项目会话：全局筛选甲，发送、折叠、展开、追问，再切乙 | 首条发送前已订阅，甲会话连续，乙不复用甲的会话和 HITL |
| T13 | 1、2 | 可访问性：400×300 与宽屏、浅深色、键盘、读屏 | 可切换目标及发送，错误可读，焦点恢复且无控件遮挡 |
| T14 | 1–6 | 真实 Electron：全局发起写作→验收提纲→验收短文→重启→切普通项目 | 两次通过前各自保持待验收；对照相同运行、要求及证据，普通项目可继续对话 |

## 自动化与人工证据

```sh
pnpm --dir packages/core exec vitest run --config vitest.config.ts src/lib/features/agent-collaboration src/modules/collaboration-runtime
pnpm --filter @originos/web test src/components/os/task-board src/components/os/agent-collaboration src/app/api/agent-collaborations src/app/api/collaboration/task-board
pnpm lint
pnpm lint:boundaries
node scripts/check-architecture-boundaries.cjs --self-test
node scripts/expand-core-exports.cjs --verify
openspec validate launch-collaboration-from-task-board --strict
```

T13–14 使用隔离测试数据启动 `pnpm desktop:dev`，按表操作并记录窗口尺寸、运行标识、任务计数、状态与截图。核对两次审批之间实际传递的提纲及重启后回执。若没有可用模型、普通项目或桌面环境，分别注明未覆盖的真实交付、跨进程订阅或视觉行为，不能用注入 Worker 结果冒充真实执行。

## 2026-12-14 集成验证

本节保留首次验收的截图和原始证据。当前看板以[分列呈现回归](#kanban)为准。

基线 `4c00236`，提案集成 `25c3289`，对应功能分支 `feature/agent-collaboration-builder`。目标：通过 ACB5-T1 T01–T14，并记录无法等价替代的人工环节。用例中的“通过”限定在以下列出的验证层级。

**真实桌面。** 在指定分支的 Electron `desktop:dev`（localhost:3100）从「项目」进入「任务看板 → 发起任务」。无障碍树显示「任务会话」、默认「冬日清晨 · 一句话写作 · v1」、2 项交付、焦点在「本次任务要求」、0/4000、空输入发送禁用。只读 API 另列出修订中的「ACB 简单两级写作验收」已发布 v1。修复前仅 1 项目 2 卡，修复后 1 项目与 2 条未转项目的旧运行共 6 卡。核对原项目任务 ID 和状态，以及协作列表内容均未改变，没有新的看板请求。没有使用真实用户数据发送任务、审批或调用外部模型。

**隔离环境。** Next 端口 3125，临时 DATA_ROOT，两名测试助手 `planning` 和 `writing`。Electron 1440×900 使用独立窗口、实际 preload 与 UserRegistryService；协作命令走真实 HTTP、Pi Worker、账本与文件证据。模型端点为本机 3126 的确定性流式替身。普通项目另用两个临时项目与模拟 IPC 接收端，真实预加载、会话 UI 和事件订阅。截图均为测试数据。

| 用例 | 结果与可复核证据 |
|---|---|
| T01 | 通过。`BoardLaunch.test.tsx` 覆盖空看板、未发送不创建、按版本存放草稿；Electron 折叠再打开保留原文。[会话截图](assets/mockups/board-compose.png) |
| T02 | 通过。转项目入口预选对应已发布协作、可切换，未创建 Supervisor 或修改原运行；`BoardLaunch.test.tsx` 和 `SupervisorTaskBoardWindow.test.tsx`。 |
| T03 | 通过。Core 与 `board-launch.test.ts` 验证 v2 草稿不覆盖 v1、纯草稿不可选、无效 Agent 和不存在版本不受理。组件分别覆盖加载失败重试与无目标跳转。 |
| T04 | 通过。输入法组合事件、Shift+Enter、空白和 4000/4001 个码点；HTTP 拒绝无动作携带正文、未知动作与非法范围，保留旧版准备请求。 |
| T05 | 通过。两次 Worker 输入均含“窗上的雾气”，第二次含已验收的“清晨、雾气、玻璃”；运行绑定正文逐字相等，v1 文件字节不变。`standalone-board.test.ts` 还验证篡改正文或计划被拒绝。 |
| T06 | 通过。并发请求 201/200、同一运行，变更版本或正文 409；索引后及绑定后中断可恢复；新标识同文可另发。 |
| T07 | 通过。并列根、串行依赖、驳回、修改、显式重试、重复验收均有断言。Electron 两次人工门控状态见下文。 |
| T08 | 通过。模拟身份或模型失败保留错误；重复推进不重复调用；有效租约不可抢占，已过期执行需显式重试。 |
| T09 | 通过。隔离 HTTP 已写入后丢弃 POST 响应，离开再进入「发起任务 → 核对发送结果」，只新增一条 `run-board-ea940521-bcef-417d-9175-892a44277e5f`。[待核对截图](assets/mockups/board-uncertain.png)。另取消读取推进响应后，`run-board-b8770599-3276-41bf-bd12-622af4f078a6` 的 revision 为 2；两次读取、重放和重复推进无新增模型请求。 |
| T10 | 通过。旧绑定、损坏隔离、转项目去重和 51 组按 50+1 分页，见 `standalone-board.test.ts`。[重启后的历史](assets/mockups/board-history.png) |
| T11 | 通过。发送中切项目，旧响应只给查看提示；过期审批拒绝且读回新状态，不释放下游。 |
| T12 | 通过（模拟服务端）。实际 `MultiAgentLauncher` 组件验证首次执行前订阅与切换期间的晚到响应。隔离 Electron 经 preload 发送、折叠、展开、追问、切换后发送，接收序列为甲、甲、乙，乙没有显示甲的消息。 |
| T13 | 自动化部分通过。Chrome [400×300](assets/mockups/board-mobile.png) 验证 Shift+Enter、Escape、焦点回到发起按钮、草稿与发送可点击；[深色 1200×820](assets/mockups/board-dark.png) 和浅色 Electron 检查布局。实际读屏播报待人工复核。 |
| T14 | 隔离链路通过。真实桌面验证入口；隔离 Electron 发送、两次验收、关闭并重启窗口、从历史与通知分别定位同一运行。真实远程生成和普通项目后端不在本次实测内。 |

**运行证据。** `morning` v1 / `run-board-c8012c38-5637-476f-96d4-523b8a53de61`。Enter 发送「写一句冬日清晨，带上窗上的雾气。」收到 201。账本依次为 `[waiting_hitl, pending]`（[提纲待验收](assets/mockups/board-first.png)）、`[completed, waiting_hitl]`（[短文证据](assets/mockups/board-second.png)）、`[completed, completed]`（[完成后重新进入](assets/mockups/board-reopen.png)）。重启后核对原文、运行标识和版本。触发应用内通知定位后，运行 revision、项目集合及卡片总数不变。未测试外部通知投递。

**回归与基线。**

- Core 定向：9 文件 53/53。完整 `collaboration-runtime` 与 `agent-collaboration` 合跑：49 文件，488/503。对照修改前运行时 455/470，逐条按失败标题比较无新增或消失：`capability-matcher` 10、`dag-executor` 3、`hitl-dispatcher` 1、`agent-spawner` 1。全量运行时仍非全绿。
- Web 协作与看板：8 文件 60/60（看板组件 30、其他协作组件 16、路由 14）。`pnpm --filter @originos/web type-check` 仍有 15 项既有诊断；与修改前 22 项按错误内容比较无新增，减少 7 项。Core 类型检查由工作包报告仍有 14 项既有错误。
- `pnpm lint` 0 错误、3464 警告。`lint:boundaries` 1053 文件 0 诊断；架构自测 51 用例 × 2 工作目录、Core 导出验证、OpenSpec 严格校验通过。`git -c core.whitespace=cr-at-eol diff --check 4c00236` 通过。

**人工补验。** 在可写的专用测试用户下配置真实模型并重复 T14，比较验收前后两次模型请求和下游产物，检查慢响应及服务端断连。使用有实际 Supervisor 和可执行契约的两个普通项目重复 T12，重启后继续追问与验收，核对消息和审批所属会话。开启 VoiceOver，验证菜单、输入限制、发送错误和验收状态的实际播报；使用系统中文输入法检查选词回车。自动化事件、模拟 IPC 和固定模型无法验证实际服务的长耗时、项目后端状态、生成质量或系统辅助技术表现。

<a id="kanban"></a>

## ACB5-T1 呈现回归（T15–T18）

| 编号 | 操作 | 预期 |
|---|---|---|
| T15 | 全局同时含普通项目、已转项目及多条同名独立运行；搜索或切换范围 | 使用统一状态列，每次有明确归属的用户要求恰有一张主卡，进入后每个交付一张子卡，来源、数量准确；空看板也保留列与发起按钮 |
| T16 | 会话发起两级协作，完成两次验收 | 选中新运行仍是分列看板；首次验收后提纲移到已完成，正文再进入验收；两次通过后共两张已完成卡 |
| T17 | 全局点选同名运行的特定任务，历史及通知重进、审批、重试、返回 | 按运行与任务标识打开正确证据，未加载证据不可误审；重进仍为看板，不重复执行 |
| T18 | 桌面、400×300、深浅主题、键盘和会话折叠 | 看板列、筛选与发起可达；保持项目会话，详情不遮住操作，状态用文字表达 |


### T15–T18 桌面看板校正验证（2026-12-14）

用户反馈要求以任务看板呈现，不再将某次协作的运行回执当作主要页面。修正后全局页固定显示「待执行、进行中、待验收、已完成」四个并列交付列，每项交付独立成卡；按项目/协作筛选，卡片标识其来源和运行，选卡打开证据抽屉。需处理状态另列，发送和详情仍从看板进入。

**真实开发桌面只读核验。** 功能分支 `feature/agent-collaboration-builder` 的 Electron `desktop:dev`（localhost:3100）热更新后，点击「返回任务看板」，确认回到统一状态列而非运行详情。真实现有数据显示全局 8 项：待执行 3、进行中 0、待验收 2、已完成 2、需处理 1；其中 ACB 项目筛选显示 2 项已完成任务，另有 6 项来自普通项目和独立运行。全程未发送消息、审批、重试或改动已有任务。真实画面已留在看板。

**隔离 Electron 与固定模型替身。** 隔离 Next 端口 3125、Electron 使用临时数据根、固定 SSE 模型仅在本机返回预设短文。全局投影加入 10 张测试卡，四列同屏各宽 262.5px，任务数为 5/0/3/2；两张同名卡分别打开不同 run ID，搜索结果正确。[全局看板](assets/mockups/kanban-global.png)、[窄屏键盘操作](assets/mockups/kanban-narrow.png)、[深色模式](assets/mockups/kanban-dark.png)。

T16 实际经隔离 Electron/preload、HTTP、协作账本与固定 SSE 模型完成两次门控，运行 `run-board-4fbbbee9-148a-44fd-9176-3d10d73259ba`：先为 `[waiting_hitl, pending]`（[首次待验收](assets/mockups/kanban-first.png)），通过提纲后为 `[completed, waiting_hitl]`（[第二次待验收](assets/mockups/kanban-second.png)），通过正文后为 `[completed, completed]`（[全部完成](assets/mockups/kanban-done.png)）。独立重启 Electron 并通过通知重新定位仍回到同一全局板、同一运行，revision 未变化（[重进看板](assets/mockups/kanban-reenter.png)）。普通项目会话通过真实 preload 与 IPC 接收器替身验证折叠、切换，甲/乙会话各自接收消息，无跨项目复用。

T18 Chrome 自动化在 400×300 验证四列容器窄屏可见、键盘打开详情、Escape 关闭和 Shift+Enter 保留草稿；浅色/深色与延迟详情返回也通过。Web 协作/看板定向用例 8 文件 64/64，项目 IPC 回归通过。`pnpm lint` 无错误（3462 警告）；架构扫描 1055 文件 0 诊断，架构自测、Core exports 和 OpenSpec strict 均通过。Web type-check 有 15 个与基线逐条比对无新增的诊断。

本轮浏览器端隔离测试使用固定模型响应，未验证外部模型、真实项目 Supervisor 服务端、VoiceOver 实际播报及外部通知投递。完整运行时回归仍有与既有基线相同的测试失败；详情见本节前述 T01–T14 记录。

## 项目选择与协作目录补验（2026-12-14）

- 真实 Electron（localhost:3100）：刷新后从侧栏进入构建器，列表默认显示「冬日清晨 · 一句话写作」v1 已发布和「ACB 简单两级写作验收」v2 草稿，各 2 项任务。选中草稿进入可编辑图，重进后列表与已发布图并排，两个节点及交接均可见。看板选择已有转换项目，全局 8 张卡变为该项目的 2 张已完成卡，「返回全部任务」恢复 8 张。操作前后比对定义列表、项目和独立运行返回内容一致。
- 隔离测试：临时数据根验证无任务项目、旧版项目 JSON、目录重名去重和孤目录排除。Web 通过模拟项目 IPC 验证选择空项目、创建会话并发送至对应 session、切回全局恢复原卡；组件覆盖目录入口、已发布图切换和空目录。定向 Core 9 文件 54/54，Web 9 文件 67/67（含会话、验收、重进及 T15–T18 组件回归）。
- 检查：lint 0 错误、3461 警告；架构扫描 1055 文件 0 诊断，自测和 Core exports 通过。Web 类型检查仍有 15 条已知诊断，本次未新增。
- 边界：真实数据仅有一个已转项目，未创建真实空项目、发送消息或执行审批；普通项目后端与外部模型未实测。本次未复跑窄窗端到端与隔离模型双验收，相关截图和实测范围见上节。

<a id="no-project"></a>

## 独立协作不进入项目（2026-12-15，AC5）

- 修复前，项目接口及看板项目分组均包含「ACB 简单两级写作验收」。重新编译并启动 Electron（localhost:3100）后，项目页首屏 20 项中没有写作协作。项目接口（limit=100）和看板项目分组各 27 个普通项目，旧协作引用均为 0。
- 「我的协作」仍显示 v2 草稿和 v1 已发布协作。全局看板修复前后均为 4 次运行、8 张卡，运行 ID 一致。桌面筛选器仅在「协作运行」列出这 4 次运行。选择尾号 `fd4b0d` 的旧记录可见提纲、正文两张已完成卡，返回全部恢复 8 张。
- 隔离回归覆盖同名普通项目、目录和扁平 JSON、分页、禁止创建、旧文件保留、历史运行直达看板，以及会话、审批和重进。Core 10 文件 55/55，Web 15 文件 114/114。桌面构建通过；lint 0 错误、3566 警告，架构扫描 1062 文件 0 诊断，自测与 Core exports 通过。构建器、看板两项 OpenSpec 严格校验通过；实测旧协作转项目接口返回 HTTP 410。
- Web 类型检查仍有两条已知诊断：`structure-memory-markdown.ts:47`、`chat-input-bar.test.tsx:179`。本轮桌面只读核对，未在真实数据上发起新任务或审批，未复测外部模型。

<a id="parent-tasks"></a>

## 主任务、子任务和历史运行（2026-12-15，AC7–AC8）

本节取代先前「全局按交付平铺」「协作运行逐次列入范围」的展示预期。此前截图保留为对应阶段记录。真实开发桌面 3100 只读观察：2 个可发起协作、5 次写作运行、10 项交付。全局 5 张主卡，待验收 3 张（1/2、0/2、0/2），已完成 2 张（均 2/2）。选择具体协作后另见「历史运行」。没有在用户数据上发送任务或审批。

### 隔离端到端结果

临时 Next 3125、独立 Electron 资料目录、真实 preload、HTTP 与本地 JSON 账本，模型由本机 3126 固定 SSE 替身响应。下表数据来自不同测试阶段，截图只含测试数据。

| 用例 | 操作与结果 |
|---|---|
| T15 主任务概览 | 2 个协作、3 次发起、6 项交付对应 [3 张主卡](assets/mockups/grouped-overview.png)。子任务名称可搜到 3 张，要求关键词「风景」只匹配 1 张。按协作筛选后只显示其 2 次运行。 |
| T16 串行门控 | `run-board-5b28982d-0a10-4098-9744-3f138b93ae0b`：[提纲待验收](assets/mockups/parent-first.png) 时正文保持 pending；首项通过后 [正文待验收](assets/mockups/parent-second.png)。模型记录显示两次均收到用户要求，只有写作收到已通过的提纲；第二次通过后两个子任务均 completed。 |
| T17 定位与隔离 | 重启隔离 Electron 后发送应用内通知激活事件，[重进同一运行](assets/mockups/parent-reenter.png)，revision 未变。两次同协作、同交付标题的 [详情](assets/mockups/grouped-detail.png) 分别命中各自 run ID、要求和 v1；纯查看零写请求。仅批准其中一次的提纲，进度分别为 1/2 和 0/2。 |
| T18 布局与会话 | Chrome 400×300 验证 Shift+Enter、Escape、焦点恢复、保留草稿和键盘打开 [子任务详情](assets/mockups/parent-mobile-detail.png)；1360×860 [深色历史](assets/mockups/parent-dark-filter.png) 显示两项已完成。真实 preload + 模拟项目 IPC 接收器：甲发两条，中间折叠再展开；乙发一条，未混用会话。 |
| T19 首次发起与跨页 | 无历史的「短文创作」有 v1 已发布及 v2 草稿，可选中并按 v1 发起。另经 API 创建 50 条隔离运行，首屏 50 条均属同一协作；直接选另一协作可见剩余 2 条。前者加载更多后 52 个不同历史值，全局加载更多后 54 张主卡。 |
| T20 项目归属 | 临时项目同一会话注入两条用户输入及三条任务创建事件，展示 [两张主卡](assets/mockups/grouped-project.png)，下钻分别只见 [2 项](assets/mockups/grouped-project-children.png) 和 1 项，返回保留当前项目；切回全局共 5 张主卡。正式项目父 ID 和孤立旧任务由 Core 回归覆盖。 |
| T21 受理后丢响应 | 截断真实 POST 的返回，保留服务端落盘结果；[未确认](assets/mockups/grouped-lost.png) 后刷新并核对，只有 1 次 POST、1 条运行 `run-board-e28859fa-71b4-4432-b99d-aeb4a7ce7893`、2 项交付，[恢复到待验收](assets/mockups/grouped-recovered.png)。 |

### 可复跑的浏览器测试

[脚本](../../../../scripts/test-task-board-e2e.cjs) 从空目录另起随机端口的 Next、固定模型和无头 Chrome，覆盖发布 v1 / 草稿 v2、回执丢失后重进、两次验收、主卡进度和历史重开。Node 26.13.1、Chrome、playwright-core 1.66.0 下通过，耗时 36.6 秒。仓库已安装工作区依赖时，可将额外测试依赖装在临时目录，运行：

```sh
board_tools=$(mktemp -d)
npm install --prefix "$board_tools" playwright-core@1.66.0
NODE_PATH="$board_tools/node_modules" node scripts/test-task-board-e2e.cjs
```

定向 Core 10 文件 56/56，Web 15 文件 118/118。lint 0 错误、3567 警告；边界扫描 1064 个生产文件 0 诊断，架构自测、Core exports 及 `launch-collaboration-from-task-board` OpenSpec 严格校验均通过。Web 类型检查仍有两条原有诊断：`structure-memory-markdown.ts:47` 和 `chat-input-bar.test.tsx:179`。

边界：本轮没有调用外部模型、验证项目 Supervisor 真实规划和派发、外部通知投递或读屏软件播报。项目事件回放验证的是已有任务归属；历史输入与创建事件之间缺乏明确因果标识时，交错派发的归属仍受事件顺序限制。未复跑全仓所有测试。

## ACB5-T2 验收矩阵

使用临时数据根、两个发布目标、同名不同内容的两份 PDF、普通文本、错误文件头和越界载荷。不得使用用户实际图纸。

| 条目 | 验收步骤和预期 | 自动化 |
|---|---|---|
| F1 / AC9 | 多选、移除、纯附件和图文说明，各仅发送所选文件一次，空输入禁止发送 | Web 看板及共享输入框 |
| F2 / AC10 | 迟到上传、失败修正、切换、收起、选词、4000/4001 字和核对重发 | Web 看板 |
| F3 / AC11 | 本机同源、专用 IPC、伪造引用、错目标、越界、重放和换件冲突，旧摘要查询 | Web 路由、Core、Desktop |
| F4 / AC12 | 读取普通首步文件、批量顺序与隔离、替换拒绝、恢复和旧目录/批次回归 | Core、Desktop 临时目录集成 |

命令为 pnpm --dir packages/web exec vitest run task-board chat-input-bar agent-collaborations，pnpm --dir packages/core exec vitest run agent-collaboration standalone，pnpm --dir packages/desktop exec vitest run local-batch-inputs collaboration-standalone。人工补验在桌面窄窗口选两份图纸，移除再追加，发送后核对清单、各项会话与重启显示。模拟工具无法证明真实 CAD 建模质量和系统文件对话框表现。

### 2026-12-26 实施前基线

Node 24.22.2，Web 上述范围和 agent-composer.multimodal 通过 290 例，Core 通过 498 例，Desktop 通过 59 例。架构扫描 1192 个生产文件无诊断，自测及 Core 导出验证通过。Web lint 0 错误。类型检查中 Desktop 通过，Web 的 agent-session-sidebar 测试和 structure-memory-markdown 各有 1 条原有诊断，Core 的 legacy-migration 有 9 条。以上仅用于比较，未覆盖新增附件功能。

F4 补充用例：输入三份同名图纸，第二份与第一份内容一致，第三份内容不同。受信分发工具明确排除重复项时，应仅生成两个子项并保持原先相对顺序。擅自省略、改序或跨任务读取必须失败。验证旧任务和没有附件的其他会话无法通过通用文件工具取得本批输入。

### ACB5-T2 集成检查

- Web 以真实 ChatInputBar、模拟文件选择事件和临时数据根串联组件、HTTP 路由、Core 与文件系统。选三份、移除一份、不输入文字，核对只保存剩余两份的原始内容。纯文字发送仍无附件字段。
- 本机回环地址启动 Next 生产构建并使用临时数据根，发布测试协作后通过 multipart 上传两份同名中文 PDF。跨源上传返回 403，首次发起 201，重放 200，交换顺序复用请求号 409。运行绑定与两份文件均已核对。
- 边界验证覆盖 100 份按序受理、101 份拒绝且无请求预留、32 MiB PDF 上传、再多一个字节拒绝，以及移除暂存后重放和读取原件。
- 桌面串联上传路由、受信清单授权和逐项读取，模拟模型流和系统安全存储。通过重建输入服务验证文件内容、顺序与隔离。初测发现受信工具明确排除重复图纸时误拒整批。修复后再用本机安装的 submit_drawing_manifest 处理 3 份同名 PDF 样例，2 份有效、1 份重复，核对两项顺序、文件内容及跨项读取拒绝。

### 2026-12-26 本地验收结果

ACB5-T2 自动化验证目标为“通过该 Story 中定义的测试 case”。F1–F4 通过。按已批准的 feature/agent-collaboration-batch 基线，在隔离目录完成下列回归。

| 范围 | 复现命令 | 结果 |
|---|---|---|
| Web 输入框、看板、发起协议与聊天回归 | `pnpm --dir packages/web exec vitest run task-board agent-collaboration chat- agent-dialog sent-attachments` | 48 个文件，694 例通过 |
| Core 协作、恢复、文件隔离和工具授权 | `pnpm --dir packages/core exec vitest run agent-collaboration standalone assistant-window asset-runtime` | 38 个文件，686 例通过 |
| 桌面输入服务、分发和会话 IPC | `pnpm --dir packages/desktop exec vitest run local-batch-inputs collaboration-standalone flow-batch-tools local-batch-host collaboration-worker-session` | 5 个文件，132 例通过 |

- 另用临时脚本执行上述 9 个跨模块用例，补验本机图纸分发工具和生产构建 HTTP 接口。脚本及业务工具不纳入宿主构建。未读取用户图纸或运行真实建模。
- Web 生产构建与 Desktop 编译通过。单独执行类型检查，Desktop 无诊断，Web 2 条与 Core 9 条的文件、位置、错误码和原因均与实施前相同。
- Web lint 无错误，保留 3509 条警告。架构检查扫描 1200 个生产文件，无诊断。检查器自测、Core 导出白名单和 OpenSpec 严格校验通过。
- 系统文件选择器、原生窗口布局、真实模型与 CAD 输出仍需实机验证。使用测试协作在窄窗口选取两张不同图纸，再添加其中一张的副本，移除副本后发送。确认两份文件分别进入对应会话，重启后核对各项交付与原图。另保留副本再发一次，检查分发工具只生成两项且保留排除原因。自动化使用模拟选取事件、模型流和安全存储，无法覆盖原生交互与建模质量。
