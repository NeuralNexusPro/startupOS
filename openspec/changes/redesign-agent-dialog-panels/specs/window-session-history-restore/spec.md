## MODIFIED Requirements

### Requirement: 历史条目触发真实 Session restore
系统 SHALL 在 Skill、Agent 和 RoleAgent 窗体点击非当前历史条目时恢复目标 Session，在成功后关闭临时历史选择器或保留常驻导航。

#### Scenario: 成功选择历史 Session
- **WHEN** 用户点击属于当前入口的非当前历史会话
- **THEN** 系统进入切换状态，恢复成功后才激活目标会话

#### Scenario: 点击当前 Session
- **WHEN** 用户点击已经激活的历史会话
- **THEN** 仅关闭临时选择器，常驻导航保持展开，不重复恢复或清空消息
