# 测试 - Story OS.23

**最后更新:** 2026-12-22

## OS.23-T2 本地候选版

- 用真实 Pi 工具循环和模拟模型响应复现一次成功工具调用、空 length 和连续缺参。断言缺参工具未执行、提示无私有参数和看板误报、结束事件唯一，原会话下一轮正常。另覆盖提问、取消和连续空回复。
- 隔离工作树 19 个文件 212 项通过，集成工作区定向复验 14 个文件 168 项通过，两组有重合。Core 类型检查仍有 9 个与前版一致的历史错误。架构扫描 1081 个生产文件零诊断，检查器自测、导出白名单及严格提案校验通过。Web lint 零错误，3699 条警告。

### Windows x64 安装版验收（2026-12-22）

在隔离构建副本中指定 `0.6.3-rc.1`，仅对 Windows 构建跳过 Mac 公证。第一次资源校验缺少 Windows 企业微信 CLI，在副本中显式打入锁定版本的 `@wecom/cli-win32-x64`，复验通过。仓库打包配置及版本未变。该候选版未签名，未发布。

| 本地测试文件 | SHA-256 |
| --- | --- |
| OriginOS CE-0.6.3-rc.1-x64.exe | `4870b80f76d870f1bcc616f55a3aadc244d9a9eb0f1d2a771ab4423af84b078e` |
| engine-3d-20261221-r3-clean-full.zip | `e24e816de0e7f3d804f32c5b2382ce9c8e5365c6722802d3bb6d798c9dd60415` |

- 核对两端哈希。Windows 安装程序返回 0，桌面主窗口和 Dock 正常启动，重启后“我的助手（角色）”显示助手。打开后界面显示在线，日志确认会话初始化成功。安装版 ASAR 按默认 PATH 从已准备的用户缓存加载 28 个工具。首次准备用了独立的 Node 24、Python 3.12、固定版本 LibreDWG 和依赖缓存，未验证无依赖的全新客户机一键安装。
- 用安装版 Electron 加载 ASAR 中的 Pi，模拟模型流，验证工具成功后空 length、连续缺参、只产生一次结束事件和下一轮继续。校验缺参工具未执行，无看板误报。模拟提供商无凭据，结束判断走回退路径。
- 独立工具验收通过 4 项 Node 测试和 3 项 Python 几何测试。两份 DWG 分别完成三类分页、九区 PNG 和同一输入恢复。首次退出清理临时目录遇到 WinError 145，验收脚本增加长路径处理和有限重试，复跑退出码 0。STEP 和 GLB 仅用合成四部件回读。未验证真实模型长会话、客户整图交付及内置预览自动打开。原图和客户日志不进入仓库或交付包。

## OS.23-T1 验证目标

验证 75% 触发边界、智谱 GLM-5.3-Flash 的 1M 窗口与独立输出上限、空 length 的一次收紧恢复。使用实际长工具回执在本地回放，核对预算、成组协议和原文不变，再从已有建模任务恢复。跨平台和独立 worker 验收保留为整项 Story 的后续门槛。

### 2026-12-21 在 macOS 开发态的验收

验证目标为通过本 Story 中 OS.23-T1 定义的测试 case。使用 Node.js 24、pnpm 9 和仓库自带的 Pi 适配器。用例以模拟提供商驱动真实工具循环，另用桌面通道在原任务试跑。

- `pnpm --filter @originos/core exec vitest run --poolOptions.threads.maxThreads=4 --poolOptions.threads.minThreads=1 context-budget recent-trace-compression agent-token-estimate server-config token-usage cross-entry-loop-protection long-session-stability core/__tests__/agent.test.ts completion-guard session-restore persistent-agent runtime-history skill-empty-stop-recovery agent-manager-runtime-restore agent-session-restore` 通过 14 个文件的 181 项测试。覆盖切换模型、长会话、30 次连续请求、并行工具、恢复后避免重复执行成功操作、预算不足时本地阻断。
- `pnpm --filter @originos/desktop build` 及两个 core runtime 准备脚本通过。运行 `pnpm lint`、`pnpm lint:boundaries`、`node scripts/check-architecture-boundaries.cjs --self-test`、`node scripts/expand-core-exports.cjs --verify` 和 `openspec validate compact-pi-context-before-dispatch --strict` 均通过。
- 使用开发环境的 9 个工具回执、64 个工具定义和系统提示重建 17 条消息。1M 窗口下估算 130,738 token，正常请求保持原文。模拟空 length 后重试估算 78,293，原始输入及调用配对保持不变。重复放大同类工具结果构建 17 条消息的压力样本，估算从 833,184 降至 734,190，低于 750,000 触发线。回放数据留在本机，未提交会话、图纸、密钥或用户标识。
- 对照 `917f537c`，运行 `pnpm --filter @originos/core exec vitest run src/lib/integrations/pi-agent/` 的通过项由 790 增至 820。两次均有 106 项失败，另有一个 `@originos/pi-tasks` 导入失败的套件，按用例全名比对无新增失败。已有失败涉及旧 Hook、健康检查、记忆与提问结束等。Core 默认 `tsc --noEmit` 前后均为 `legacy-migration.ts` 的 9 项既有错误，错误位置和编号一致。桌面严格构建及变更的生产文件检查通过。
- 开发版桌面通道恢复原会话，使用 GLM-5.3-Flash，限制工具为本批需要的 5 项，注入已核对的本图证据索引，并在试跑脚本中校验本批参数。模型配置为 1,000,000，单次输出 16,384，压缩阈值 750,000。8 轮模型交互后通道正常结束，末轮估算 51,326，未触发压力压缩。取证分类和首批参数校验失败后修正，成功写入并回读 2 个零件，原 9 条会话消息逐条保持不变。结束判断两次各 15 秒超时，由既有回退接受正常 stop。未验证整机交付。隐私限制下不把原始图纸及受控索引加入测试仓库，可用定向样本在本机复核。
- 本次仅覆盖 macOS 进程内路径。独立 worker 和 Windows 需在相应宿主以同一图纸进行长会话与恢复测试，检查工具回执配对、历史完整及日志中预算诊断。服务商的实际分词及账户限制可能与本地估算不同。

## 自动化验收

| 用例 | 类型 | 断言 |
| --- | --- | --- |
| `context-budget.test.ts`：9 条、每条 80k 字符的工具结果 | 单元 | 即使消息数低于 20 也在 provider 调用前投影；总估算不超过预算 |
| `context-budget.test.ts`：并行 tool call/result | 单元 | 保留或移除完整组，不产生孤立协议消息 |
| `context-budget.test.ts`：失败、纠偏和当前任务 | 单元 | pinned 信息始终保留且顺序正确 |
| `context-budget.test.ts`：大文档/PDF 工具结果 | 单元 | 投影含受限摘要、工具 ID 和截断说明，原数组未变 |
| `agent.test.ts`：连续 30 prompt | 集成 | `[Working Summary]` 不进入持久 state，diagnostic 可读取 |
| `agent.test.ts`：模拟 context-length 错误 | 集成 | 只重试一次更紧投影；第二次失败产生结构化失败 |
| session restore / persistent agent 测试 | 集成 | 新旧会话均可恢复，未知 diagnostic 字段被安全忽略 |
| worker runtime 测试 | 集成 | worker 与 in-process Agent 使用同一预算策略 |

## 手工验证

1. 用 Skill 连续读取大文档、列目录、执行工具超过 30 轮，确认日志出现一次预算诊断而 UI 不显示内部 summary。
2. 在 Project Agent 与 RoleAgent 中重复该流程，切换会话后确认完整原始会话仍在历史中。
3. 触发 provider 的上下文超限（测试模型或 mock），确认用户只看到可恢复说明，重试不会重复历史消息。

## 命令

```bash
pnpm --filter @originos/core test -- context-budget recent-trace-compression agent-token-estimate
pnpm --filter @originos/core test -- agent persistent-agent session-restore
pnpm lint:boundaries
node scripts/expand-core-exports.cjs --verify
```

## 完成门槛

- 所有新增定向测试通过，且现有 long-session / cross-entry-loop-protection 测试不回归。
- 日志样本证明 projection 在 token 压力下触发，而不是仅在消息数大于 20 时触发。
- Windows 与 macOS 开发态会话 smoke test 无消息重复、无崩溃。
