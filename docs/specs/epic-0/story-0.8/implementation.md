# 实施 - Story 0.8

**最后更新:** 2026-11-29

## 阶段 0：准入研究（必须先完成）

1. 固化当前 0.80.10 adapter export、patch、runtime inventory 和跨平台 smoke 基线。
2. 读取 Pi 1.x release/changelog、package type declarations 与 Goal 包的最新 peer range。
3. 输出兼容矩阵和 ADR：是否存在可发布的 Goal 路径。
4. 没有准入结论时，停在研究状态；不得更新生产依赖。

## 阶段 1：隔离 Spike

1. 新建 `proposal/pi-runtime-1x-upgrade` worktree。
2. 在该 worktree 更新四个 Pi 包与 lockfile，保留所有 patch diff 供重新审计。
3. 只在 `packages/agent` 处理 compile/runtime 差异；更新 `build-runtime.js` 与 adapter contract tests。
4. 运行最小 Agent、tool、session、compaction 和 packaging tests，记录阻断项。

## 阶段 2：受控迁移（仅在批准后）

1. 实施被接受的 Goal 迁移/替代方案。
2. 刷新 patch、fingerprint、Windows runtime inventory 和 ASAR 验证器。
3. 按 Agent 类型跑回归；同时保留 OS.23 的 token-aware projection。
4. Linux、Windows、macOS CI 全绿后才允许合并和发布。

## 预期修改范围

- `packages/agent/package.json`、adapter public exports、build/runtime bundle tests。
- 根 `package.json`、`pnpm-lock.yaml`、`patches/`、Pi package verification scripts。
- 仅在必要时改动 `packages/core/src/lib/integrations/pi-agent/`；禁止让 Web/Desktop 直接依赖上游。

## 回滚

升级提交必须可整体回退到精确 0.80.10 lockfile、patch 和 adapter runtime bundle。任何 Windows/macOS package 验证失败都会阻止发布，而不是在安装包里降级处理。
