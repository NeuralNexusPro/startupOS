# OS.26-T1 工作包

以下编号均隶属 OS.26-T1。以[测试矩阵](../../../docs/specs/epic-OS/story-OS.26/testing.md)为验收依据。每个实施工作包由对应子代理在独立 `proposal-task/enable-concurrent-assistant-sessions-*` 分支和工作树执行，返回提交、文件清单、测试结果和遗留问题。主工作树仅做规格、编排、集成和验证，`openspec-apply-change` 只用于编排。互不依赖的工作包并行，每包在明确列出的依赖合入后即可启动。没有实际证据不得勾选。

## 1. 基线与协议

- [x] 1.1 准备（串行，集成负责人）。核对明确批准和严格校验，基于已包含 OS.25 的提案分支确认侧栏、工作台、欢迎语和 OS.20 切换规则的适用范围。仅更新规格和基线记录。运行现有会话与关窗用例，留存基线提交、失败清单和 A 切换中断的复现证据。
- [x] 1.2 协议（依赖 1.1，契约子代理）。仅写 Core 的窗口执行类型、公开门面、Electron 协议与客户端服务，Desktop 的 IPC 常量、preload 和契约测试。定义身份、受理、状态查询、按轮停止、关闭预检、确认及错误。运行 T05、T06 契约用例和导出白名单校验，提交双端一致性结果。

## 2. 会话执行基础

- [ ] 2.1 客户端（依赖 1.2，与 2.2、2.3 并行，客户端子代理）。限 Core 的 `pi-agent/client-hooks/`、`hooks.ts` 和专属测试。实现每窗控制器、会话独立订阅与迟到事件过滤，保留单会话模式。提交 T01 至 T05、T13 的事件顺序、请求计数和订阅释放断言。
- [ ] 2.2 工具（依赖 1.2，与 2.1、2.3 并行，工具子代理）。限 Core 的 `pi-agent/tools/` 及其测试。隔离异步上下文，校验失效绑定、取消和受管共享写入。提交 T07 和原工作目录测试结果。
- [ ] 2.3 存储（依赖 1.2，与 2.1、2.2 并行，存储子代理）。限 Core 的 `features/agent/session-service.ts`、`pi-agent/session-restore.ts` 及专属测试。实现会话和索引串行更新、停止标记投影与幂等写入。提交 T08、T10、T11、T13 的重读结果及故障注入记录。
- [ ] 2.4 执行控制（依赖 2.2、2.3，运行时子代理）。限 Core 的 `features/agent/server/`、`pi-agent/agent-manager.ts`、`pi-agent/task-runtime/` 及专属测试。实现授权登记、受理互斥、终态仲裁、任务暂停和结束清理，保留旧入口。提交 T01、T05、T06、T10、T11 的并发和停止证据。

## 3. 宿主与界面

- [ ] 3.1 桌面端（依赖 2.4，与 3.2、3.3 并行，桌面子代理）。限 Desktop 的 `main/services/` 相关会话服务、`window-manager.ts`、`main.ts` 和专属测试。按真实窗口绑定多会话，拦截原生关闭与应用退出。提交 T05、T06、T09 至 T12 的 IPC、关闭顺序及失败重试证据。
- [ ] 3.2 Web 服务（依赖 2.4，与 3.1、3.3 并行，Web 服务子代理）。限 Web 的 `app/api/agent/sessions/` 路由适配及其测试。接入窗口授权、SSE、按轮停止与确认，业务逻辑复用 Core。提交 T01、T02、T06、T10、T11 的 HTTP 与断连测试结果。
- [ ] 3.3 对话窗（依赖 2.1、1.2，可与 2.2、2.3、2.4、3.1、3.2 并行，界面子代理）。限 Web 的 `components/os/agent-dialog/`、`components/os/window/`、`services/AppWindowManager.ts`、相关窗口状态与专属测试。接入窗口级 Zustand、侧栏、工具与工作台、未读、关闭确认和 Dock 清理。提交 T01 至 T05、T09、T11、T13 的界面断言和键盘复验记录。
- [ ] 3.4 跨端验收（依赖 3.1 至 3.3，测试子代理）。仅新增 `packages/desktop/scripts/` 与 `packages/web/scripts/` 下的助手窗口验收脚本及隔离夹具。以受控提供方验证真实 IPC 和 SSE、窗口关闭及重开，提交 T01、T02、T06、T09 至 T12 的可复跑命令、平台信息和脱敏结果。

## 4. 集成与交付

- [ ] 4.1 集成（依赖各工作包，集成负责人）。每包通过审查后仅在提案分支逐个合入，逐次运行受影响测试。全部合入后执行测试矩阵、双端构建、`pnpm lint`、`pnpm lint:boundaries`、`node scripts/check-architecture-boundaries.cjs --self-test` 和 `node scripts/expand-core-exports.cjs --verify`。记录各提交、结果和差异，源码问题退回对应工作包。
- [ ] 4.2 验收（依赖 4.1，验证负责人）。创建验证目标“通过该 Story 中定义的测试 case”，实际执行 T01 至 T13。仅更新 Story、Epic、必要的架构规约、两份变更记录与本清单，记录失败或未自动化项及风险。执行 `openspec validate enable-concurrent-assistant-sessions --strict`，保存目标结果和校验输出。
- [ ] 4.3 交付（依赖 4.2，集成负责人）。复核测试和审查证据，确认目标分支已纳入 OS.25，避免将前置改动混入 OS.26 的交付差异。分别取得用户对提 PR 和合并的明确授权，按授权向 `dev` 交付。禁止直接合入或擅自自动合并。记录 PR 和合并提交，确认无未保存改动后清理本次工作树及分支，部署后按流程归档并复核主规范。

## 执行证据

- 1.1　2026-12-23 用户明确要求按当前提案实施。严格校验通过，基线为 `b7e35780`。复现及失败清单见 [Story 测试记录](../../../docs/specs/epic-OS/story-OS.26/testing.md#实施前基线)。
- 1.2　2026-12-24 审查并集成 `9d99544a`。T05、T06 新增 Core 20 项、Desktop 4 项契约测试。集成复跑 Core 94/94，Desktop 8/8，Desktop 构建、lint、架构扫描、自测和导出校验通过。Core 独立类型检查仍为基线的 9 条诊断。身份与关闭的真实跨端验证留在 3.4。
