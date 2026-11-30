# Changelog - v0.5.3

## 2026-11-30 — fix：稳定 macOS 双架构发布 Runner

**类型**：fix

**影响模块**：Desktop Release CI、macOS arm64 构建发布

**摘要**：GitHub-hosted Apple Silicon runner 因容量限制在尚未获得 runner 前被自动取消，导致完整发布无法完成。macOS arm64 包现在由稳定可用的 `macos-15-intel` 主机交叉构建、签名与校验；仍分别产出并发布 arm64 与 x64 安装包。
