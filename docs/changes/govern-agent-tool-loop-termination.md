# 通用工具循环终止治理

日期：2026-12-15。用户已批准；源码已集成当前开发树，客户端重载验证待完成。

## 范围

所有 Agent 复用同一运行时规则，不加入任何领域名称、设备身份或制造步骤。私有业务继续由 Agent 资产维护。本变更修复显式 terminate 在混合工具批被吞掉、重复执行前参数错误无法结束、无进展工具循环，以及历史恢复丢停止标记。

实现通过 adapter 正常构建插件和公开 jiti transform 入口复用同一政策；SDK 源码补丁与政策一致性有测试。未手改 node_modules 或 dist，不重装现有依赖，不删除系统缓存。仅当前 loader 实例禁用旧转换文件缓存，保留模块缓存。

## 契约

任一明确终止停止当前模型循环，顺序批取消未执行调用并配对事件，并行已开始调用安全收束。新用户请求可以恢复；真实排队用户输入不会丢弃。持久工具结果绑定 toolCallId/toolName 的 originos-tool-termination-v1 标记可经 Core 历史投影保留，不把用户正文当控制命令，也不制造孤儿工具结果。

重复检测只在当前请求的有限观察窗口内，参数与结果一起判定，不设置总工具预算。不同有效页、实际结果变化不受累计次数限制；非普通对象不用于确定性无进展判断。不能把此实现宣传为能识别所有可能改变文本的推理循环。

## 指纹与兼容

SDK core patch SHA-256：ad2019aa8f756bb4cc2fe3a00b56d96fdd5271d3335d18b261017942bb02eabe。
两份 runtime patch 集合 SHA-256：a48a8c3b62832ffd75974333277efa22209e1e129785f0a80551026bcec5a615。
pnpm 正常离线计算 patch hash：bam6tech5jxkslc5d7x7zzkhli；主锁文件仅同步4处该hash，无版本变动。

审计、Session host 与 Desktop 打包校验保持强断言，只同步真实指纹。携带旧显式 runtimePatchHash 预期的任务仍 fail closed，不能静默篡改其 ledger/snapshot；无此旧预期的数据不因此一概宣布失效。事件、业务状态 schema 和受控 Task package 版本未变。

## 已执行验证

- 独立原生 Windows 新专项23/23，无跳过，包含真实 dynamic coding-agent。
- 当前开发树正常 build 后 adapter 全套57/57，无跳过；首轮发现旧审计指纹失败后已修正并完整重跑。
- 当前开发树 Core 恢复/终止/自动完成4文件33/33，无跳过。
- 真实开发依赖布局的 Desktop runtime package verification 通过；不等同于已发布 ASAR 验证。
- SDK 主补丁 SHA：dfd1b26be72231862f34376eee7c8cce0a297305b91edb30f7fce76ae8fd8090；这是实施增量补丁，不是 SDK 文件指纹。
- 配套审计常量增量 SHA：2d7cc0cf3694a962096e9c403cfa5e5cb174e49dd9226e211d36b0b5d9cf71a2。

## 部署与回滚

使用正常 desktop:dev 构建并安全重启，核验客户端当前请求和新请求恢复。回滚源码后重新构建；不删除上传、图纸、审图或模型数据，不自动迁移持久任务。未完成客户端验证前不得宣称当前设备已交付。
