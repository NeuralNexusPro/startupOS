# Story ACB.2：以 Flow 画布构建 Agent 协作

**Epic：** [ACB：构建 Agent 协作](../README.md)
**状态：** Review（Flow 构建已接入，待人工验收）
**优先级：** High
**Owner：** 待分配；产品验收由需求方确认
**最后更新：** 2026-12-14

## 用户故事

作为组织多个助手完成工作的用户，我希望直接在 Flow 画布上添加助手、安排任务和连接产物交接，并在选中节点时补充完成标准，以便看清谁负责什么、结果交给谁，以及什么时候可以开始运行。

## 重规划结论

构建过程以可编辑 Flow 为主界面。节点是“由一个 Agent 负责的一项交付任务”，有向连线是“上游产物交给下游任务”。任务名称和产物可就地编辑，验收要求按选中节点展开。协作名称、目标与最终交付物在画布上方简洁展示。

一次只编辑一个节点的详情，构建页不再纵向堆叠所有任务表单。发布后保留同一画布作为只读定义视图，启动和运行历史继续使用已有能力。

现有菜单、交付契约保存/发布、执行顺序、运行入口已经存在；本 Story 重做创作交互，不把这些既有能力重新标记为未实现。原表单实现不满足本次 Flow 验收。

## 简要验收标准

- [x] AC1：从画布添加助手任务，支持同一助手承担多项任务。
- [x] AC2：连线、断线直接编辑交付依赖，拒绝自连、重复边和环。
- [x] AC3：就地编辑任务与交付物，按选中节点配置输入、完成标准和人工确认。
- [x] AC4：删除、撤销、重做保持任务与依赖一致。
- [x] AC5：不完整草稿可保存；重新打开恢复契约和画布布局，离开前保护未保存修改。
- [x] AC6：发布检查定位到节点、边和字段，错误可修正，失败不丢编辑内容。
- [x] AC7：已发布版本只读；修订创建新版本，在途运行保持原版本。
- [ ] AC8：沿用品牌和主题规范，窄窗口及键盘操作均能完成核心流程。
- [x] AC9：加载、请求失败、重复点击和过期响应均有确定处理。

详细 Given/When/Then 见 [requirements.md](requirements.md)，逐项用例见 [testing.md](testing.md)。

## 实施单元与里程碑

| 单元 | 结果 | 状态 |
|---|---|---|
| 需求、交互、架构、测试规划 | 本目录六份文档与线框图 | 已纳入 ACB2-T1 |
| ACB2-T1：Flow 创作与契约闭环 | 可构建、保存、重开、校验、发布、修订并接入原运行入口 | 已集成 |
| 验收 | 自动化结果、桌面体验复核 | 见 [验证记录](testing.md) |

ACB2-T1 是一个可独立验收的 Story Task；其内部工作包详见 [implementation.md](implementation.md)。详见 [OpenSpec 变更](../../../../openspec/changes/refactor-agent-collaboration-flow-builder/proposal.md) 与 [实施进度](../../../../openspec/changes/refactor-agent-collaboration-flow-builder/tasks.md)。

## 范围与后续 Story

本期交付手动 Flow 构建、编辑保护与发布闭环。通知配置属于 ACB.4，任务验收与运行看板属于 ACB.3/ACB.5；已有通知字段原样保留。条件分支、循环、动态调度、自动生成协作、多人实时共编与本体事实类型端口均不在本 Story 范围。

## 实际界面

[桌面端交接图](assets/mockups/flow-electron.png) · [深色主题](assets/mockups/flow-dark.png) · [400px 画布](assets/mockups/flow-narrow.png)

## 文档导航

- [需求与验收](requirements.md)
- [交互与品牌规范](interaction.md)
- [架构与兼容](architecture.md)
- [实施拆分](implementation.md)
- [测试矩阵](testing.md)
- [构建页线框图](assets/wireframes/flow-builder.md)
- [流程图源文件](assets/diagrams/authoring-flow.mmd)
- [架构规约](../../../../AGENTS.md)

## 变更历史

| 日期 | 内容 |
|---|---|
| 2026-12-14 | ACB2-T1 已集成，交付任务直接映射为画布节点；保留发布快照、运行入口与历史数据。 |
| 2026-12-14 | 根据用户“以图谱 Flow 构建，而不是通过表单”的要求重规划 ACB.2，补齐六份规格与验收矩阵；保留既有运行边界。 |

### ACB2-T2：节点拖动稳定性

`stabilize-agent-node-drag`：拖动期间保持视口、旁侧节点和编辑状态稳定，松手后记录一次位置变化。
