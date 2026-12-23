# 需求与验收

来源：本次用户对话；范围为公共 ChatInputBar 及所有现有调用方、顶部 LLM 设置、图片消息链路。

## ADDED Requirements

### Requirement: 多行编辑与发送
系统 SHALL 支持多行 Markdown 原文编辑并保持换行和缩进。

#### Scenario: 键盘与输入法
- **WHEN** 用户按 Shift+Enter 或正在中文输入法组合输入
- **THEN** 插入换行或确认候选，不发送消息；普通 Enter 在可发送状态提交一次

#### Scenario: 空内容
- **WHEN** 草稿只有空白且没有图片附件
- **THEN** 不提交；纯图片附件完成上传后允许提交

### Requirement: 安全预览
系统 SHALL 提供不丢失草稿的 Markdown 编辑/预览切换。

#### Scenario: 格式与安全
- **WHEN** 输入标题、列表、代码块、危险 HTML 和远程图片引用并切换预览
- **THEN** 正确展示支持的 Markdown，禁止执行 HTML 或危险链接，不自动请求远程图片，切回保持原文

### Requirement: 图片粘贴与恢复
系统 SHALL 统一处理粘贴和文件选择图片，并保留失败草稿。

#### Scenario: 图文粘贴
- **WHEN** 用户粘贴同时包含文字和图片的剪贴板
- **THEN** 保留文字，每张图片上传一次，展示可移除附件

#### Scenario: 失败和并发
- **WHEN** 上传失败、仍有上传进行中或切换了会话
- **THEN** 提示失败或等待上传，不发送不完整消息，不把迟到附件加入其他会话

#### Scenario: 不支持附件入口
- **WHEN** 用户在仅文字人工确认入口粘贴图片
- **THEN** 明确提示该入口不支持图片，不伪装上传成功

### Requirement: 毛玻璃布局
系统 SHALL 使用参考图的大圆角半透明毛玻璃卡片布局。

#### Scenario: 窗口适配
- **WHEN** 用户在浅色、深色或最小宽度窗口使用输入栏
- **THEN** 编辑区位于工具栏上方，按钮可访问且不溢出，无语音与模型切换按钮，保留适用的任务、附件、发送和停止入口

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
- **WHEN** 恢复含图片或文件的 Agent 会话
- **THEN** 按原顺序展示所属消息的图片、文件卡片和正文，可打开有效附件。兼容旧图片引用及旧版上传标记，失效附件局部提示，不混入其他会话，不在普通日志泄漏图片 base64。


非功能约束：严格 TypeScript、Tailwind、文件存储、现有公共 API 边界；视觉参考用户提供的毛玻璃输入卡片，不新增语音或模型切换。
