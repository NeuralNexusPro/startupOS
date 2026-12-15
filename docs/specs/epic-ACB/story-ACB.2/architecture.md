# 架构设计 — Story ACB.2

**版本：** 2.0 · **最后更新：** 2026-12-14 · **状态：** Review

## 目标与规约符合性

保留 `AgentCollaborationDefinition` 的交付语义，以 Flow 编辑同一契约。使用现有 React、TypeScript strict、Tailwind、Zustand、shadcn/ui、`@xyflow/react` 与 `@dagrejs/dagre`，不引入运行引擎、数据库或后端框架。

依赖保持 `app 边界 → components → Web service/store → Core feature → storage/shared`。Core 不依赖画布库、Web 或 Electron，业务校验通过 Core 公共 API，跨包导入只走显式 exports。客户端与发布服务共用同一套连线和契约规则。

## 模块与职责

| 模块 | 职责与改动 |
|---|---|
| `packages/web/src/components/os/agent-collaboration/AgentCollaborationBuilder.tsx` | 页面编排，接入列表、画布、详情、保存与发布；拆除长表单。 |
| 同目录 `flow/`（新增） | Canvas、DeliveryNode、Inspector、graph 布局适配、助手选择器、问题定位和键盘关系导航；只承载展示与事件。 |
| `packages/web/src/store/agentCollaborationBuilderStore.ts`（新增） | 每个构建器实例独立的 Zustand store 工厂；契约编辑、选择、历史、dirty、请求归属。 |
| `packages/web/src/services/agent-collaboration/`（新增适配） | 协作定义与执行预览 API 客户端；不得导入 UI。 |
| `packages/core/src/lib/features/agent-collaboration/` | 保留权威定义/发布校验；增加客户端安全的纯契约编辑/校验模块及可选布局结构校验。 |
| `packages/web/src/app/api/agent-collaborations/route.ts` | 薄边界，仅透传可选布局，保持现有错误映射。 |
| `AgentCollaborationRunPanel.tsx` | 启动和查看历史运行，按所选运行直达任务看板，不创建项目。 |

`home/desktop-layout.tsx` 接入窄屏导航与离开保护，不加入状态业务。Desktop IPC 与感知插件不新增接口；桌面与 Web 共用当前请求通道，需要验收桌面实际持久化路径。

## 唯一事实源与图映射

| 画布概念 | 权威数据 | 约束 |
|---|---|---|
| 任务节点 | `deliveries[i]`，节点 ID 为 delivery ID | 不按 Agent ID 合并；同 Agent 多节点合法。 |
| Agent 身份 | `agentId` + 当前可用助手列表 | 不从节点标题反推身份。 |
| A→B | `B.dependsOn` 含 A 的 delivery ID | 一对依赖只有一条边；边 ID 可确定性派生。 |
| 输入来源 | `dependsOn` 上游产物摘要 + `externalInputs` | 当前为任务级依赖，不引入事实类型/字段映射。 |
| 最终交付物 | 协作 `finalDeliverable` | 顶部目标说明，不伪造执行节点或新绑定规则。 |
| 布局 | 可选 `editorLayout` | 仅坐标与视口，不储存 Agent/边/条件/验收状态。 |

Zustand 中的 `definition` 是编辑态唯一契约；Flow nodes/edges 从它投影。连线、删除、字段修改走命令，再重新投影；禁止同时保存可独立编辑的 edge 数组与 `dependsOn`。

## 纯模块与客户端边界

当前 `definition.ts` 同时导入 Node 文件系统、paths 和用户 registry，不能直接进入客户端 bundle。已将 `validateAgentCollaboration` 的纯规则与编辑命令放入不含 Node 依赖的模块；安全路径检查使用字符串规则，并以现有测试证明与服务端一致。服务端发布仍调用同一 validator，不复制规则。

为客户端纯能力增加最窄的显式 Core export（`@originos/core/lib/features/agent-collaboration/editor`），不得从 server barrel 引入 fs。类型继续走现有 types export；exports 变化同步架构规约的公共边界清单及变更记录，并运行 exports verify。

连接命令在修改前按权威图规则检查自连、重复与成环；删除命令清理所有依赖。现有通用 cycle issue 只有 `deliveries` 路径，纯图检查可返回 cycle delivery IDs 供定位；发布错误结构保留 `path/message` 兼容，不能因未返回具体节点而隐藏摘要。

## 布局与持久化方案

为定义添加可选、非执行的 `editorLayout`，在现有 JSON 文件同次原子保存：

```typescript
interface CollaborationEditorLayout {
  schemaVersion: 1;
  nodes: Record<string, { x: number; y: number }>;
  viewport: { x: number; y: number; zoom: number };
}
```

该类型进入 feature `types.ts`，`AgentCollaborationDefinition.editorLayout?` 与输入 schema 同步扩展。校验有限数值、合理 zoom、键属于当前 delivery ID；未知/失效坐标忽略，缺失节点自动排布。布局不是授权或执行输入，编译执行计划只消费既有交付字段，不以布局或数组位置推导顺序。

`POST /api/agent-collaborations` 追加可选布局；GET 返回原样；旧客户端不带布局保存时保留已有兼容布局并清理已删节点，避免无关客户端清空位置。PATCH publish/revise 沿用既有动作。已发布布局随版本冻结，发布后浏览位置仅内存保存，修订时复制为新稿初始布局。

旧 JSON 无需迁移、无启动写回；打开后确定性布局，用户显式保存才添加新字段。旧草稿已有悬空依赖、环或失效 Agent 时可显示问题并保存修复，不静默改业务。通知配置、标准 ID、产物路径必须完整往返。自动排布考虑断开节点及异常图，不得卡死。

## 状态、并发与恢复

每个实例按 `{collaborationId, version}` 管理契约、选中项、布局、history、提交快照和 dirty；新稿在本地生成唯一 ID，保存沿用此 ID。拖动结束才写布局历史，viewport 变化可节流。

加载采用 AbortController/请求序号；异步回调须核对稿件 key，旧响应忽略。同稿保存/发布串行，发布先确保本次内容成功保存；保存期间冻结该稿的契约与布局编辑，保存快照成功后才清除对应 dirty；失败解锁并保留全部修改。

业务不完整不等于结构无效：现有 save 允许不完整草稿，发布严格校验。保存失败保持数据；离开保护先完成保存再导航。刷新只能保证已保存内容恢复，不新增本地业务影子存储。Undo/redo 是当前草稿会话历史；发布成功后清空编辑历史，禁止撤销跨越版本冻结。

本期不修改现有跨窗口写冲突策略，不承诺分布式锁或事务。列表错误、加载错误与验证问题分离，不把通知组件装进 disabled fieldset。

## 性能、安全与样式

只为选择节点渲染详情，节点组件 memo，布局仅首次/用户主动触发。50 节点100边基准和目标见 requirements。库内置定位可以使用其运行时样式机制；业务界面不新增手写内联样式、CSS Modules 或任意颜色，覆写用 Tailwind/现有全局入口，避免全局污染其他图。

不执行节点文本、脚本或 URL；自动产物路径继续权威安全校验。布局大小与数值边界在输入层检查，不把视口数据注入 CSS 字符串。错误日志不打印完整用户目标或产物正文。

## 替代方案、兼容与回滚

- 长表单加只读图：仍依赖表单构建，不符合用户需求。
- 单 Agent 单节点：无法表示同 Agent 多项交付，破坏现有 delivery 模型。
- 独立业务 graph JSON：与 `dependsOn` 形成双写事实源，因此不采用。
- 仅浏览器缓存布局：无法随本地协作文件恢复，故采用定义内可选展示元数据。

回滚只回退新构建器和可选字段消费，不删除数据。需验证旧读取方忽略额外字段；旧保存方可能丢布局但不得丢交付字段。发布快照、账本和运行绑定不迁移、不重写。审查时核对文件级差异、Core export、执行计划测试和实际桌面通道。

相关文档：[需求](requirements.md) · [实施](implementation.md) · [测试](testing.md) · [AGENTS.md](../../../../AGENTS.md)。
