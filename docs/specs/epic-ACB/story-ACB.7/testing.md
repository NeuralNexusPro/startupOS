# ACB.7 测试矩阵

**状态** 部分执行，以下仅记录已验证的范围。目标是覆盖[全部验收标准](requirements.md)并保留现有路径的回归证据。

## 测试数据

原版双节点 Flow、静态四路 Flow、三节点单清单 Flow 各一份。准备三个输入、两版发布快照和一份旧运行绑定。

## 用例与断言

| 用例 | 对应标准 | 层次 | 操作与可核对结果 |
|---|---|---|---|
| ACB.7-C1 | AC1 | 回归 | 加载两节点和四个静态并列节点的旧版本，比较计划、布局、执行次数与更新前一致。 |
| ACB.7-C2 | AC2 | 组件与持久化 | 依次执行选中、切换、保存、重载、发布，断言其他节点无并发字段，布局中无执行语义。 |
| ACB.7-C3 | AC3 | 单元与接口 | 表驱动覆盖空值、0、负数、小数、字符串型 API 值、非安全整数、零或多个直接上游。合法输入可纠正后重发。 |
| ACB.7-C4 | AC4 | 集成 | 比较两次绑定、执行计划和重启恢复结果。请求正文要求开 99 并发时不得覆盖设置。 |
| ACB.7-C5 | AC5 | 契约与联调 | 断言两种计划模式不同，切回后移除旧上限。与 ACB.9 联调记录调用次数 3 和 1。 |
| ACB.7-C6 | AC6 | 兼容 | 模拟旧运行端，断言不能发布不可执行版本，绕过 UI 发起也不调用 Worker，旧版本仍可用。 |

## 自动化命令

在仓库根目录执行。实施时将本表用例补入对应测试目录，核对用例名和断言，目录内已有测试通过不能代替新增用例。

```bash
pnpm --filter @originos/core exec vitest run src/lib/features/agent-collaboration src/modules/collaboration-runtime/facade/__tests__/standalone-work-item-plan src/modules/collaboration-runtime/facade/__tests__/standalone-board
pnpm --filter @originos/web test src/components/os/agent-collaboration src/app/api/agent-collaborations
```

## 实机验证与剩余风险

在两种窗口尺寸中用键盘配置并发布，切换节点后回到原设置。双窗口分别查看新旧版本，确认读屏反馈。混用旧执行端时需实测部署顺序和拒绝行为。

## 结果记录

实施完成后创建目标“通过 ACB.7 中定义的测试 case”，逐项记录提交、环境、命令、结果、未覆盖项和证据。

### 2026-12-24 · ACB7-T1 工作包 1.1

在 Node.js 24.22.2、pnpm 9.15.9 下，对提案提交 `cd82dc2f` 执行上方 Core 命令，5 个文件、73 项通过。新增 `delivery-execution.test.ts` 的 38 项测试覆盖 C1 的旧版本往返、C3 的字段和拓扑校验、C6 的发布拒绝。审查时复核旧版完成标准的 JSON 键顺序和无效快照隔离。功能分支对应提交为 `8575bcd8`。

生产宿主尚未启用批量。发布后的执行计划、直接发起、Web 错误定位及检查器仍需对应工作包验证。
