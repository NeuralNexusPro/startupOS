# ACB.7 架构设计

## 现状与影响模块

`packages/core/src/lib/features/agent-collaboration/types.ts` 中的 `CollaborationDelivery` 已包含依赖、交付和验收规则。`editorLayout` 只表达位置与视口，执行设置应存放在交付定义。

## 数据、接口与状态

交付节点通过可选字段 `execution` 记录执行方式。缺省等价于 `once`，按需并发必须显式指定上限。

```ts
type DeliveryExecution =
  | { mode: 'once', maxConcurrency?: never }
  | { mode: 'forEach', maxConcurrency: number }
```

草稿与发布共用 `editor.ts` 的校验和定位能力。发布端独立校验模式、上限和依赖数量，不能用默认值掩盖坏数据。`execution-plan.ts` 把字段带入步骤，`run-binding.ts` 固定版本，`standalone-work-item-plan.ts` 保留语义供调度器使用。禁止改写旧快照或给静态任务补出动态子项。

`validateDeliveryExecution` 与 `validateAgentCollaboration` 使用宿主注入的 `CollaborationExecutionCapabilities`。仅显式传入 `supportsForEach: true` 才能发布逐项节点。草稿可暂未连线，执行配置必须结构合法。批量功能随运行端支持情况开放。先部署能识别并拒绝不支持模式的读取端，再对齐写入端，最后开放编辑。

`buildAgentCollaborationExecutionPlan` 复制已发布的执行配置。`prepareAgentCollaborationRun`、`prepareBoardRunBinding` 和可发起版本列表都按当前宿主能力筛选。看板重放可能初始化账本，因此同样需要检查。能力标志不写入计划。只读预览和历史读取允许识别逐项模式，重读绑定时按原发布版本和已冻结的 Agent 身份核对完整计划，不依赖当前注册表。对象键顺序不影响核对，节点与依赖的数组顺序必须一致。

### 工作项与执行入口

`planStandaloneWorkItems` 只为每个交付节点生成一个顶层工作项，复制已冻结的 `execution`。历史缺省仍省略。重读账本时先剥离动态运行状态，按原计划核对剩余字段。保留执行方式和并发数参与比对，再检查尝试与操作记录。

`inspectStandaloneRunWithBinding` 允许只读查看。`inspectStandaloneRunForExecution` 在普通执行前检查整份计划。即使当前选中的是普通上游节点，只要宿主不能执行后续逐项节点，也不能启动 Worker。准备账本、认领、确认、提交、失败记录和验收在写入前复核执行能力。测试可注入能力准备快照，逐项父节点不得交给单次执行器。

### 编辑状态

`definitions.capabilities(signal)` 在 Web 通过 `GET /api/agent-collaborations?view=capabilities` 查询，桌面通过 `dispatchStandaloneBatch` 向主进程查询。能力响应、发布和可发起列表均由[当前受信宿主](../story-ACB.11/architecture.md#宿主能力与入口)核验。失败或缺少支持声明时默认关闭。保存定义不携带能力标志。

`concurrencyInputs` 按节点 ID 保存输入原文，允许在编辑中短暂清空。仅合法值写回交付定义。保存与发布复核原文，禁止用先前合法值替代当前非法输入。撤销和重做同时恢复定义与输入，不持久化缓冲或修改布局。

检查器读取宿主能力，在能力缺失时禁用执行方式选择并保留已有上限。保存、快捷键保存、离开前保存和发布均检查当前输入。按错误字段定位节点并滚动到对应控件，已禁用的控件由相邻说明接收焦点。已发布版本只读。

## 性能与安全

校验不读取文件或启动 Agent。发布时只处理节点与边，不按输入量预生成节点。服务器用正安全整数校验，排除隐式转换和无界并发分配。

## 依赖方向与架构规约

Flow 检查器与 Zustand → `@originos/core/lib/features/agent-collaboration/editor`。Web 服务 → API 边界 → Core 业务门面。保持纯编辑模块可在浏览器加载，服务端模块不进入客户端。

遵循 [AGENTS.md](../../../../AGENTS.md) 和[共用边界](../batch-execution.md#boundaries)。本文接口名称为设计建议，公共接口和持久化变更在对应实施提案中定稿。
