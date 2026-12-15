# ACB5-T1 看板会话发起协作任务

## 1. 规格与前置条件（串行）

- [x] 1.1 主负责人审查 Story 六份文档、用例、接口与前置依赖，运行 `openspec validate launch-collaboration-from-task-board --strict`，记录校验、显式批准及可用基线后创建隔离工作树。仅写规格、审查及变更记录。

## 2. 实施（2.1 和 2.2 可并行，2.3 串行）

以下每个工作包使用独立 subagent、Task 分支及 worktree。主工作树仅编排和集成。每个子代理必须返回提交、文件清单、对应测试结果和未覆盖项。

- [x] 2.1 依赖 1.1。Core 子代理仅写 `packages/core/src/lib/features/agent-collaboration/`、`packages/core/src/modules/collaboration-runtime/facade/` 及目录内测试。实现快照目录、幂等绑定、逐项推进、Worker 要求与独立运行投影。以 T03–T11 的临时数据根、并发重放和账本证据验收。
- [x] 2.2 依赖 1.1。Web 交互子代理仅写 `packages/web/src/components/os/task-board/` 、`packages/web/src/services/agent-collaboration/` 及目录内测试，另接线 `packages/web/src/app/home/desktop-layout.tsx` 的通知定位和无发布跳转。按约定响应样本接入筛选、输入、状态、恢复与项目会话隔离。以 T01–T04、T08–T13 组件测试和窄屏截图验收。
- [x] 2.3 依赖 2.1。接口子代理仅写 `packages/web/src/app/api/agent-collaborations/`、`packages/web/src/app/api/collaboration/task-board/` 及目录内测试。调用 Core 公共门面并验证 T03–T11 的 HTTP 状态、旧请求、错误与重放。返回接口契约对照及测试输出。

- [x] 2.2a 根据用户反馈校正 2.2 的看板呈现。在原 Web 工作树和范围内完成统一分列、卡片、筛选及侧边验收，复核 T15–T18 和原路径。

## 3. 集成、回归和交付（串行）

- [x] 3.1 依赖 2.1–2.3。主负责人逐个审查并合入提案分支，每次运行受影响测试，按实际公共 API 和路径同步 `AGENTS.md`、Story 及 `docs/changes/`，记录提交和差异检查。
- [x] 3.2 依赖 3.1。主负责人创建“通过 Story ACB.5 ACB5-T1 定义的测试 case”验证 goal。执行 T01–T14、协作模块回归、真实桌面、架构、类型基线及 OpenSpec 严格校验。在 testing.md 记录证据、人工步骤与剩余风险。
- [ ] 3.3 依赖 3.2。主负责人确认前置能力已集成、回归通过且获得合并授权，再合入 dev，记录合并提交；核实无未合并工作后清理本提案及任务分支和工作树并核对清单。

## Workflow follow-up

- 部署完成后按 OpenSpec 归档，检查正式规范与归档记录。

1.1 证据：`0b39ffe`，校验与基线例外见 `docs/changes/acb5-board-launch.md`。已建立互相隔离的 Core 和看板工作树。

2.1 证据：Core 提交 `2542dfa` 已通过 `e4458cc` 合入。集成后 Core 定向回归 9 文件 53 项通过，含新增 7 项。

2.2 证据：`d9ae6eb`、`7cfed63` 分别经 `01a82d0`、`c51cbaa` 合入，两次 Web 回归 48/48、51/51。后者包含超时任务显式重试、离开后恢复待核对请求、400×300 布局修正。

2.3 证据：`618e56e` 经 `25c3289` 合入，Web 回归 60/60（含 14 项接口）。

3.1 证据：依次审查并合入；规约、文档索引与变更记录见 `53c54ca` 及本次验收记录。相对 `4c00236` 差异检查通过，原 CRLF 文件按 `core.whitespace=cr-at-eol` 核验。

3.2 证据：[T01–T14 实测、截图与边界](../../../docs/specs/epic-ACB/story-ACB.5/testing.md)。真实开发桌面只读核验；在隔离 Electron 及本地模型替身上验收两次交付和重进。运行时 15 项失败和 Web 类型 15 项诊断均在基线中；未验证外部模型和真实项目服务端。3.3 仍待前置集成、完整回归与合并授权。

2.2a 证据：Web 看板提交 `ff6208f`，统一全局交付列及详情抽屉；T15–T18 在隔离 Electron/浏览器通过，真实 3100 桌面只读确认更新。详见 Story testing.md「T15–T18 桌面看板校正验证」。


## 用户补充：项目选择与协作目录

- [x] 4.1 看板项目筛选读取完整项目目录；选择尚无任务的项目时也加载对应看板，继续保留全部任务、项目内任务和独立运行筛选。
- [x] 4.2 构建 Agent 协作进入后直接显示已保存协作列表；可选中既有草稿或已发布协作，保留未保存修改保护与新建入口。
- [x] 4.3 为项目范围与协作目录补充组件回归，更新 Story 交互及测试记录，运行定向 Web 测试和 OpenSpec strict validation。

## 5. 协作与项目分离

- [x] 5.1 运行面板按所选运行直达看板，停用转换接口，禁止新建协作类型的项目。
- [x] 5.2 项目列表和看板排除旧引用，保留原账本、历史定位和同名普通项目。
- [x] 5.3 回归项目分页、看板、历史定位及真实桌面，见 [验收记录](../../../docs/specs/epic-ACB/story-ACB.5/testing.md#no-project)。

## 6. 协作范围和主子任务

- [x] 6.1 按协作标识去重、单独分页，分开发起版本和历史定位。
- [x] 6.2 按独立运行、项目父任务或旧输入事件聚合主卡，保留子任务看板和原验收入口。
- [x] 6.3 回归双人交付、同会话多次要求、通知重进、丢失回执和跨页筛选，记录[环境与边界](../../../docs/specs/epic-ACB/story-ACB.5/testing.md#parent-tasks)。
