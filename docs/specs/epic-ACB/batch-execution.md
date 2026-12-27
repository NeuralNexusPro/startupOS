# 独立协作如何批量执行

**Review · 2026-12-25 · [Epic ACB](README.md) · 6 个 Story，首批 12 项和后续 3 项均已在本地集成**

用户在 Flow 里放三个节点。分发 Agent 交出清单，建模节点选「按需并发」并填 4，汇总 Agent 生成报告。清单有 20 项时，平台在原建模节点下安排 20 次独立执行。换成 6 张或 60 张都不用重画 Flow。

## 用上游交付路径拆分任务

在上游的「交付文件」中填写**产物相对路径**。下游连接这个节点，执行方式选「按需并发」，填写最大并发数。模板中的 `${index}` 代表一段数字。只有这一段会变化，前缀、后缀和父目录按实际需求填写。路径末尾加 `/` 表示目录。

| 上游产物相对路径 | 上游助手实际交付 | 下游收到的任务 |
|---|---|---|
| `第${index}章.md` | `第10章.md`、`第2章.md` | 两项，先第 2 章，再第 10 章 |
| `models/device_${index}/` | `models/device_001/`、`models/device_003/` | 两项，每个目录里的文件一起交给一个会话 |
| `${index}/` | `001/`、`002/` | 两项，目录名只有编号 |
| `资料/` | 一个目录，内含多份资料 | 一项，材料一起处理 |

例如，用户上传三张图纸，其中两张属于同一台设备。上游助手按设备分组，将资料放在约定的 `图纸-${index}/` 目录下。

```text
图纸-001/
    总图.dwg
    零件图.pdf
图纸-002/
    总图.dwg
```

验收通过后，下游创建两个独立会话。第一项收到总图和零件图，第二项只收到自己的总图。两个目录中的同名文件不会相互覆盖。每个编号是一项，编号可以不连续。请勿在同一次交付中同时使用 `图纸-1/` 和 `图纸-001/`，两者表示同一个编号。

上游助手从本轮交付要求取得实际写入位置。流程中只填写相对路径，无需在助手定义里重复固定输出前缀或让助手编写清单。已发布的旧流程仍按原协议运行，使用新模板时需要发布新版本。

## 按发布流程启动批次

[ACB8-T4](../../../openspec/changes/generalize-collaboration-batch-execution/design.md) 取消桌面端单独的批量授权文件。使用普通文档时，可只配置清单来源和逐项处理两个节点。需要报告时再接一个下游节点。发布后无需重启或维护助手列表。发起时仍需确认本次要读取的本地目录。原生工具、交付文件和历史占用的核验规则见[ACB.8](story-ACB.8/architecture.md#桌面本地授权和兼容)。

## 2026-12-25 原生逐项会话与交付文件

- [ACB8-T3](../../../openspec/changes/reuse-agent-sessions-for-collaboration-items/design.md) 每项使用原助手的普通会话。平台负责隔离附件、调度和核验真实交付。接入协作无需给逐项助手另装看板工具。已完成本地集成，原生问题可在对应子项回答，见[验证范围](story-ACB.8/testing.md)。
- [ACB10-T3](../../../openspec/changes/present-collaboration-deliverables/design.md) 在逐项节点查看进度和已生成文件，在交付物区域预览报告。汇总助手可生成 HTML。自带 GUI 沿用会话展示协议。

ACB10-T3 的看板与双端读取已在本地功能分支集成。选择“交付文件”的展示方式后发布新版本。HTML 需要助手提交真实的自包含静态网页，现有汇总助手仍生成 Markdown。查看原行文件无需启动汇总。

### 两项提案联合验收

`feature/agent-collaboration-batch` 先合入 ACB8-T3 的 `de6cf6d1`，集成提交 `f134ea85`，再合入 ACB10-T3 的 `1f081098`。两份提案各保留独立的任务与验收记录。合并后核对了以下行为。

- **逐项应答与文件读取**　使用两个同名输入、受控模型响应、真实 Web 路由和 Core 宿主。第一项等待回答时，第二项先交付，可从原行下载正确内容。跨项复用文件引用、撤销授权后再读均被拒绝。清单只读取一次，原助手调用及文件证据见 [ACB.8 测试矩阵](story-ACB.8/testing.md)。
- **旧运行**　从临时副本读取并挂载看板，逐项父任务显示“等待处理 · 1 项失败，1 项待补料”。汇总节点等待上游，交付物区域等待交付，没有从依赖推断出来的打开按钮。未派发模型或迁移原记录。
- **双端展示**　Chrome 和 Electron 的 4 项端到端用例通过，覆盖静态内容、隔离、下载确认、键盘返回和撤权。另测窄窗口下的逐项回答和桌面专用通道。见 [ACB.10 测试矩阵](story-ACB.10/testing.md)。
- **联合回归**　按两份提案的扩展范围执行，Core 744 项、Web 685 项、Desktop 322 项，共 1,751 项通过。首次合并后修正两处测试时序，授权函数在宿主登记前开始观测，取消中的卡片移列后再打开。保持运行时的身份核验和停止条件。三个包的 TypeScript 诊断与基线逐字一致。单独执行范围外的 HITL 自动状态问答重放用例，仍与基线一样失败。
- **启用范围**　原助手、本机授权、原运行等 71 份文件核对摘要一致。当时只在临时副本验证 V2，现行启动方式见[桌面兼容说明](story-ACB.8/architecture.md#桌面本地授权和兼容)。未更换线上模型，未用真实图纸发起新建模。原汇总工具交付 Markdown，HTML 展示需要助手实际交付 HTML 文件。

下文记录首批实现及其验收基线。涉及逐项专用入口、从下游打开进度工作台的描述仅适用于调整前的实现。首批验收结果不覆盖这两项。

**首版优先跑通自动交接。** 分发、建模和汇总都能用机器检查时，用户只需处理缺料和失败项，随时可以预览或导出结果。逐图审批、人工驳回后指定部分图纸返工等增强功能留待后续。

## 本批集成范围

2026-12-24 用户确认，本批 12 项在 `feature/agent-collaboration-batch` 本地串接依赖，保留独立提案和任务分支。ACB7-T1 的执行保护与 ACB6-T1 的会话查询在 `4cd4d019` 汇合。节点设置和清单拆分从该提交接续。各任务分开审查、测试和记录提交，合入功能分支后再做联合回归。本批不提 PR，不修改 `dev`。发布、分支清理和部署归档均留待后续授权。

### 2026-12-25 本地联合验收

ACB.6–11 的 12 个提案共 38 个实施工作包，已在功能分支完成本地集成。应用源码验收提交为 `e5bae880`。Web 和桌面均以可替换测试 Agent 完成 20 项三节点试验。重启后仅补做第 3 项和第 7 项，建模共 22 次、峰值并发 4、自动正式汇总 1 次、审批待办 0 条。[测试记录](story-ACB.11/testing.md#local-acceptance)列出逐项结果和未覆盖范围。

系统不为这批任务设置执行时长上限。只有受信宿主通过[工具隔离、授权与恢复检查](story-ACB.11/architecture.md#宿主能力与入口)后，才会开放按需并发。业务工具、真实图纸和系统安全存储需要在获授权的部署环境单独验证。

## 平台改动范围

| 位置 | 用户能做什么 | 平台需要交付什么 |
|---|---|---|
| Flow 节点检查器 | 选择「执行一次」或「按需并发」，后者填写最大并发数 | 保存、校验、发布和冻结执行方式。旧节点默认执行一次 |
| 看板任务详情 | 从任务或子项查看原会话、进度和模型，处理异常，查看交付物 | 关联真实执行会话，复用现有工作台、任务操作和验收入口 |
| 协作运行时 | 提交后可以离开工作台 | 固定清单、按项限流、自动补位、隔离失败、传递结果和恢复执行 |

客户端交互集中在前两处。**用户只需配置执行方式和最大并发数**。下列行为采用平台默认值。

- 一份已验收的清单对应一组子项。每项记录来源、输入版本、当前尝试、执行会话和产物。两张图即使都叫 `01.dwg`，也不会互相覆盖。
- 哪一项先产生结果，就先更新哪一行。待补料和明确失败释放名额，其他图继续。重试只影响指定项。
- 批量任务和子项暂不设执行时长上限，Flow 不增加超时配置。正常运行超过 30 分钟仍继续。执行端定期续租，失联时先核对执行状态，避免同一项被重复派发。
- 逐项父任务可以在第一份模型产生前展示清单。展示进度无需启动下游交付，正式交付继续经过原有验收。

## 实施顺序

12 份独立提案均已通过严格校验并获得用户批准。先实施[执行会话绑定](../../../openspec/changes/bind-standalone-worker-sessions/proposal.md)和[节点执行契约](../../../openspec/changes/define-collaboration-node-execution/proposal.md)。其余 10 份按依赖顺序接入。点击下表的实施任务可查看对应提案、工作包和验收范围。

| Story | 可独立验收的结果 | 依赖 | 实施任务 |
|---|---|---|---|
| [ACB.6 查看执行会话与模型](story-ACB.6/README.md) | 单项任务先能看过程和模型，失败后能回看 | ACB.3、ACB.5 | [会话绑定、看板入口](story-ACB.6/implementation.md) |
| [ACB.7 节点按需并发](story-ACB.7/README.md) | 同一 Flow 可发布不同上限，在途运行不受影响 | ACB.1–3 | [定义与冻结、检查器](story-ACB.7/implementation.md) |
| [ACB.8 清单拆分与产物关联](story-ACB.8/README.md) | 20 个有效输入稳定生成 20 个对应项 | ACB.7 | [清单接收、文件归属](story-ACB.8/implementation.md) |
| [ACB.9 限流与异常隔离](story-ACB.9/README.md) | 任一空位及时补上，单项报错不影响其他项 | ACB.7、ACB.8 | [并发认领、后台推进](story-ACB.9/implementation.md) |
| [ACB.10 增量汇总与交付](story-ACB.10/README.md) | 全量名单先可见，逐项刷新，整批正式交接一次 | ACB.6、ACB.8、ACB.9 | [只读数据、汇总交接](story-ACB.10/implementation.md) |
| [ACB.11 单项处理与恢复](story-ACB.11/README.md) | 长任务不中途失去执行权，补料和重试不重跑整批 | ACB.6、ACB.9、ACB.10 | [续租与恢复、单项处理及联调](story-ACB.11/implementation.md) |

**建议排期**　ACB.6 与 ACB.7 可以同时开始。ACB.6 先用普通交付验收。ACB.7 → ACB.8 → ACB.9 让清单能真正跑起来，再接 ACB.10 和 ACB.11。ACB.11 的续租与恢复可在 ACB.9 后提前验证，整体验收等 ACB.10 接通。运行端就绪前不开放不可执行的批量版本。

## 三个 Agent 的交接

| 节点 | 本地 Agent 负责 | 平台约定 |
|---|---|---|
| 批量图纸分发 | 收图、检查目录和格式、去重、列出排除原因，提交受信清单 | 上游通过后按清单拆项。协作模式只允许平台调度，禁用助手试跑时的页面派发 |
| engine-3d | 每个会话只处理当前图，产出模型和质量记录，缺资料时返回具体问题 | 分配独立输入与输出位置，核验产物引用。格式、几何质量和建模规则留在 Agent |
| 批量建模汇总 | 提供清单、筛选、预览、集中复核、保存和批量导出界面 | 提供经授权的状态和文件引用。正式审批由有权限的人在看板操作，工作台可定位到该任务 |

看板的[单次要求](../../../packages/core/src/lib/features/agent-collaboration/board-request.ts)当前只接收 1–4,000 字的消息。为了少改客户端，**多文件**沿用分发 Agent 的附件入口，先准备好批次，在看板提供短引用。**目录**可随任务要求直接提供执行端获准读取的路径。只有分发工具确认过且属于当前用户的清单才可执行。看板直接多选附件留作后续体验改进。

现有本地试跑助手仍需适配平台清单与回执协议，接入前不能视为已支持看板运行。平台验证使用可替换的测试 Agent，无需提交任何业务资产。

## 联合验收剧本

| 步骤 | 操作 | 观察结果 |
|---|---|---|
| 1 | 三个节点均采用机器检查，关闭人工确认，第二节点上限 4，准备 20 个有效输入 | 清单通过后逐项节点出现 20 行。图上仍为三个节点 |
| 2 | 给足宿主容量，让第 1 项耗时最长，第 2 项先结束 | 初始启动 1–4，第 2 项可查看模型，第 5 项在第 1 项结束前开始。峰值 4 |
| 3 | 第 3 项报告缺尺寸，第 7 项明确失败，关闭工作台再打开 | 服务仍在线时继续补位。18 项已生成、1 项待补料、1 项失败，可先复核已生成项 |
| 4 | 重启服务，回看第 2 项，给第 3 项补料并仅重试第 7 项 | 原 18 项不重跑。两次都成功时，20 个子项共执行 22 次，初次会话记录保留 |
| 5 | 等待全部必需项通过检查，再从汇总交付物查看和下载报告 | 正式汇总 Agent 自动执行一次，全程没有审批待办。查看和导出不触发再次执行 |

排队和执行都结束后，看板按当轮结果自动汇总，列出缺料和失败项。只有所有必需产物通过检查并满足节点交接条件后，才启动正式下游交付。

**既有审批兼容性单独验证。** 显式开启人工确认或包含人工判断标准的节点，仍由指定审批人在看板按节点验收。浏览、导出和重试不能跳过审批，旧决定不能批准新版本。

另测上限 1、输入少于上限、同名不同内容、多端重复推进、断线重连、迟到结果、长租约、取消和非法文件引用。详细用例见各 Story 的 testing.md。以上均为验收目标。

## 实施前回归基线

2026-12-24 在 `6ef55997` 的应用源码上，使用 Node.js 24.22.2 和 pnpm 9.15.9，合并 ACB.6–11 各测试矩阵列出的目录后去重执行。先构建 Pi Agent 适配器，再运行以下命令。

```bash
pnpm --filter @originos/pi-agent-adapter build
pnpm --filter @originos/core exec vitest run src/modules/collaboration-runtime/facade/__tests__/standalone src/modules/collaboration-runtime/facade/__tests__/task-board-projection src/lib/features/agent/__tests__/session-presentation src/lib/features/agent-collaboration src/modules/collaboration-runtime/facade/__tests__/contract-execution
pnpm --filter @originos/web test src/components/os/task-board src/components/os/agent-dialog src/components/workbench src/app/api/collaboration/task-board src/components/os/agent-collaboration src/app/api/agent-collaborations
```

- 已有用例通过，Core 13 个文件 107 项，Web 23 个文件 280 项。新提案的场景仍需分别验证。
- Web lint 为 0 错误、3559 警告。架构扫描覆盖 1122 个生产文件，0 条诊断。架构自测与 Core 导出校验均通过。
- 分包执行 `tsc --noEmit`，Core 本体迁移有 9 条存量诊断，Web 会话侧栏测试和记忆 Markdown 模块各 1 条。执行 `pnpm --filter '@originos/perception-plugin-*' run build` 后，桌面端类型检查通过。后续按文件和诊断内容对照。

<a id="boundaries"></a>

## 共用边界

- 以 `feature/agent-dialog-workbench@c62a41e5` 为规划基线。[Flow 定义](../../../packages/core/src/lib/features/agent-collaboration/types.ts)保存执行语义，[运行绑定](../../../packages/core/src/lib/features/agent-collaboration/run-binding.ts)冻结版本。`editorLayout` 继续只保存展示信息。
- 复用 [OS.25 的会话导航与工作台](../epic-OS/story-OS.25/README.md)。[OS.26 的并发会话](../epic-OS/story-OS.26/README.md)由普通助手窗口管理，批量队列由协作运行时管理。关闭只读查看窗口时，队列继续执行。
- [看板投影](../../../packages/core/src/modules/collaboration-runtime/facade/task-board-projection.ts)补充真实会话定位。[推进器](../../../packages/core/src/modules/collaboration-runtime/facade/standalone-board.ts)保留普通路径。[运行账本](../../../packages/core/src/modules/collaboration-runtime/facade/contract-execution.ts)继续作为执行和验收的唯一事实源。汇总快照可重建，不新增数据库或并行的状态文件。
- Web 与桌面只通过 Core 公共门面组装，API Route 仅做参数、权限和响应映射。业务资产只留本地。既有固定节点、单 Agent 对话和项目 Supervisor 继续走原路径。
- 按 [AGENTS.md](../../../AGENTS.md) 逐项审查和批准提案，隔离实施并保留验证证据。同步更新发生变化的公共接口和架构约束。
