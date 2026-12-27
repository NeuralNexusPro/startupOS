## 背景与目标

一个普通交付任务可以产出多个编号文件或目录，直接下游仍配置为按需并发。保留普通文件验收、旧批量协议与已发布快照。用户在上游填写一次路径，助手据此决定分组。宿主自动核验结果，不向助手要求专用清单、执行提示词或预先声明输入数量。

## 决策

### 路径语义

- 上游的 `artifactPath` 是本轮受控交付根下的相对路径。包含一个 `${index}` 或末尾斜线的路径在逐项来源启用新语义。按编号匹配或固定目录整体匹配，不解释其他表达式。保留未使用新语法的普通文件和旧清单语义。
- 单个编号是连续 ASCII 数字，允许前导零、跳号、自定义前后缀和嵌套父目录。数字排序避免浮点精度损失，同一数字的多种拼法拒绝。匹配的目录是一项，目录内多个文件随同交付，禁止串项、重名覆盖、从兄弟目录借用文件。
- 限制为本次尝试的独立交付位置。匹配时复核父目录、路径、链接、条目类型、数量、大小和版本。跳过无关产物，拒绝无有效项、空目录及不安全的匹配。无通配符、绝对路径、路径穿越或保留目录访问。普通文件校验函数保持严格。

### 职责与执行

1. 提示中给出完整路径模板和交付规则。普通上游继续使用原生工具，可按本次任务的受控附件读取权处理用户输入。模板模式不走旧分发工具链。每一次尝试独立写入，失败重试不能取用前一次的文件。
2. 受信宿主在普通会话完成后核验交付物，冻结按项分组的文件引用、摘要及版本，结果与本次会话、运行和认领精确绑定。使用已有内部批量回执和账本表示，分组成员由受控快照绑定。禁止把原件列表和实际交付结果逐项比对。继续校验原上传回执和旧协议清单。
3. 审批前不派发，重放验证原回执、当前版本和冻结计划。目录扫描与文件摘要在账本锁外，锁内复查身份及认领。原子登记子项，按已有容量与并发上限执行。下游通过受信宿主的逐项授权在隔离会话中获得本组文件。逐项产物仍按原有工具证据交付，汇总保持原语义。
4. 桌面按请求及发布计划重新核对来源。不从消息猜测本地目录，不要求图纸扩展名、专用模块或历史批次号。普通源附件限制与图纸旧协议分开。Web 和桌面通过 Core 公共 API 消费，Core 不依赖下游。私有文件仍留在本地，不扩充客户端权限或写入运行数据副本。

### 并行实现接口

- A 在 Core 的 agent-collaboration/editor 与该 feature 门面公开 `isPathCollection(value?: string): boolean`，对合法编号路径或固定目录为真。提供 `matchDeliveryPath(template: string, relative: string): string | undefined`，返回原数字串，固定目录返回字符串 0，目录相对名传入尾斜线。只匹配交付项本身，成员在其内。Web 消费编辑器门面。
- B 在运行门面负责普通会话、写入范围、回执采纳、验收和恢复。调用 C 的 `standalone-path-batch.ts`。仅已确认的模板上游可以触发。内部 scope 沿用宿主身份，工具调用标识使用 `paths-` 加本次 sessionId，标明宿主自动核验。
- C 提供异步 `openPathBatchDirectory(artifactRoot: string, sessionId: string): Promise<string>`、`capturePathBatch(artifactRoot: string, template: string, scope: StandaloneBatchScope, signal: AbortSignal): Promise<StandaloneBatchReceipt>`、`checkPathBatch(artifactRoot: string, template: string, receipt: StandaloneBatchReceipt): Promise<() => Promise<void>>`。artifactRoot 始终是原运行 artifacts 目录，返回的新目录为本次实际写入根。文件由本地宿主按冻结清单重新授权。输入引用使用 `kind: 'directory'` 及以 `paths-` 开头的受控 ref。
- D 扩展 `StandaloneItemGrant`，可选 `primaryName?: string` 与 `additionalFiles?: readonly { relativePath: string; displayName: string; bytes: number; digest: string }[]`，均相对同一 inputRoot。第一份文件沿用 relativePath、inputBytes 及来源 digest。C 将整组身份纳入引用，D 严格核验并隔离分发。

## 取舍、风险和回滚

放弃让用户写清单，避免业务助手与协作协议绑定。放弃每次启动下游都扫描目录，避免重启改变项数。按尝试隔离会占用少量额外目录空间，需限制文件数与大小，先验证未变更再使用。旧流程不迁移。回滚先停止新模板运行，保留可核对在途任务的版本，核对完毕再恢复旧代码。
