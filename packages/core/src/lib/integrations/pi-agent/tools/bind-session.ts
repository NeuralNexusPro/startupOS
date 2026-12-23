import { AsyncLocalStorage } from "node:async_hooks";
import type { AgentToolUpdateCallback } from "@originos/pi-agent-adapter";
import { getToolContextManager } from "./context";
import {
	currentToolCall, drainManagedOperations, installToolScopeReader, runManagedOperation, type ToolCallScope,
} from "./execution-scope";

const calls = new AsyncLocalStorage<ToolCallScope>();
installToolScopeReader(() => calls.getStore());

type Executable = {
	execute: (
		toolCallId: string,
		params: never,
		signal?: AbortSignal,
		onUpdate?: AgentToolUpdateCallback<unknown>,
	) => Promise<unknown>;
};

/** AgentManager 与 PersistentAgent 共用。调用参数永远不参与会话身份和权限解析。 */
export function bindToolsToSession<T extends Executable>(tools: T[], sessionId: string): T[] {
	const session = getToolContextManager().bindSession(sessionId);
	const { lifetime } = session;
	return tools.map(tool => ({
		...tool,
		async execute(toolCallId: string, params: never, signal?: AbortSignal, onUpdate?: AgentToolUpdateCallback<unknown>) {
			const parent = currentToolCall();
			if (parent && parent.lifetime !== lifetime) throw new Error("TOOL_CONTEXT_MISMATCH");
			if (lifetime.aborted) throw new Error("TOOL_CONTEXT_EXPIRED");
			const context = parent?.context ?? session.context;
			if (!context) throw new Error("TOOL_CONTEXT_MISSING");

			const controller = new AbortController();
			const sources = new Set([lifetime, signal, parent?.signal]);
			for (const source of sources) source?.throwIfAborted();
			const scope: ToolCallScope = {
				context, lifetime, signal: controller.signal, closed: false, pending: new Set(),
			};
			return runManagedOperation(() => calls.run(scope, async () => {
				// 兼容没有监听 signal 的阻塞工具。失效后屏蔽迟到更新和嵌套调用。
				let cancel: () => void;
				const stopped = new Promise<never>((_, reject) => {
					cancel = () => {
						// AbortController 同步派发事件，触发者可能正在另一个会话里。
						calls.run(scope, () => controller.abort());
						reject(scope.signal.reason);
					};
					for (const source of sources) source?.addEventListener("abort", cancel, { once: true });
				});
				const update: typeof onUpdate = onUpdate && (result => {
					if (!scope.closed && !scope.signal.aborted) calls.run(scope, onUpdate, result);
				});
				try {
					const execute = async () => tool.execute(toolCallId, params, scope.signal, update);
					const result = await Promise.race([stopped, execute()]);
					scope.signal.throwIfAborted();
					return result;
				} finally {
					scope.closed = true;
					try {
						await drainManagedOperations(scope);
					} finally {
						for (const source of sources) source?.removeEventListener("abort", cancel!);
					}
				}
			}));
		},
	}));
}
