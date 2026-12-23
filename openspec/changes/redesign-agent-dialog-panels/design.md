## 背景

标题栏存在第二行和下拉选择器。会话恢复和工作台已提供按会话隔离的接口，但没有通用 Agent 工作台能力标记。

## 目标与非目标

优先保障聊天宽度，允许常驻导航和按需展示。保留原有会话、工作区、导出和工具语义。无需新增平台能力或 Agent 配置。

## 决策

- 只在 Web 组件层组装，符合 AGENTS.md 依赖方向。沿用当前会话 ID、切换保护、展示校验、工作台 store 和历史服务。以有效视图和可回放结果判断入口，避免类型白名单误判以及无条件开放空工作台。只有用户主动点击才重放历史。
- 容器观察优于全屏断点，避免桌面多窗口误判。左侧 224 px，保证聊天和右栏空间。宽窗默认展开，偏好写入本地，临时抽屉与持久偏好独立。避免流式字符级刷新。
- A 负责宿主和布局逻辑，B 提供具名导出 AgentSessionSidebar，C 独立测试宿主。左栏属性见下，三方隔离。折叠按钮名称为展开会话列表或收起会话列表，右端为展开工作台或收起工作台。新建会话为常驻按钮。

```ts
interface AgentSessionSidebarProps {
  sessions: readonly SessionHistoryItem[]
  activeSessionId: string | null
  switchingSessionId: string | null
  loading: boolean
  disabled: boolean
  error?: string
  onRetry: () => void
  onSelect: (id: string) => void
  onDelete: (id: string) => void
  onOpenWorkspace: () => void
}
```

B 从 AgentSessionSidebar.tsx 一并导出原 SessionHistoryItem 类型和 getSessionTitle(session: SessionHistoryItem): string。B 渲染名为“会话列表”的导航，宽度充满 A 的宿主。A 负责遮罩、抽屉、展开与焦点。

## 风险与取舍

历史恢复不得串用上次的结果，禁止绕过校验直接打开地址。无视图时仍可从左栏打开工作区。偏好存储失败退化为内存状态。无业务数据迁移，回滚组件即可。
