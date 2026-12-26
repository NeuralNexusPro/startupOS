/**
 * 工具执行上下文
 */
export interface ToolExecutionContext {
	/**
	 * 会话ID
	 */
	sessionId?: string;

	/** Trusted runtime ownership. Tool parameters must never override these values. */
	projectId?: string;
	entryId?: string;
	agentType?: string;

	/**
	 * 工具执行时的工作目录 — 唯一基准路径
	 * 由 agent-manager 在创建会话时根据 agentType/agentBaseDir 统一解析
	 */
	workingDirectory?: string;
	/** Restrict generic tools to the host-created item workspace. */
	isolated?: boolean;
}

export interface ToolCallScope {
	readonly context: Readonly<ToolExecutionContext>;
	readonly lifetime: AbortSignal;
	readonly signal: AbortSignal;
	readonly pending: Set<Promise<unknown>>;
	closed: boolean;
}

// context.ts 也被客户端引用。仅服务端 bind-session 提供异步上下文读取器。
let readScope: () => ToolCallScope | undefined = () => undefined;

export function installToolScopeReader(reader: typeof readScope): void {
	readScope = reader;
}

export function currentToolCall(): ToolCallScope | undefined {
	const scope = readScope();
	if (scope?.closed) throw new Error("TOOL_CONTEXT_EXPIRED");
	scope?.signal.throwIfAborted();
	return scope;
}

/** 取消可以结束工具等待，但必须等宿主管理的写入、进程和嵌套调用真正收尾。 */
export function runManagedOperation<T>(run: () => Promise<T>): Promise<T> {
	const scope = currentToolCall();
	const operation = run();
	if (scope) {
		scope.pending.add(operation);
		const release = () => scope.pending.delete(operation);
		void operation.then(release, release);
	}
	return operation;
}

/** 进程树停止未确认时，不能把普通 AbortError 当作清理成功。 */
export class ToolProcessStopError extends Error {
	constructor() {
		super("TOOL_PROCESS_STOP_FAILED");
	}
}

export async function drainManagedOperations(scope: ToolCallScope): Promise<void> {
	const settled = await Promise.allSettled(scope.pending);
	for (const result of settled) {
		if (result.status === "rejected" && result.reason instanceof ToolProcessStopError) throw result.reason;
	}
}
