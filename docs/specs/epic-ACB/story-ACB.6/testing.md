# ACB.6 测试矩阵

## 2026-12-26 统一执行会话展示

- AC2 使用普通工具返回当前运行的页面，核对真实会话保存、历史查询和前端自动打开。另用图片工件验证构建授权、切换、刷新与撤权释放。
- AC5 覆盖错运行、错会话、错工具、错 Agent、附加参数、重复参数和跳转。无有效回执时保留记录，不推断页面。此前关于平台移除业务查询参数的记录仅描述当时版本。
- AC5 在结束事件的 `isError` 为假时，分别让工具返回 `isError: true`、`details.error`、`details.success: false` 或非零 `details.exitCode`。确认工具记录为失败，错误正文和随附的页面动作均不写入公开历史。
- 在 `packages/core` 执行 `pnpm exec vitest run session-presentation-worker-history standalone-worker-session`，在 `packages/web` 执行 `pnpm exec vitest run worker-session-view worker-session.test conversation-workbench.test`。

**状态** C1–C5 在本地联合验收中通过。见[验收标准](requirements.md)和本页末尾的测试环境与限制。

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

验证目标“通过 ACB.6 中定义的测试 case”已完成。下方按实施顺序记录各阶段结果。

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

### 2026-12-24 · ACB6-T2 工作包 1.2

`cc05cd97` 合入提案分支 `6a017dd6`，功能分支对应 `b487d6fb`。重跑 1.1 的 Web 命令，19 个文件、321 项通过。功能分支 Web 扩展回归 31 个文件、439 项通过。两个分支各保留原有两条类型诊断。新增 20 项组件测试覆盖独立订阅、只读展示、切换、断线、撤权、超时、失效地址及清理。

另用 Electron 42.7.0 的隔离测试窗口加载实际组件和本机查看器。临时目录保存两个同名交付的运行账本与会话，使用合成 GLB，无需读取用户图纸。通过内存路由提供查看器和模型。桌面端使用实际 preload 与专用 IPC，测试宿主只信任当前主框架。Web 路径使用同一 Chromium 渲染环境，禁用 preload，向 GET 处理函数传递同源请求。

- 连续重启两次，均读到当前会话和原构建的预览。切换同名任务、窄窗切换及返回后，账本和会话文件字节保持不变。
- 在 1024 × 720 和 400 × 300 窗口中拖动模型后，模型区域的像素发生变化。窄窗静止时连续两帧一致，页面没有横向溢出。移除模型文件后，查看器报告加载失败，文字和返回仍可用。
- 隐藏窗口缩放期间 Chromium 输出了图形缓冲区告警。重复检查窄窗静止画面和旋转均通过。尚未在完整桌面应用或独立浏览器中验收返回原卡的焦点。
- 本机工具同时交付 GLB 与 STEP 时，预览地址会附加 `step`。临时目录中复现了历史查询丢弃整个预览，修正和复测结果见下。

### 2026-12-24 · ACB6-T1 工作包 1.2 双文件回执联调

提案分支 `39bd0f73` 运行本页 Core 命令，11 个文件、98 项通过，含 33 项新增测试。捕获、重读和旧工具回执均保留正确的 GLB 预览，禁止附带引用、重复参数、错误会话和未授权导航。普通历史不改写。已经丢失且没有原始展示回执的记录无法由本次修正还原。

功能分支 `2c205924` 使用双文件地址再次执行同名运行 A → B → A 的只读查询，三次均得到原构建。隔离测试窗口使用本机查看器和合成模型，首次打开、两次重启及 Web GET 均保留 GLB 且不包含 STEP 地址或下载入口。两种窗口宽度均能旋转，模拟文件缺失时可保留文字和返回。预览显示后撤销测试宿主的窗口授权或令 Web 请求返回 403，下次读取时文字和模型均被清除，桌面未回退到 HTTP，文件字节保持不变。Web GET 使用 Electron 的 Chromium 环境，测试未启动完整桌面应用或独立浏览器。

扩展回归 Core 344 项、Web 439 项、桌面主进程 230 项通过。类型检查保留 Core 9 条与 Web 2 条原有诊断，桌面无诊断。

### 2026-12-24 · ACB6-T2 工作包 1.3 集成

`60f6c329` 合入 `d119e7b6` 后，重新执行本页 Core 命令和工作包 1.1 的 Web 命令。Core 11 个文件、75 项通过，Web 20 个文件、338 项通过。新增 17 项覆盖任务详情、历史尝试、刷新与授权变化、迟到响应、同名交付、键盘操作和跨列恢复焦点。合入时使用工作包 1.2 的真实组件。提案分支与功能分支的 Web 类型检查均只保留原有两条诊断。功能分支 `f631881f` 扩展 Web 回归 32 个文件、456 项通过。

### 2026-12-24 · 本地联合验收

在功能分支 `a26d5dce`，Node.js 24.22.2 和 pnpm 9.15.9 下重跑本页的两条自动化命令及 `pnpm --filter @originos/desktop test src/main`。Core 15 个文件 153 项、Web 19 个文件 296 项、桌面 40 个文件 230 项全部通过。

| 用例 | 观察结果 |
|---|---|
| C1 | 阻塞模拟模型回复时已能读取两条公开事件，启动和调用各一次。另在账本仍为执行中时从两个客户端打开，看板已能显示公开记录和本次预览。 |
| C2 | 同一尝试只建一次会话。交付后重新启动两次隔离的 Electron 进程，从原卡进入，核对会话号和 `build-2`。独立 Chrome 重新打开也匹配。两个客户端返回详情、再返回看板后，焦点回到同一张卡。 |
| C3 | 组件测试覆盖迟到响应和失败尝试。真实读取服务依次打开同名的 A、B、A，三次消息和预览来源均与选择一致。 |
| C4 | 旧回执只有在当前归属可验证且历史仍存在时才可读，缺失或清理后不会创建会话或回填记录。 |
| C5 | Web 和专用 IPC 均拒绝错配的执行定位，错误来源的工具回执无法替换可信模型。打开、查看和返回前后临时目录全部文件逐字节相同，包括账本、审批和会话。 |

临时测试程序在 macOS 的 Electron 42.7.0 隔离窗口与 Chrome 159.0.8154.113 无头实例中挂载真实看板。使用临时运行和会话文件、看板 GET 的响应快照、模拟工具回执、本机查看器与合成 GLB。Web 用内存路由连接执行会话 GET，桌面使用实际 preload 与专用 IPC，测试宿主仅授权测试窗口的主框架。1024 × 720 和 400 × 300 下，模型区域静止两帧一致，拖动后像素变化，页面无横向溢出。Chrome 使用两次 Enter 和两次 Escape，Electron 用控件点击和键盘事件。

测试未启动完整发行版，也未调用线上模型或处理用户图纸。Electron 隐藏窗口在卸载预览时偶有图形缓冲区告警，重测旋转、返回和文件一致性均通过。批量子项和历史尝试的全流程联调留给 ACB.11。
