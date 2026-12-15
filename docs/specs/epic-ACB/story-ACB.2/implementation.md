# 实施规划 — Story ACB.2

**最后更新：** 2026-12-14 · **状态：** Review，ACB2-T1 已集成

## Story Task 与 Proposal

唯一可独立交付单元 **ACB2-T1：以 Flow 完成协作创作与契约闭环**，对应唯一 [Proposal](../../../../openspec/changes/refactor-agent-collaboration-flow-builder/proposal.md)。以下 W1–W5 是该 Proposal 内工作包，不递归创建 Proposal。

2026-12-14：用户确认开始实施既定 Story。使用临时安装的 OpenSpec 1.4.1 生成变更并通过严格校验。以 `dev` 为集成基线，接入用户指定分支的协作实现；各工作包在独立工作树实施，验证后回到 `feature/agent-collaboration-builder`。

## 有序工作包

| 工作包 | 范围与负责角色 | 依赖与并行 | 必需测试与证据 |
|---|---|---|---|
| W1 契约纯能力与布局兼容 | Core 角色：feature types、纯 editor/validator、definition 持久化、Core exports 与配套规约清单 | 前置，串行 | 纯命令、旧 JSON、布局往返、发布快照/执行计划回归；导出白名单验证 |
| W2 状态与请求适配 | Web 状态角色：新增 builder store、services/agent-collaboration | 依据约定的 W1 接口；可与 W3 并行，写入范围不重叠 | dirty/history、旧响应隔离、失败保留、保存发布顺序与离开保护测试 |
| W3 画布组件与交互 | 前端体验角色：components/os/agent-collaboration/flow，不改主 Builder/RunPanel | 依据约定的 W1 接口；可与 W2 并行 | 节点、连线、详情、问题定位、键盘和容器测试；浅深主题截图 |
| W4 集成与端到端 | 集成角色：Builder、RunPanel 接入、薄 API route、必要 home 展示接线及集成测试 | 依赖 W1–W3；串行 | 旧两级写作样例、发布修订、原运行与任务看板跳转、桌面重启恢复 |
| W5 验收与交付 | 验收角色：testing.md、Epic 状态、双份 changelog、验证 goal 与审查材料 | 依赖 W4；串行 | AC1–AC9、架构检查、性能记录、strict validation、审查/合并/清理证据 |

## 实施步骤与文件范围

1. 按 [AGENTS.md](../../../../AGENTS.md) 完成一个 Task 对应一个 Proposal，读取现有 changes/specs、CLI instructions，写中文 proposal/design/spec deltas/tasks，strict validation 并审查批准。
2. 依仓库 Proposal/Task worktree 规约组织：应用源码在隔离 subagent Task worktree，Proposal 主工作区做编排与集成；详见 [任务单](../../../../openspec/changes/refactor-agent-collaboration-flow-builder/tasks.md)。
3. 先实现并验证 W1，冻结纯编辑 API 与可选布局契约。避免直接从客户端导入带 fs 的现有 barrel。
4. W2/W3 使用互不重叠目录；画布事件与键盘事件消费同一命令，组件不自行维护业务依赖副本。
5. W4 替换原长表单，将运行信息收进按需入口；以旧版格式样本复核，不修改用户运行数据。测试使用临时数据根。
6. W5 创建自动化验证 goal，目标明确为“通过 Story ACB.2 testing.md 中的测试 case”，记录每例结果、人工项和风险；通过审查后才按仓库流程集成、归档与清理。

## 迁移、兼容与回滚

无静默迁移。旧契约/版本用确定性布局投影，用户保存才附加布局；未知节点坐标丢弃，不删除未知业务字段。既有通知 ID、交付标准、externalInputs 与 artifactPath 原样往返。发布和修订保留现有版本语义，执行器不读 editorLayout。

回滚恢复原构建入口即可读取既有契约；可选展示字段不得影响执行。风险为旧客户端保存后布局丢失、画布库容器尺寸/主题样式冲突、Node 模块进入客户端 bundle，以及现有跨窗口覆盖行为；均须在对应测试或发布说明记录。

## 审查要点

- 构建是否主要通过画布完成，而非把旧长表单移到另一栏。
- 节点是否按 delivery 标识；Agent 多次使用、分叉汇聚、最后入边移除是否正确。
- 增删改连线、undo/redo、校验、保存往返是否共享同一契约。
- 是否区分结构校验/草稿保存/发布、保存成功/可发布、定义状态/运行状态。
- 发布/修订、任务看板、历史与项目转换是否保持原版本定位。
- 新 Core 公共边界与规约清单同步，API route 无业务规则，组件不依赖 server barrel。
- 无额外全局品牌变更、随机颜色、手写内联业务样式或运行数据改写。

## 验证、部署与记录

测试命令及矩阵见 [testing.md](testing.md)。测试记录以集成结果为准，尚未部署。桌面开发环境启动状态与当前 Story 完成状态分开记录，不能以开发窗口已打开代替 Flow 验收。

| 日期 | 完成内容 | 未完成内容 |
|---|---|---|
| 2026-12-14 | Story、Proposal、W1–W4 与 W5 自动化验证及截图 | 原生关闭、读屏、触控板等人工复核；审查、合入主线与部署 |
