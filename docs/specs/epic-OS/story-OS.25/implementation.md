# 实施

按 OS.25-T1 提案约定接口并行开发 AgentDialogContent 和窗口布局、AgentSessionSidebar 和分组测试、宿主集成测试。集成后复核窄窗的实际容器宽度、失败恢复、结果重开与文件入口。保留独立 SkillDialog 和旧会话格式。无迁移，回滚 Web 变更后旧版本忽略左栏偏好。
