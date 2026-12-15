## ADDED Requirements

### Requirement: 识图配置持久化
系统 SHALL 在各 provider 的当前模型配置提供 supportsVision 开关。

#### Scenario: 保存与恢复
- **WHEN** 用户启用识图并保存后重开设置或重启应用
- **THEN** Web 与 Electron 均读取相同布尔配置

#### Scenario: 旧配置与换模型
- **WHEN** 配置缺少 supportsVision 或用户修改模型名称
- **THEN** 识图默认关闭，用户显式开启后才允许图片输入

### Requirement: 实际模型能力门控
系统 MUST 在发送图片前依据实际会话模型能力进行前后端校验。

#### Scenario: 关闭识图
- **WHEN** 用户点击发送包含图片的草稿且实际模型识图关闭
- **THEN** 显示“当前模型不支持图片识别”，不调用 LLM，保留正文和附件

#### Scenario: 模型不一致
- **WHEN** 当前设置 tab 与会话实际 provider/model 不一致或能力在发送前改变
- **THEN** 以实际会话模型及最新对应能力为准，不绕过拦截；纯文本与普通文档不受影响

### Requirement: 真实图片传输
系统 SHALL 将受授权图片字节作为多模态消息传给 LLM。

#### Scenario: 支持图片
- **WHEN** 实际模型允许识图且图片有效
- **THEN** 通过 Web API 或 Desktop IPC 将图片传至 Pi Agent 图片输入，不能仅拼接文件路径；接纳成功后清空草稿

#### Scenario: 非法附件或发送失败
- **WHEN** 图片路径越权、类型无效、超限或消息提交被拒绝
- **THEN** 在调用 LLM 前拒绝无效附件；给出可读错误且保留草稿，可移除或重试

#### Scenario: 历史恢复
- **WHEN** 恢复含图片消息的会话
- **THEN** 恢复所属会话的可追溯附件引用，不混入其他会话，不在普通日志泄漏图片 base64
