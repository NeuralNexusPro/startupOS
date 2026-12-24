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

## 性能与安全

校验不读取文件或启动 Agent。发布时只处理节点与边，不按输入量预生成节点。服务器用正安全整数校验，排除隐式转换和无界并发分配。

## 依赖方向与架构规约

Flow 检查器与 Zustand → `@originos/core/lib/features/agent-collaboration/editor`。Web 服务 → API 边界 → Core 业务门面。保持纯编辑模块可在浏览器加载，服务端模块不进入客户端。

遵循 [AGENTS.md](../../../../AGENTS.md) 和[共用边界](../batch-execution.md#boundaries)。本文接口名称为设计建议，公共接口和持久化变更在对应实施提案中定稿。
