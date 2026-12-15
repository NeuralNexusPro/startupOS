## 动机

epic-id: ACB　story-id: ACB.2　task-id: ACB2-T2　owner: 协作画布维护者

来源：`docs/specs/epic-ACB/story-ACB.2/README.md`。用户反馈节点拖动引起画布反复刷新。原有流程图保留，收窄拖动时的渲染范围。

## 能力与影响

新增 `agent-node-drag` 拖动稳定性约束。只涉及 Web 画布及组件测试；复用 React Flow，非目标为变更样式、IPC、协作协议或持久化格式。随桌面补丁发布，异常可独立回退。
