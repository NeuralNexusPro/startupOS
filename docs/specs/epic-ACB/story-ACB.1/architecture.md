# ACB.1 运行作用域接线记录

## 已完成的边界

`agent-collaborations/{id}.json` 保存独立协作草稿，不进入项目目录。`agent-collaboration` Core feature 提供类型、校验和存储；Web API 仅做请求映射；首页入口使用既有 `desktop-layout` 样式与布局。

发布时写入 `agent-collaborations/{id}/versions/v{version}.json` 快照。执行计划从该快照推导交付顺序，检查外部输入、产物相对路径与 Agent 类型；草稿不会进入执行计划。
准备运行时将作用域、版本和执行计划冻结到 `agent-collaborations/{id}/runs/{runId}/binding.json`；该步骤不创建项目目录，也不代表任务已开始。后续运行态必须消费此绑定并把执行状态写入正式运行账本。
正式账本的路径边界已提供显式作用域解析：项目协作沿用 `projects/{projectId}/collaboration-runs/{runId}.json`，独立协作预留 `agent-collaborations/{id}/runs/{runId}/ledger.json`。当前 `CollaborationExecutionStore.start()` 仍只接收项目方案合同，尚不能据此启动独立协作。
运行适配器现可从冻结的绑定生成独立协作 WorkItem 规划，保留 Agent 身份、上游依赖、外部输入、产物引用和 HITL 要求，并拒绝版本不一致或乱序依赖。
`CollaborationExecutionStore` 已支持把冻结绑定持久化为独立协作 `prepared` 账本；重复创建返回同一快照，重启后可按作用域读取并校验绑定版本与工作项。`prepared` 只表示运行定义就绪，尚未开始 Worker 调度或执行验收。
独立协作工作项现沿用该 Store 的文件互斥与 revision 门控：认领写入 operation ID 与租约，提交执行产物后按机器标准进入返工、待人工验收或完成；审批人通过/驳回/要求修改后才改变下游可执行性。重复操作幂等，冲突载荷拒绝。当前仍需真实 Worker 执行和有身份约束的看板审批入口。
读取冻结绑定时还会从不可变发布版本重建执行计划并逐项比对；运行目录内被改写的负责人、依赖或产物定义不能进入账本与 Worker 启动路径。
Worker 准入会在启动前重新核对 `data/agents/{id}` 的实时 Agent 身份和类型，并解析到既有 Assistant / RoleAgent 启动器；目录越界或 Agent.md 符号链接会拒绝。
独立协作 Worker 现通过既有 Assistant / RoleAgent launcher 创建固定会话并执行冻结工作项；回复正文保存在运行目录作为证据，账本再按产物文件与 HITL 策略决定后续状态。失败写入返工，重试采用新 claim；公开 API 与任务看板入口仍待接入。

## 运行时现状

- `collaboration-runtime/facade/session-store.ts` 的 `CreateSessionInput` 必填 `projectId`，自动补 `proj-` 前缀，并把会话持久化到 `data/projects/{projectId}/collaboration-sessions`。
- `engine/supervisor-dag-manifest.ts` 从 `data/projects/{projectId}/solutions/v*/agents.json` 读取拓扑；Supervisor 与 Workflow 路径均使用该目录。
- `engine/supervisor-dag.ts` 用同一 `projectId` 派生黑板、Agent 工作目录及项目协作上下文；看板、产物解析和 HITL 也按项目过滤。
- `sandbox/agent-worker.mts` 的 OriginOS Worker 用 `projectId` 加载 ProjectContext。现有「我的助手」由 Assistant/RoleAgent Launcher 从 `data/agents/{id}` 加载；独立协作不能直接复用项目 Worker 的身份上下文。

因此不能仅给新定义套一个 `projectId` 就宣称运行时接入完成。下一实施阶段需要显式运行作用域（项目或独立协作）、统一的路径解析边界和从协作契约构建拓扑的适配器。既有项目运行路径必须保持兼容。运行状态与交付验收应继续沿用现有账本，不在新 feature 创建第二套执行状态。

## 首个运行接线验收

同一独立协作草稿发布为不可变版本后，创建会话不生成项目实体或项目方案目录；重启后能恢复会话和产物；项目内协作的现有路径与回归测试保持通过。
