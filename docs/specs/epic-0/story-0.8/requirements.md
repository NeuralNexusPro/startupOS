# 需求 - Story 0.8

**最后更新:** 2026-11-29

## FR1：升级前兼容性基线

- 记录当前 `0.80.10` 的所有 adapter 公共 export、OriginOS 使用的 Agent 事件、会话恢复、工具接口和包内 runtime 文件清单。
- 对比 Pi 1.x 的 `Agent`、`Models` / `streamFn`、`SessionStorage`、工具 context、compaction 及 package exports。
- 对每项标为兼容、需适配、阻断或不使用，并链接上游 release / changelog 依据。

## FR2：Goal 兼容决策门

- 必须验证 `pi-agent-goal` 是否有支持 Pi 1.x 的发布版本或可验证迁移路径。
- 若不存在，须在以下选项中明确选择并记录 ADR：升级 Goal、以 OriginOS task runtime 替代、或维护最小受控 fork。
- 禁止 `--force`、忽略 peer dependency、复制上游内部模块或让两个 Pi major 同时进入 Electron 运行时。

## FR3：隔离 Spike 与迁移

- 在独立分支 / worktree 创建升级 spike；未通过门禁前不得更新主线 lockfile。
- 统一升级 `pi-agent-core`、`pi-ai`、`pi-coding-agent`、`pi-tui`，重建适配包 CJS 运行时与受控 patch。
- 将所有上游差异封装在 `packages/agent`，并更新 adapter 契约测试。

## FR4：产品与跨平台回归

- 覆盖普通 Agent、Skill、RoleAgent、Project Agent、PersistentAgent、worker、多 Agent 和 Goal/task runtime。
- CI 验证 Windows/macOS/Linux 的 install、adapter build、桌面运行时布局、ASAR / unpacked 模块加载和启动烟雾。
- context compaction 的上游能力作为回归项，但不得替代 OS.23 的 OriginOS 预算保护。

## 验收标准

### AC1：决策材料完整

**Given** 已完成上游版本调研
**When** Runtime 评审升级方案
**Then** 可以从仓库中找到完整版本 / API / patch / Goal / 打包矩阵
**And** 决策明确为升级、延后或替换，没有“未知兼容”项进入实施。

### AC2：隔离 spike 不污染主线

**Given** 升级试验开始
**When** 查看主线运行时依赖和 lockfile
**Then** 仍解析到已发布的 0.80.10 基线
**And** spike 在独立 worktree 中可重复安装和构建。

### AC3：若批准升级则契约通过

**Given** 已获得 Goal 兼容方案并实施迁移
**When** 执行 adapter、core、desktop package 验证
**Then** 事件、工具、会话、Goal 和跨平台包均通过
**And** 所有包只包含一个受控的 Pi major 版本。

## 非目标

- 不把 Pi coding-agent UI 引入 OriginOS。
- 不把上游 compaction 设置直接暴露为终端命令或用户配置。
- 不在此 Story 修复 OriginOS 当前 token-budget 投影；该修复属于 OS.23。
