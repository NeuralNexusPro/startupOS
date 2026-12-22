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

## OS.23-T3 语义压缩验收

| 用例 | 输入与动作 | 自动化预期 |
| --- | --- | --- |
| AC5 长历史继承 | 旧决策、最新问答、纠偏、工具与当前问题，多轮追加 | 旧决策进入有界无工具摘要请求，主请求在当前问题前收到低信任摘要，保护组完整，估算低于上限，原始消息与事件无摘要，匹配历史可复用 |
| AC6 失败与取消 | 摘要超时、异常、空、含工具、取消或空间不足 | 回到原规则或原超限结果，取消停止主调用，不执行额外工具，不泄漏正文或凭证 |
| AC7 成本和隔离 | 短对话、仅大回执、重试、模型切换、替换历史、还原会话 | 无需摘要时零额外请求，不重复总结旧摘要，不跨模型和历史误用 |

在 packages/core 运行 `pnpm exec vitest run semantic-compaction context-budget server-config`，用模拟模型替代外网。真实模型的摘要准确性另用含已知早期决策的长对话抽查，确认后续问答能复述决策且服从最新纠偏。模型可能遗漏或歪曲原文。

### 2026-12-22 自动化验证

验证目标为通过 Story OS.23-T3 定义的测试 case（AC5 至 AC7）。在 macOS 上使用 Node 24、pnpm 9、真实 Pi 循环和模拟网络响应。未调用付费模型。

- 在 packages/core 执行下列命令，16 个文件 218 项通过。新增 14 项语义压缩单测和 14 项真实 Pi 集成测试。新集成测试在纯规则基线上有 12 项预期失败，接入后全部通过。覆盖预算、保护组、历史隔离、模型重建与切换、缓存复用、失败冷却、超时、取消、无工具权限和重试上限。
- 独立回放使用 128,000 窗口、2,048 输出和约 104,673 token 的合成历史。拦截 HTTP 请求并模拟流式返回。OpenAI 兼容、有无工具、逐轮重建同配置、Anthropic API key 与 Bearer 路径各完成 5 次追问，每组仅发起一次摘要，所有主请求均携带摘要。带工具的末轮估算为 92,476，低于 96,000。模拟摘要 HTTP 400 时仅尝试一次，5 次主请求均按规则继续。
- 另用 600 组确定性生成的合成历史复算保留消息的 token，317 组生成摘要，264 组仅执行规则，19 组因必保留内容超限本地阻断。校验回退消息与原投影一致、用户指令和工具组完整、历史不变。
- 桌面严格编译及编译后请求回放、变更源码与测试的严格类型检查、架构扫描和自测、core 导出白名单及 OpenSpec 严格校验均通过。Web lint 零错误，3,699 条既有警告。
- Pi 集成目录全量测试与改动前对照，原有 104 项失败及一个无法解析 `@originos/pi-tasks` 的套件未变，通过项从 833 增至 861。Core 全量类型检查仍有本体迁移模块的 9 项既有错误。未进行真实模型质量、费用和延迟评估，也未执行 Windows 客户端或多进程端到端验收。

```bash
pnpm exec vitest run --poolOptions.threads.maxThreads=4 --poolOptions.threads.minThreads=1 semantic-compaction context-budget recent-trace-compression agent-token-estimate server-config token-usage cross-entry-loop-protection long-session-stability core/__tests__/agent.test.ts completion-guard session-restore persistent-agent runtime-history skill-empty-stop-recovery agent-manager-runtime-restore agent-session-restore empty-stop-recovery invalid-tool-retry
```

## OS.23-T4 模型窗口验证

| 验收 | 输入与操作 | 预期 |
| --- | --- | --- |
| AC8 | 同服务两个完整模型 ID 分别返回 1,000,000 和 272,000，总输出预留各 16,384 | 压缩阈值分别为 750,000 和 204,000，输出配置不变 |
| AC8 | 官方登记窗口和代理同名模型声明不同，另有未知部署和缺失窗口的模型 | 分别按可信来源取值，gpt-4.1 在有声明时使用服务值，缺失时使用内置 1,047,576，未知型号标识 512,000 估算。真实 128,000 的小窗口不放大。输出上限不充当窗口 |
| AC9 | 真实 Pi 循环下切换服务、模型、鉴权，模拟旧响应迟到、并发和工具续轮 | 不串用旧值，相同配置不逐轮查询，正常计算输出和安全预留 |
| AC10 | 模拟空列表、非法值、冲突字段、拒绝访问、超时、重定向和取消 | 可降级，冲突取较小有效值，取消后无推理，无跨服务查询或敏感诊断 |

在 `packages/core` 执行 `pnpm exec vitest run server-config model-window context-budget semantic-compaction`。另以本机网关列表逐个对照完整 ID、窗口与预算值，只记录汇总数字。验证不依赖在线推理或更改用户配置。

### 2026-12-22 验证结果

验证目标为通过 OS.23-T4 定义的测试 case（AC8 至 AC10）。使用 Node 24、pnpm 9 和真实 Pi 循环。模型列表来自本机已配置的兼容网关，推理使用本地模拟的流式响应。只读查询不含对话内容，未用付费推理压测供应商的极限窗口。

- **AC8** 对同一网关 41 个不同 ID 各运行两轮。改动前 82 次均按 128,000 计算，改动后 82 次全部匹配声明和预期阈值。共 6 种窗口，第二轮没有重复请求模型列表。当前 1,000,000 窗口在输出预留 16,384 时从 96,000 恢复到 750,000 的压缩阈值。核对 112 个不重复的内置完整 ID，10 个网关别名与当前列表逐一吻合。
- **AC9** 在约 105,000 token 的同一段历史上按 1,000,000 → 128,000 → 1,000,000 切换。仅中间一轮触发一次语义摘要，切回后模型重新收到早期原文，原始历史无摘要。另在 10 种窗口下验证两种输出预留和阈值前、中、后三个边界，60 组通过。
- **AC10** 14 组模型构建与 17 组请求回放通过，覆盖内置回退、512,000 估算、字段冲突、凭证隔离、无权限、列表错误和重定向。模拟超时、并发、取消及迟到响应由单测和 Pi 集成用例覆盖。
- 隔离工作树回归 17 个文件、282 项通过。与未提交的 L2 集成后，使用下列命令回归 19 个文件、310 项通过。两条旧压测显式提供 128,000 窗口，保留原有 96,000 阈值和摘要缓存断言。
- 全量 Pi 集成目录通过项由 861 增至 953。对照失败用例名称，原有 104 项失败未变，另有一个依赖 `@originos/pi-tasks` 的套件仍无法加载。桌面端严格编译通过。Core 全量类型检查保留本体迁移模块的 9 项既有错误。按仓库基础严格配置检查，生产改动和新增测试零诊断，两个存量测试文件的 27 项既有类型诊断未增加。
- 架构扫描 1,085 个生产文件零诊断，自测、导出白名单和 OpenSpec 严格校验通过。Web lint 零错误，3,699 条既有警告。尚未进行 Windows 实机验证。人工复核时可在桌面客户端切换大小窗口模型，核对日志中的 `windowSource`、`contextWindow`、`triggerTokens` 和原始会话。服务未声明窗口时，实际限制仍有可能低于估算值。

在 `packages/core` 运行

```bash
pnpm exec vitest run --poolOptions.threads.maxThreads=4 --poolOptions.threads.minThreads=1 model-window semantic-compaction context-budget recent-trace-compression agent-token-estimate server-config token-usage cross-entry-loop-protection long-session-stability core/__tests__/agent.test.ts completion-guard session-restore persistent-agent runtime-history skill-empty-stop-recovery agent-manager-runtime-restore agent-session-restore empty-stop-recovery invalid-tool-retry
```

## 2026-12-22 压缩逻辑复审

使用 Node 24.22.2 和上述命令复验进程内路径。原有 310 项通过。补充 17 项后，按普通断言运行得到 **322 项通过、5 项失败**。下表记录修复前的失败条件。当时常规回归显示的 327 项通过包含 5 项预期失败。

| 验收 | 复现条件和实际结果 | 回归文件 |
| --- | --- | --- |
| AC8 | 网关为 gpt-4o 声明 1,000,000，输入 520,000 个 ASCII 字符。预算允许输出 16,384，Pi 按内置 128,000 再限额，HTTP 请求的 `max_tokens` 为 1 | `agent-context-budget-request.test.ts` |
| AC9 | 128,000 窗口下已生成摘要，保留的上一轮助手消息带有旧前缀的 140,001 token 用量。Pi 按旧用量计算新请求，`max_tokens` 为 1 | `agent-context-budget-request.test.ts` |
| AC7 | 等待模型列表期间替换历史。旧轮次仍然发出摘要、主请求，且旧回复追加到新历史 | `agent-model-window.test.ts` |
| AC5 | 恢复会话丢失助手消息的 `metadata.hidden`，隐藏正文进入摘要请求 | `agent-semantic-compaction.test.ts` |
| AC2 | 工具仅在 `details` 返回 `success: false` 和非零退出码。后续调用成功后，投影裁掉最近一次失败及其调用 | `context-budget.test.ts` |

另在 AC2 中验证恢复历史。用 `isError`、`details.success`、`details.exitCode`、`details.error` 分别表示失败，追加成功回执再压缩。修复前四种失败回执均被丢弃。修复后保留最近的失败和成功回执，截断提示标明失败，历史工具详情不进入恢复消息。成功对照仍可裁剪。

通过的新增场景包括单条回执 40% 边界、并行回执仅保留标识、优先舍弃召回、摘要失败归还预留空间、循环警告和摘要共用预算、63/64 token 输出边界、重置时旧摘要迟到、任务合约与工具续轮、显式继续、无工具会话切换大小窗口。HTTP 用例运行真实 Pi 和 OpenAI 兼容适配器，仅模拟 `fetch`，检查序列化后的请求体。

在上方命令附加 `--coverage.enabled --coverage.provider=v8 --coverage.reporter=text --coverage.include='src/lib/integrations/pi-agent/{context-budget,semantic-compaction,model-window,model-window-probe,builtin-model-windows,core/agent,server-config}.ts'`，7 个文件的行覆盖率为 93.27%，分支覆盖率为 87.86%。覆盖率计入已执行的失败路径。未验证线上模型的摘要质量、独立 worker 或 Windows 客户端。

### 复审修复验证

2026-12-22 在 macOS、Node 24.22.2 上验证 OS.23 的 AC2、AC5、AC7、AC8、AC9。上表 5 项均已恢复为普通断言，另补 21 项用例。沿用上方 T4 的命令和覆盖率范围，20 个文件 **348 项全部通过**。7 个文件行覆盖率 93.45%，分支覆盖率 88.12%。其中预算和语义摘要模块的行覆盖率均为 100%，分支覆盖率分别为 97.74% 和 97.77%。

| 场景 | 操作与结果 |
| --- | --- |
| AC8、AC9 出站请求 | 用桌面编译产物和真实 Pi 适配器回放 560,000 个 ASCII 字符的长对话。只模拟 HTTP，按 1,000,000 → 128,000 → 1,000,000 切换。修复前 6 次主请求中 4 次只有 1 个输出 token，修复后 6 次均为 16,384。仅生成一次摘要，上限为 1,024。切回后原文仍在，原始用量 140,002 未变。小窗口且前缀完整时仍遵守 Pi 的安全余量。 |
| AC7 旧轮次隔离 | 分别在召回、窗口查询、摘要、主请求、工具执行时替换历史。前两个阶段未发推理请求，后三个阶段没有追加请求。新历史仅包含替换消息，再提问时正常回答。 |
| AC7 完成判定 | 延迟返回已完成、未完成或异常。修复前 3 项都复现旧事件或续发，修复后旧判定被取消，未重试、未产生新事件、未写回。 |
| AC5 摘要可见性 | 恢复 4 种有效隐藏标记和一条可见决定。摘要输入保留决定，排除隐藏正文和其他私有元数据。 |
| AC2 工具失败 | 以 4 种失败信号、实时与恢复历史、常规与两类重试、3 种正文长度和 1 至 5 个并行调用组合回放，360 组均通过。检查最近失败、调用配对、截断标识、预算上限和原文不变。历史文本不反序列化为工具调用。 |

- 在 `packages/core` 执行 `pnpm exec vitest run agent-images.test.ts openai-thinking-request.test.ts tool-event-status.test.ts stable-prompt-prefix.test.ts progressive-context-catalog.test.ts chat-images.test.ts agent-completion-question.test.ts`，44 项通过。另用 `pnpm exec vitest run --config src/lib/integrations/pi-agent/__tests__/pi-task-runtime-boundary/vitest.contract.config.ts`，13 项通过。
- 执行 `pnpm exec vitest run src/lib/integrations/pi-agent/`，对照修复前工作区，通过项从 970 增至 991，104 个失败用例的名称完全一致。默认配置下另有同一个契约套件不能解析 `@originos/pi-tasks`，专用配置结果见上。Core 全量类型检查仍有 `ontology/legacy-migration.ts` 的 9 项原有错误，诊断逐项一致。
- 桌面编译、改动文件严格类型检查、架构扫描 1,085 个生产文件、架构自测、导出白名单及两个提案的严格校验通过。Web lint 零错误，3,699 条既有警告。在 9 × 80,000、75 × 16,000、400 × 600 字符的纯文本及 JSON 工具回执上各测 60 次，规则投影耗时 P95 均低于 2 ms，不含召回和模型耗时。
- 未调用线上推理，未验证独立 worker 和 Windows 客户端。在这些环境复核时，用相同长历史切换大小窗口并追问两次，核对请求的输出上限、摘要复用和历史原文。在生成中切换会话，确认新会话没有旧回复或多余的完成事件。线上摘要质量和实际窗口仍由服务决定。
