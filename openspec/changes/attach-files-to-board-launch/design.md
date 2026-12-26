## 背景与目标

在独立协作发起时复用普通聊天输入框，并向真实执行者交付资料。普通项目会话、已发布定义、原目录与批次号继续工作。批量执行仍需有权宿主。

## 关键决策

1. ChatInputBar 保留共享选择、文件列表和键盘交互。为看板补齐受控草稿和无障碍名称，按协作及版本归属。上传中与错误时不可提交残缺请求。单独发送附件时给出可读的任务摘要。
2. 由 Web 服务逐份向本机同源 POST /api/agent-collaborations/attachments 提交 multipart 表单 definitionId、version、file，返回 {data: {id, name, size, sha256}}。打包桌面与 Next 共享数据根。只允许可信服务生成文件名和随机标识，按文件限制大小，不把整批转成 Base64。
3. BoardLaunchRequest 增加可选 attachments 数组，元素为上述回执。Web 与桌面看板专用命令显式透传，Core 验证目标、来源与内容，按有序引用计算摘要。旧请求仍按原规则处理。回执未知先查询，禁止自动重发。未发暂存可过期，已受理文件须能独立恢复。
4. Core 使用数据根内独立暂存与运行输入，拒绝路径穿越、软链接、文件替换和错误归属。普通首步获得受控输入，桌面清单按冻结引用校验和逐项供给。批量输入不混用目录与批次号。文件名只作数据处理。运行索引不含文件内容或路径。
5. Web UI → Web 服务 → HTTP 或桌面专用 IPC → Core 协作门面。Web 路由只做鉴权、解析与映射，执行逻辑留在运行时。Core、Web、Desktop 三个工作包按目录分工，公共协议先约定，集成时回归。

## 取舍与风险

直接拼接路径无法证明来源，复用普通会话工作目录会把附件交给错误的助手。逐份上传多一次往返，可控制大批图纸内存峰值并逐份报告错误。保持文件名与存储名分离，重启时不能扫描目录猜测授权。无历史迁移，回滚保留已受理资料并先排空新任务。

## 跨包约定

- Core 的 agent-collaboration 门面导出 BoardAttachment（id 为 UUID，name 为展示名，size 为正整数字节，sha256 为 64 位小写十六进制）、boardAttachmentsSchema、stageBoardAttachment({ definitionId, version, name, bytes }, root?) 与 boardRequestDigest。bytes 使用 Uint8Array，回执只包含上述四个字段。两端只在有附件时传 attachments，文件名和路径绝不参与目录选择。
- 附件为空时保留原文字规则。只有文件时，界面传入简短的附件数量说明。上传请求先校验本机主体、表单和单次请求体上限。附带文件的发起请求即使走普通 Web 路径也须通过本机同源校验。
- 运行输入位于对应运行的 inputs 目录。Core 导出 boardAttachmentFileName(receipt)，由服务生成的标识和受限扩展名确定物理文件名。Desktop 通过 getAgentCollaborationRunDirectory 在已验证的绑定中按序解析，复核长度、摘要和文件身份。同名文件不得覆盖。无清单或文件失效时不能回退到完整目录读取。
- 受理前拒绝非法引用，不得遗留令用户永久等待的请求预留。已受理重放只核对原请求和绑定，不要求暂存仍在。附件信息不得流入已发布定义或全局注册表。
