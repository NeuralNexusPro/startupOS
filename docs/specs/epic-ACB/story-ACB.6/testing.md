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

### 2026-12-24 · ACB6-T1 工作包 1.2

提案提交 `3ac9cf48` 合入 `c4b812b7`，跨包类型修复为 `8bc23f05`。两次执行本页 Core 命令均为 10 个文件、65 项通过。新增的五项测试位于 `standalone-worker-session.test.ts`。使用临时数据根、真实启动器和会话存储，替换模型实例。

- C1 在最后回复前读到两条事件，游标续读不重复，启动和提示各一次。读取前后隔离目录内的文件内容相同。
- C3、C4 复核角色助手失败后重试、旧回执和会话清理。旧尝试可以单独回看。缺少可核验的历史时不回填记录。
- C5 在 Core 拒绝错配的运行、尝试、子项和会话，剔除非法工具展示，保留合法消息。额外校验进度去重、200 条上限和裁剪后的游标。

功能分支提交 `931ca9a6` 首次联编时，Web 和桌面端报告两处 TS7030。补齐无公开事件时的返回值后，`1542eefe` 上合并回归 Core 173 项、Web 297 项通过。桌面类型检查通过，Core 9 条、Web 2 条原有诊断与基线逐条一致。以下扩展回归 10 个文件、120 项通过，部分用例与主回归重叠。

```bash
pnpm --filter @originos/core exec vitest run src/lib/features/agent/__tests__/session- src/lib/features/agent/__tests__/assistant-window-storage src/lib/features/agent/server/__tests__/assistant-window-runtime src/lib/features/services/launcher/__tests__/agent-launcher src/lib/integrations/pi-agent/__tests__/session-restore src/modules/collaboration-runtime/facade/__tests__/standalone-worker-session
```

Web 来源、桌面发送者和界面切换仍需后续工作包验证。尚未使用真实模型和显卡验证预览。

### 2026-12-24 · ACB6-T1 工作包 1.3、1.4

- Web 提交 `2a7a7dd2` 合入 `3ec0bc8b` 后运行本页 Web 命令，17 个文件、259 项通过。功能分支对应提交 `ee8944da`，Web 合并回归 304 项通过。新增 7 项覆盖来源、伪造参数、交换运行和会话、工具来源、游标、旧详情隐藏和读取前后文件不变。
- 桌面提交 `c8a56b0b` 合入 `721ad054`，功能分支对应提交 `28260487`。提案分支初次并行加载 Electron 时，一个凭据适配器套件因安装目录创建冲突未运行。确认依赖就绪后重跑，两个分支均为 40 个文件、230 项通过，桌面类型检查通过。新增 7 项覆盖主框架、导航切换、两次服务重建、尝试归属、普通助手历史和专用 IPC 隔离。

```bash
pnpm --filter '@originos/perception-plugin-*' run build
pnpm --filter @originos/desktop test src/main
pnpm exec tsc --project packages/desktop/tsconfig.json --noEmit
```

测试使用临时数据根与真实会话文件，替换 Electron 窗口和模型。尚待真实浏览器、原生窗口和模型预览验证。

### 2026-12-24 · ACB6-T1 工作包 1.5

提案提交 `545398e0`、`0a7c1f30` 对应功能分支 `19da11da`、`c2b8af5d`。下列命令在提案分支 12 个文件、87 项通过。功能分支扩展回归 28 个文件、352 项通过。两个分支 Web 类型检查各保留原有两条诊断，没有新增。

```bash
pnpm --filter @originos/web test src/app/api/agent-collaborations src/app/api/collaboration/task-board src/components/os/agent-collaboration src/components/os/task-board
```

新增 5 项覆盖旧入口、历史操作和运行中的恢复字段。联调时让 Worker 抛出包含确认操作号的异常，先复现执行响应和看板详情泄露，再验证两处均隐藏会话号。读取前后原始账本字节相同，保留内部记录。该检查未覆盖原生窗口操作。

### 2026-12-24 · ACB6-T2 工作包 1.1

提案提交 `04d81696` 对应功能分支 `0a0ee560`。在提案分支执行以下命令，18 个文件、301 项通过。功能分支 Web 扩展回归 29 个文件、394 项通过，类型检查保留原两条诊断。新增 42 项验证迟到响应、取消与重连、授权失效、受信预览、桌面拒绝后不回退及无写入。读取测试替换了 HTTP 和 IPC 传输，窗口交互与实际模型加载待联调。

```bash
pnpm --filter @originos/web test src/services/agent-collaboration/worker-session.test.ts src/components/os/task-board src/components/os/agent-dialog src/components/workbench src/app/api/collaboration/task-board
```

### 2026-12-24 · 看板与读取服务联调

在功能分支 `76a1a2de` 上，用临时目录、真实运行账本和会话文件将 `workerSessionSelection`、`createWorkerSessionReader` 直接接到看板与执行会话的 GET 处理函数。两个同名任务按 A → B → A 重开，三次均匹配各自的会话号、公开消息和模型构建引用。归属错误的展示回执没有替换当前预览。对比所有文件内容，读取前后字节一致。此项替换网络传输，未启动实际模型查看器。
