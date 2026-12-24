# ACB.6 测试矩阵

**状态** 部分执行，以下仅记录已验证的范围。目标是覆盖[全部验收标准](requirements.md)并保留现有路径的回归证据。

## 测试数据

两个运行使用同名输入，同一项有两次尝试。准备一条可信模型回执、一条无效工具来源和三份不同历史记录。使用隔离的数据根。

## 用例与断言

| 用例 | 对应标准 | 层次 | 操作与可核对结果 |
|---|---|---|---|
| ACB.6-C1 | AC1 | 集成 | 阻塞模拟 Worker 的最后回复，推送两条公开事件，断言详情已可读、无重复启动，内部上下文不出现在响应。 |
| ACB.6-C2 | AC2 | 端到端 | 两次重建服务后打开同一条历史，核对模型 buildId、会话 ID 与选择位置，启动数仍为 1。 |
| ACB.6-C3 | AC3 | 组件 | 让旧请求最后返回，断言已选图的标题、消息、模型同源。失败尝试有日志也能打开。 |
| ACB.6-C4 | AC4 | 持久化 | 构造老账本含会话、无会话、会话已清理三例，检查没有使用 runId 启动空会话。 |
| ACB.6-C5 | AC5 | 接口与 IPC | 交换两次运行的会话和工具回执，Web 与桌面均拒绝访问。比较前后账本版本、消息数及审批记录不变。 |

## 自动化命令

在仓库根目录执行。实施时将本表用例补入对应测试目录，核对用例名和断言，目录内已有测试通过不能代替新增用例。

```bash
pnpm --filter @originos/core exec vitest run src/modules/collaboration-runtime/facade/__tests__/standalone src/modules/collaboration-runtime/facade/__tests__/task-board-projection src/lib/features/agent/__tests__/session-presentation
pnpm --filter @originos/web test src/components/os/task-board src/components/os/agent-dialog src/components/workbench src/app/api/collaboration/task-board
```

## 实机验证与剩余风险

在 Web 和 Electron 各跑一份可预览模型，生成中进入，完成后重启再进，旋转模型并返回。检查键盘焦点和 400 × 300 窗口。模拟回执无法覆盖显卡渲染、桌面权限与真实会话的持久化差异。

## 结果记录

实施完成后创建目标“通过 ACB.6 中定义的测试 case”，逐项记录提交、环境、命令、结果、未覆盖项和证据。

### 2026-12-24 · ACB6-T1 工作包 1.1

提案提交 `35622050` 在 Node.js 24.22.2、pnpm 9.15.9 下执行上方 Core 命令，9 个文件、60 项通过。新增 `standalone-worker-attempt.test.ts` 的 14 项测试验证 C1、C3–C5 的账本部分，包含提示发送前的确认时序、失败尝试保留、重复与迟到确认、旧回执及篡改检测。功能分支对应提交为 `5ec49a2b`。

本轮使用隔离目录和模拟启动器。用户可见消息、真实历史读取、Web 与桌面查询、模型预览和切换竞态留给后续工作包。
