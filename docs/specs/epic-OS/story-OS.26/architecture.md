# OS.26 架构边界

[设计与接口](../../../../openspec/changes/enable-concurrent-assistant-sessions/design.md) 定义窗口绑定、事件、终态和关闭协议。

- **客户端** 每窗一个会话管理器。Web 的 Zustand 实例提供可见状态，Core 客户端按会话持有独立流句柄。选择序号控制前台提交，执行标识控制流更新。窗口只渲染选中会话，后台仅更新各自记录和摘要。
- **执行端** 复用按会话管理的 AgentManager。宿主核验窗口和入口归属后受理、查询、停止。会话内串行，会话间并行。任务控制器持有正式任务事实。工具通过服务端异步上下文读取可信目录。旧轮、旧窗口实例和缺失归属都不能控制新执行。
- **存储** 原 JSON 记录是恢复来源。按会话串行更新，按目录维护可重建索引。停止元数据可选，未读及窗口凭据不持久化。已结束的非当前会话按需回收。通过有界投影和选择性订阅满足 AC10。
- **依赖** 按 AGENTS.md，Desktop 和 Web 只消费 Core 公开入口，应用路由做参数与权限适配。Core 业务层调用集成层和存储，集成层不引用业务层、Web 或 Desktop。主进程管理原生关闭，Web 通过 AppWindowManager 管理窗口和 Dock，不把 Node.js 工具依赖引入浏览器。

## 已实现的宿主边界

- `@originos/core/lib/integrations/pi-agent/hooks` 导出 `SessionManager`，每窗注入独立的 Zustand store。每个会话持有自己的执行与任务订阅，空闲时不保留 Web 任务连接。对话视图通过选择序号提交前台，按窗口、会话、请求和流标识路由回执。
- `@originos/core/lib/integrations/electron` 导出 V1 请求、响应和事件。Desktop 只接受登记窗口的主框架。Web 向 `/api/agent/sessions/window` 发送 POST，控制请求返回 JSON，聊天和任务监听使用 SSE。签发的窗口令牌须配合同源请求和该窗口的签名 HttpOnly Cookie。
- Web 正常关窗经过预检和确认。文档离开时，只有非缓存的 pagehide 或实例实际销毁才尽力发送同源 DELETE。服务端校验入口、访问者、窗口和令牌后调用宿主清理。取消导航、最小化及切换都不触发该请求。
- `@originos/core/lib/features/agent/server` 的 `assistantWindowService` 管理窗口和会话归属，预约从第一次文件读取前持续至释放。旧启动和恢复路径不能重设受管 Agent 的模型、提示词或工具上下文。退出时先逐会话准备收尾，再复核全部窗口并统一解除绑定，失败则保留窗口以便重试。
- 同一宿主进程中，工具调用通过异步上下文绑定真实目录，受管写入校验目标版本。会话和目录索引分开排队，停止元数据写入原消息。窗口凭据、未读和界面欢迎语不进入历史。
