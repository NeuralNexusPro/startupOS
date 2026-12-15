## 1. 串行修复

- [x] 1.1 画布子代理，无前置，独立工作区修改画布和相关测试，D1、D2：`2e7284ed`，3 项拖动用例通过。
- [x] 1.2 集成负责人依赖 1.1，合并、执行 Story 回归和架构检查、OpenSpec 严格验证，证据见 ACB.2 测试记录和 v0.6.1 说明。
- [x] 1.3 发布负责人依赖 1.2，合入 dev 并清理任务工作区，验证发布后归档，以远端版本为证。

发布证据：[desktop-v0.6.1](https://github.com/NeuralNexusPro/startupOS/releases/tag/desktop-v0.6.1)（`aee38986`），[Desktop Release #116](https://github.com/NeuralNexusPro/startupOS/actions/runs/49514029855)。首次发布在 CDN 回读时失败，复用同批构建重试发布成功。稳定渠道与 GitHub 的六份更新清单内容一致，均为 0.6.1。
