import { currentToolCall, type ToolExecutionContext } from "./execution-scope";
export type { ToolExecutionContext } from "./execution-scope";

/**
 * 工具执行上下文管理器
 * 提供工具执行时需要的上下文信息
 *
 * 设计原则：工具层不关心平台概念（Agent/Skill/Project），
 * workingDirectory 由上游（agent-manager）统一解析后传入。
 */

interface ToolSession {
	readonly lifetime: AbortController;
	context?: Readonly<ToolExecutionContext>;
}

class ToolContextManager {
	private contexts = new Map<string, ToolSession>();
	private defaultContext: ToolExecutionContext = {};

	// PersistentAgent 先安装工具再注入上下文。绑定持有这一代会话的引用，
	// 同代刷新只影响下次调用，移除后复用 ID 也不能重新激活旧工具。
	private sessionFor(sessionId: string): ToolSession {
		if (!sessionId.trim()) throw new Error("TOOL_CONTEXT_MISSING");
		let session = this.contexts.get(sessionId);
		if (!session) {
			session = { lifetime: new AbortController() };
			this.contexts.set(sessionId, session);
		}
		return session;
	}

	bindSession(sessionId: string) {
		const parent = currentToolCall();
		if (parent && parent.context.sessionId !== sessionId) throw new Error("TOOL_CONTEXT_MISMATCH");
		const session = this.sessionFor(sessionId);
		return {
			lifetime: session.lifetime.signal,
			get context() { return session.context; },
		};
	}

	setContext(sessionId: string, context: ToolExecutionContext): void {
		if (context.sessionId !== undefined && context.sessionId !== sessionId) {
			throw new Error("TOOL_CONTEXT_MISMATCH");
		}
		const session = this.sessionFor(sessionId);
		if (session.context?.isolated) throw new Error("TOOL_CONTEXT_MISMATCH");
		session.context = Object.freeze({ ...context, sessionId });
	}

	getContext(sessionId?: string): ToolExecutionContext {
		const call = currentToolCall();
		if (call) {
			if (sessionId !== undefined && sessionId !== call.context.sessionId) {
				throw new Error("TOOL_CONTEXT_MISMATCH");
			}
			return call.context;
		}

		// 仅兼容未绑定的旧调用。显式查找缺失的会话时不能借用默认权限。
		if (sessionId === undefined) return this.defaultContext;
		return this.contexts.get(sessionId)?.context ?? {};
	}

	removeContext(sessionId: string): void {
		const session = this.contexts.get(sessionId);
		this.contexts.delete(sessionId);
		if (this.defaultContext.sessionId === sessionId) this.defaultContext = {};
		session?.lifetime.abort();
	}

	clear(): void {
		const sessions = [...this.contexts.values()];
		this.contexts.clear();
		this.defaultContext = {};
		for (const session of sessions) session.lifetime.abort();
	}

	setDefaultContext(context: ToolExecutionContext): void {
		this.defaultContext = Object.freeze({ ...context });
	}
}

const globalContextManager = new ToolContextManager();

export function getToolContextManager(): ToolContextManager {
	return globalContextManager;
}

export function setToolContext(sessionId: string, context: ToolExecutionContext): void {
	globalContextManager.setContext(sessionId, context);
}

export function getToolContext(sessionId?: string): ToolExecutionContext {
	return globalContextManager.getContext(sessionId);
}

export function removeToolContext(sessionId: string): void {
	globalContextManager.removeContext(sessionId);
}
