# Changelog - v0.5.2

## 2026-11-30 — fix：代码沙箱发现项目级前端产物

**类型**：fix

**影响模块**：代码沙箱、Skill/Agent 前端产物预览、桌面 IPC、Web API

**摘要**：统一代码沙箱的应用发现逻辑，覆盖用户级与项目级 Skill/Agent 生成的 `index.html` 和独立 HTML 文件；应用标识统一使用跨平台的 POSIX 相对路径，修复 Windows 下无法识别或打开沙箱产物的问题。

## 2026-11-30 — fix：桌面发布使用受支持的 Apple Silicon Runner

**类型**：fix

**影响模块**：Desktop Release CI

**摘要**：将已不可用的 macOS ARM Runner 切换为受支持的 `macos-15`，恢复 Windows、macOS x64 与 macOS arm64 的完整构建发布链路。
