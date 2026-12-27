# Story ACB.5 实施：ACB5-T1

状态：ACB5-T1 已在指定功能分支完成实施和分层验证，尚未合入 dev。实施边界见[工作包](../../../../openspec/changes/launch-collaboration-from-task-board/tasks.md)。

1. 对照目标分支核验前置依赖。当前 dev `dd1fd5b` 尚无 `agent-collaboration` 定义和独立运行执行器。按规约先同步前置能力；已获批隔离验证例外，用指定功能分支的前置能力作测试基线，记录范围与补偿，合入 dev 前仍须集成依赖。
2. 获批后独立工作树并行。Core 改 `board-request.ts`、`run-binding.ts`、`standalone-board.ts`、`contract-execution.ts`、对应 `index.ts`、`standalone-run-executor.ts`、`standalone-agent-worker.ts`、`task-board-projection.ts`、`facade/index.ts` 和测试。Web 改 `SupervisorTaskBoardWindow.tsx`，拆分 `TaskConversation.tsx`、`RunReceipt.tsx`、`useBoardRuns.ts`、`services/agent-collaboration/board.ts` 及测试。`app/home/desktop-layout.tsx` 负责定位参数、返回构建器回调、入口文案与看板容器的窄屏布局，由通知和运行面板直接定位协作运行。`project-service-real.ts` 禁止创建协作项目并过滤旧记录，旧 POST `/api/agent-collaborations/projects` 返回 410。分支写入范围互斥。
3. Core 接口确定后单独接入 `api/agent-collaborations/route.ts`、`runs/route.ts`、`runs/request.ts` 和 `api/collaboration/task-board/route.ts` 及路由测试。检查旧准备路径、非法动作、请求冲突和仅查询无副作用。
4. 串行集成，检查跨项目消息隔离、执行前后摘要、重复派发、审批门控和重启历史；按[测试矩阵](testing.md)跑回归与桌面验收。合入前同步 `AGENTS.md` 与 `docs/changes/`。

旧绑定及账本无需重写。回滚先停新发起，保留兼容执行端直到在途运行结束。直接降级会使后续 Agent 漏读单次要求；不得删运行、证据或请求索引。

2.2 呈现校正沿用原看板 Web 工作包，复用已有投影及请求服务。全局列表、按项目重复分列和回执清单改为共用任务卡与列；独立运行按需读详情。回滚只影响展示，不修改运行数据。

AC7–AC8：Core `task-board-projection.ts` 补充主任务来源和协作分页；Web 通过 `useCollaborationCatalog`、`boardTasks`、`TaskKanban` 与原详情抽屉实现按协作筛选、主卡进度、下钻和验收。无新增写入模型或旧数据迁移。端到端复验步骤见 [testing.md](testing.md#parent-tasks)。

## ACB5-T2 复用聊天输入框发送附件

[工作包](../../../../openspec/changes/attach-files-to-board-launch/tasks.md)。先约定上传回执、运行摘要和授权，再并行改 Core 的 board-request、run-binding 和执行输入，Web 的 TaskConversation、ChatInputBar、board 与路由，Desktop 的批量 IPC 和 local-batch-inputs。集成审查重放、文件作用域、上限及旧请求。无需迁移，回退先停止新上传并保留在途文件。
