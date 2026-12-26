# ACB.10 架构设计

## ACB10-T3 展示边界调整

看板用本节点的账本投影展示实时进度。下游详情从交付定义和本次真实文件回执取得展示方式，不再从上游依赖推断按钮。受信助手界面可继续使用下文的显式授权协议。交付 HTML 仅使用隔离预览，不继承该协议。文件摘要须独立于执行说明核验。详见[数据与权限设计](../../../../openspec/changes/present-collaboration-deliverables/design.md)。下文保留前两项任务的实现基线。

### 文件交付读取

`artifactDisplay` 可省略或显式指定 `default`、`markdown`、`html`。预览配置须与安全相对路径的格式匹配。字段随发布版本进入运行计划。文件提交时，Core 在写锁外分块读取实际文件，锁内复查版本，并把字节数、文件版本、内容摘要和独立的说明摘要写入提交操作。批准当前文件前重新验证。旧账本只有文字说明时仍能查看说明，无法证明文件来源时不开放新文件接口。

看板投影用可选标记 `standalone.hasFileDelivery` 区分正式文件交付与内部清单、逐项集合、文字任务。该标记只代表节点声明了文件。是否已有可读文件要查询本次实际提交。逐项父节点的展示偏好仅应用于原行中名称格式相符的文件，其他文件只提供下载。普通和逐项文件共用 `DeliverableFiles`，按已核验的 `artifactDisplay` 显示操作。历史冻结计划用 `inspect-frozen` 规则只读比对，发布、实际执行与读取文件须满足当前规则。

Web 通过同源 `POST /api/collaboration/task-board/deliverables`，桌面主框架通过 `window.electron.collaboration.readStandaloneDeliverables` 发出 `list` 或 `file` 操作。命令不接收真实路径、会话号或审批人身份。双端按冻结计划中是否有 `forEach` 识别批量运行。即使汇总请求没有子项标识，也要核对已就绪的批量宿主与原运行归属。返回前复查绑定、授权和引用时效。Web 返回原始文件流，桌面返回字节数组，均不直接作为受信页面打开。

从 `@originos/core/modules/collaboration-runtime/facade` 调用 `readStandaloneDeliverables` 查询元数据，使用 `readStandaloneDeliverableFile` 按预览或下载目的读取。调用方只提供协作、运行、工作项及可选的子项定位。文件引用期限为 60 秒，引用固定提交版本和文件，读取时仍需重新授权。待审文件要求当前审批人，原行产物要求当前行的原始授权。文档预览上限 2 MiB，原行文件和下载上限 64 MiB。HTML 内容只供不受信的静态预览使用。

### Web 文件授权

`POST /api/collaboration/task-board/deliverables` 接受 `list` 和 `file`，限本机同源。列表和失败状态使用 JSON。文件作为不可缓存的二进制附件返回。普通文件按本机用户和冻结运行核权。若登记了宿主的 `authorizeDeliverable`，还需服从其当前限制。待审产物须由该回调独立提供审批身份。未登记该身份时不开放待审文件。原行文件的授权跟随当前登记的批量宿主，关闭后拒绝读取。查询不创建执行宿主。

## 现状与影响模块

`standalone-run-executor.ts` 仅向执行中的下游提供已通过验收的上游证据。用普通依赖提前触发第三个 Agent 会违反交接条件。工作台已有受信展示与同源页面约束。运行门面提供受限的观察入口，让汇总 Agent 在正式交接前读取批次状态。

## 数据、接口与状态

分开处理查看和执行。

- **观察**　根据冻结的直接依赖和 Agent 声明的受信工作台能力，向有权查看该运行的用户开放只读数据。沿用看板详情和工作台容器，在未启动正式会话时使用已注册的 Agent 页面与运行作用域。缺少合法页面时不给任意 URL，也不伪造会话或工具回执。
- **快照**　`runId、workItemId、revision、items[]、counts`。每行含 `itemId、ordinal、displayName、attemptId、status、artifactRefs、issue、reviewState`。先读账本全量，再按版本取变更。首版可复用看板轮询，比对行版本。断档或重新连接直接补全量，无需独立消息系统。
- **阶段汇总**　当排队、运行和执行状态不明的数量均为零，按批次和当前各项尝试及结果摘要确定本轮标识。以此幂等汇总计数与问题，视图可从账本重建。重试后同一行进入新一轮。汇总页不写执行状态，无需为每个结果唤醒语言模型。
- **正式交付**　所有必需项满足检查后，以完整证据集合交给父节点既有机器检查与 HITL 门控。只有全部必需上游通过后才按原调度认领下游一次，提供整批已验收引用。失效证据或仍有缺口时保留可查看的部分结果，不改变交付完成状态。

审批详情沿用 `useTaskDrawer` 打开时的证据快照。汇总页可实时更新，审批抽屉只能提示已有更新。提交决定时由服务端比对正在审核的证据摘要及版本，过期时要求重新打开核对。

### 只读批次接口

服务端从 `@originos/core/modules/collaboration-runtime/facade` 调用 `readStandaloneBatchProgress(access, query)`。查询定位包含协作定义、运行、逐项父节点和观察节点。宿主提供主体与已授权运行，并按冻结的下游 Agent 核验工作台登记。只有声明 `batch-progress`、登记范围完全相符且直接依赖该父节点的页面才能获得数据。失去授权时返回 `unavailable`，看板详情保持可用。

首次查询省略 `cursor`。后续传入 `batchKey` 和 `revision`。同版返回空增量，连续版本按最后一次操作返回发生变化的行。版本跳跃、批次切换或不带游标时返回全量。客户端以 `baseRevision` 核验增量基准，按行标识合并，整批计数取响应中的 `counts`。同一版本的重复响应不增加条目。问题描述只使用公开分类。

`readStandaloneBatchCandidate` 要求匹配批次标识、子项、行版本、当前尝试和文件引用。只返回核验后的定位与元数据。其他行提交不会让当前选择失效。宿主使用 `readStandaloneItemFile` 核验文件，并在消费回调内再次确认候选和权限后才交付内容。`reviewState` 仅标识有无候选，不代表审批结论。

### 阶段统计和集合证据

当排队、运行和待核对数量都为零，`readStandaloneBatchProgress` 的全量与增量响应附带 `stage`。其中 `roundId` 绑定冻结运行、清单和按原顺序排列的当前尝试、状态与结果摘要，`stopped` 表明批次已停止或有已取消项，`issues` 只列子项标识、序号及缺料、失败、取消三类状态。换页、重连或无关审批不改变本轮标识。当前轮仍有未决项时不提供阶段统计。

工作台合并全量、增量和空增量后，根据完整条目复核计数、问题行的顺序、标识和状态，再把统计转发给当前页面。重新订阅可在相同账本版本补齐统计。旧宿主可省略该字段，进入新尝试后不沿用上一轮统计。

仅当全部条目均已提交且未停止，`standaloneBatchCollection` 才能生成包含当前文件引用、大小及摘要的清单和证据文本。正式交接前通过 `checkStandaloneBatchCollection` 在运行锁外逐项核对授权、输入与文件，在写入或认领时对当前账本执行 `recheck`。查看统计不授予文件访问或交接权限。

### 上游验收与普通任务重试

`StandaloneBoardHost` 在最后一项落账后核对集合及全部上游依赖。缺料、失败、取消、待核对和缺少退出证明的旧尝试都会阻止交接。父节点以有序集合记录证据和机器验收结果，不占用普通 Worker 会话。已配置人工确认的节点沿用原审批流程，必须核对打开时的运行版本、工作项版本和证据摘要。

下游使用普通 Worker、原 Agent 工具和发布时约定的交付形式。普通依赖保留文件路径和证据。逐项父节点提供 `upstreamArtifacts[].collection`，通过 `read_batch_collection` 分页查看引用。Agent 私有工具可在当前调用内通过 `getWorkerInputs()` 读取已授权的引用及文件流。读取前复核当前认领及文件授权，会话结束后撤销访问。平台不指定下游工具、报告格式或打包方式。

看板对符合条件的失败任务显示“重试此任务”。批量运行使用 `retryTask`，携带运行、任务、操作号及预期运行和任务版本。重复提交同一请求只接纳一次。既有清单、逐项会话和文件保持原样。版本过期、已请求停止或仅租约过期时拒绝重试。逐项父节点的单行恢复继续使用原尝试及文件授权。

Web 提交同源 `POST /api/agent-collaborations/runs`，Electron 通过 `dispatchStandaloneBatch` 调用主进程。只有宿主核实为普通运行并返回 `ordinary` 时，才继续原普通交付执行。受理后按运行定位只读核对。重试的任务已完成且有后继时，沿用普通调度推进依赖已满足的任务，末端任务只刷新状态。两端均按提交时的版本核对操作号、交付项和适用的上游证据版本，未确认时不得通过 Web 补发。

### 工作台接入协议

Web 宿主通过 `registerWebBatchProgress` 登记受信入口，桌面主进程调用 `StandaloneBatchProgressIpc.install`。登记关联主体、协作及版本、运行、父节点、观察节点、Agent 身份、页面标识、入口 SHA-256 与只读文件授权端口。关闭登记立即撤销未消费的票据。没有登记时工作台显示不可用，原任务详情仍可返回。

Web 使用同源 JSON POST `/api/collaboration/task-board/batch-progress`，响应禁用缓存。桌面仅通过受信主框架的 `window.electron.collaboration.readStandaloneBatchProgress`。两个入口统一接受 `progress`、`grant`、`file` 三种命令。每份文件单独换票，有效期 60 秒，票据绑定来源和当前候选，只消费一次。完整快照与增量均含整批计数，`canceled` 行不提供候选。

工作台只加载固定的 `/api/sandbox/apps/agents/{agentId}/viewer`。父窗口发出 `batch:ready` 后，页面原样回传本轮作用域，使用 `batch:subscribe` 订阅，接收 `batch:progress`。预览请求 `batch:read` 对应 `batch:file`。多选请求 `batch:save` 经宿主确认后按原顺序返回 `batch:result`。文件选择仅携带 `itemId`、`itemRevision`、`attemptId`、`ref`。切换文档或关闭窗口即停止订阅，不停止执行。

## 性能与安全

页面只获取短期受控资源引用，读取时重新校验身份、批次、当前尝试和文件完整性。不得向 iframe 暴露全盘路径、通用写权限或任意导航。沿用已有文件保存能力，受限场景由 Agent 在授权范围内导出。

## 依赖方向与架构规约

Agent 工作台 → 受控 Web 或桌面服务 → Core 只读投影及 Agent 公共接口。正式验收走原看板命令。平台不打包私有页面、格式校验器或压缩工具，不为模型业务另建表。

遵循 [AGENTS.md](../../../../AGENTS.md) 和[共用边界](../batch-execution.md#boundaries)。本文接口名称为设计建议，公共接口和持久化变更在对应实施提案中定稿。
