## 1. 并行实施

- [x] 1.1 启动子代理，无前置依赖，独立工作区修改 `main.ts`、`mac-update-location.ts` 和对应测试；M1、M2：`30e8b367`，集成后 10 项通过。
- [x] 1.2 更新子代理，无前置依赖，独立工作区修改 `auto-updater.ts` 与更新测试；M3、M4：`62b86b44`，更新器 10 项通过。

## 2. 串行集成

- [x] 2.1 集成负责人依赖 1.1、1.2，合并并回归 M1–M4，完成架构检查、OpenSpec 严格校验，证据见 OS.15 测试记录及 v0.6.1 说明。
- [x] 2.2 发布负责人依赖 2.1，合并至 dev、清理任务工作区、核验稳定渠道后归档，以远端版本为证。

发布证据：[desktop-v0.6.1](https://github.com/NeuralNexusPro/startupOS/releases/tag/desktop-v0.6.1)（`aee38986`），[Desktop Release #116](https://github.com/NeuralNexusPro/startupOS/actions/runs/49514029855)。首次发布在 CDN 回读时失败，复用同批构建重试发布成功。稳定渠道与 GitHub 的六份更新清单内容一致，均为 0.6.1。
