import { CHAT_IMAGE_LIMITS, ChatImageError, assertChatVision, getChatModelCapability, prepareChatImages, readChatImages, type ChatImageReference, type ChatImageContent } from '../chat-images';
/**
 * OriginOSAgent 主类——状态字段、initialize、事件路由与执行编排，completion 逻辑薄委托至 agent-completion.ts。
 */

import { bindToolsToSession } from "../tools/bind-session";
import { isDeepStrictEqual } from "node:util";
import type {
	AgentEvent,
	AgentMessage,
	AgentTool,
} from "@originos/pi-agent-adapter";
import { Agent } from "@originos/pi-agent-adapter";
import type { Api, AssistantMessage, Context, Model, SimpleStreamOptions } from "@originos/pi-agent-adapter/ai";
import * as piAi from "@originos/pi-agent-adapter/ai";
import type {
	OriginOSAgentConfig,
	OriginOSAgentState,
} from "../types";
import { AgentStatus } from "../../../../types/agent";
import type {
	ProjectContext,
} from "../system/config";
import type { HealthMonitor, AgentHealthStatus } from "../health";
import { createHealthMonitor } from "../health";
import type { BudgetModel } from "../model-window";
import { resolveModelWindow } from "../model-window-probe";
import { sanitizeBaseUrlForLogging } from "../server-config";
import {
	CONTEXT_TOO_LARGE,
	ContextBudgetError,
	contextBudget,
	groupHistory,
	isHumanRequest,
	isProviderContextError,
	projectContext,
	type ContextBudgetDiagnostic,
	type ContextRetry,
} from "../context-budget";
import { SemanticCompaction } from "../semantic-compaction";
import { getLoopDetector, removeLoopDetector } from "../tools/loop-detector";
import { findSuitableShell } from "../tools/bash-tools";
import { getVisibleStreamDelta } from "../stream-dedupe";
import {
	appendRuntimeEnvironmentPrompt,
	getRuntimeEnvironment,
} from "../system/runtime-environment";
import { createAgentPromptBoundary } from "../prompt-boundary";
import type { ToolFailureSummary } from "./completion-guard";
import { getToolEventStatus, recordRecoveryTool, type ChatRecovery } from "./tool-event-status";
import {
	mapPersistedMessagesForRuntime,
	toRestorableRuntimeModel,
	type PersistedRuntimeMessage,
} from "./runtime-history";
import { estimateAgentContextTokens } from "../token-usage";
import type { AgentContextTokenEstimate } from "../../../../types/agent";
import {
	EventEmitter,
	getMessageText,
	getPromptText,
	hashText,
	logInfo,
	normalizeStreamProvider,
	previewToolResult,
	redactErrorForLogging,
} from "./agent-internals";
import {
	emitCompletionFailureReport as runEmitCompletionFailureReport,
	runJudgePendingCompletion,
	runWithCompletionGuard,
	runWithEmptyStopRecovery,
	type SyntheticUserMessage,
} from "./agent-completion";
import type { AgentCompletionContext } from "./agent-completion";
import {
	createOriginOSAgent as createOriginOSAgentBase,
	type CreateOriginOSAgentParams,
	type SessionData,
} from "./agent-factory";

type RuntimeModel = Model<Api> & {
	apiKey?: string | null;
	authToken?: string | null;
	credentialSource?: string;
	credentialAuthMode?: string;
};

export type AgentCompletionPolicy = "chat_guard" | "task_runtime";

export interface AgentExecutionOptions {
	completionPolicy?: AgentCompletionPolicy;
	internalMessage?: boolean;
	internalMessageIndexes?: readonly number[];
}

/** Pi reuses the last nonzero assistant usage as the cost of its entire prefix. */
function requestMessages(history: AgentMessage[], projection: ReturnType<typeof projectContext>): Context["messages"] {
	const { messages, diagnostic } = projection;
	if (history.length === diagnostic.retainedMessages && !diagnostic.oversizedToolResults) return messages;

	// The projection retains original objects except where it omits or shortens history.
	// Keep measurements before the first cut. Pi must estimate the changed prefix again.
	const changedPrefix = new Set<AgentMessage>(messages);
	for (const original of history) {
		if (!changedPrefix.delete(original)) break;
	}
	return messages.map(message => message.role === "assistant" && changedPrefix.has(message) ? {
		...message,
		usage: {
			input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
	} : message);
}

// ============================================================================
// OriginOS Agent
// ============================================================================

/**
 * OriginOS Agent 类
 * 包装 pi-agent-core 的 Agent，添加 OriginOS 特定功能
 */
export class OriginOSAgent {
	private agent: Agent | null = null;
	private sessionId: string;
	private chatImageRoot?: string;
	private projectContext: ProjectContext;
	private eventEmitter = new EventEmitter<AgentEvent>();
	private isDestroyed = false;
	private activeOperationCount = 0;
	private lastOperationFinishedAt = 0;
	private healthMonitor: HealthMonitor;
	private config?: OriginOSAgentConfig;
	private loggedStreamContent = "";
	private assistantStreamContent = "";
	private assistantLoopGuardTriggered = false;
	private turnSequence = 0;
	private activeTurnSequence = 0;
	private assistantMessageSequence = 0;
	private activeAssistantMessageSequence = 0;
	private toolCallDeltaCount = 0;
	private toolCallDeltaChars = 0;
	private previousAssistantTextHash = "";
	private previousAssistantTurnSequence = 0;
	private previousTaskAssistantTextHash = "";
	private runtimeEnvironment = getRuntimeEnvironment({
		defaultShell: findSuitableShell() ?? undefined,
	});
	private pendingPromiseStop = false;
	private chatRecovery: ChatRecovery | null = null;
	private lastToolFailure: ToolFailureSummary | null = null;
	private successfulToolAfterFailure = false;
	private lastModelError: Error | null = null;
	private activeUserRequest = "";
	private completionToolTrace: string[] = [];
	private pendingCompletionCandidate: {
		message: object;
		text: string;
		stopReason?: string;
		toolCallCount: number;
		repeatedResponse: boolean;
	} | null = null;
	private deferredAgentEndEvent: AgentEvent | null = null;
	private hiddenMessages = new WeakSet<object>();
	private activeCompletionPolicy: AgentCompletionPolicy = "chat_guard";
	private sessionContext = "";
	private rawSessionContext = "";
	private turnContextProvider?: (query: string) => Promise<string>;
	private turnContextCache?: {
		message: AgentMessage;
		index: number;
		timestamp?: number;
		value: Promise<string>;
	};
	private readonly compaction = new SemanticCompaction();
	private modelChanged = new AbortController();
	// Pi's run signal ends before the completion judge and its recovery prompts.
	private historyChanged = new AbortController();
	private contextBudgetDiagnostic?: ContextBudgetDiagnostic;
	private contextRetry?: ContextRetry;
	private turnHistoryStart = 0;
	private completedBeforeRetry: Array<{ name: string; arguments: unknown }> = [];
	private loopWarning?: string;
	private contextTokenEstimate: AgentContextTokenEstimate = estimateAgentContextTokens({});

	private isEmptyStopRecoveryEnabled(): boolean {
		return this.config?.emptyStopRecoveryEnabled === true;
	}

	private isCompletionGuardEnabled(): boolean {
		return this.config?.completionGuardEnabled !== false;
	}

	/**
	 * Agent 状态
	 */
	public readonly state: OriginOSAgentState = {
		isInitialized: false,
		sessionId: "",
		uiState: {
			isThinking: false,
			activeTools: [],
		},
	};

	constructor(config: OriginOSAgentConfig, healthMonitor?: HealthMonitor) {
		this.config = config;
		this.sessionId = config.sessionId ?? "";
		this.projectContext = config.projectContext ?? { projectId: "" };
		this.state.sessionId = config.sessionId ?? "";
		this.state.projectContext = config.projectContext;
		this.healthMonitor = healthMonitor ?? createHealthMonitor();
		this.turnContextProvider = config.turnContextProvider;

		// 设置 Agent 引用到健康监控器
		this.healthMonitor.setAgent(this);

		// 自动初始化（保持向后兼容性）
		this.initialize(config);
	}

	/**
	 * 初始化 Agent
	 */
	private initialize(config?: OriginOSAgentConfig): void {
		if (this.isDestroyed) {
			throw new Error("Agent 已销毁，无法初始化");
		}

		if (config) {
			this.config = config;
		}

		if (!this.config) {
			throw new Error("Agent 未配置，无法初始化");
		}

		// 设置初始化状态到健康监控器
		this.healthMonitor.setStatus(AgentStatus.INITIALIZING);
		this.setSessionContext(this.config.sessionContext ?? "");

		const initialModel: RuntimeModel = this.config.model;
		const modelApiKey = initialModel?.apiKey;
		const modelAuthToken = initialModel?.authToken;
		const modelCredentialSource = initialModel?.credentialSource;
		const modelCredentialAuthMode = initialModel?.credentialAuthMode;
		const modelId = initialModel?.id;
		const modelApi = initialModel?.api;
		const modelBaseUrl = initialModel?.baseUrl;

		logInfo('[OriginOSAgent] Initializing agent with:', {
			modelId,
			modelApi,
			modelBaseUrl: sanitizeBaseUrlForLogging(modelBaseUrl),
			hasApiKey: !!modelApiKey,
			hasAuthToken: !!modelAuthToken,
			credentialSource: modelCredentialSource || 'env/default',
			credentialAuthMode: modelCredentialAuthMode || (modelApiKey?.includes?.('sk-ant-oat') ? 'oauth' : 'api-key'),
		});

		this.agent = this.createPiAgent({
			systemPrompt: this.config.systemPrompt,
			model: initialModel,
			thinkingLevel: initialModel?.reasoning === false ? "off" : (this.config.thinkingLevel ?? "low"),
			tools: this.config.tools ?? [],
			messages: [],
		});
		this.state.isInitialized = true;
		this.logStablePromptDiagnostic("initial");
		this.healthMonitor.markAsRunning();
	}

	private createPiAgent(initialState: Pick<Agent["state"], "systemPrompt" | "model" | "thinkingLevel" | "tools" | "messages">, isolated = false): Agent {
		const compaction = isolated ? new SemanticCompaction() : this.compaction;
		// Pi snapshots the model at loop start. Each projection prepares exactly one dispatch,
		// including tool continuations, without writing the resolved window back to the model.
		let prepared: { model: RuntimeModel; changed: AbortSignal } | undefined;
		const streamWithCredentials = (
			currentModel: RuntimeModel, context: Context, opts: SimpleStreamOptions & { toolChoice?: "auto" },
		) => {
			opts.signal?.throwIfAborted();
			const currentModelApiKey = currentModel?.apiKey;
			const currentModelAuthToken = currentModel?.authToken;
			const currentModelCredentialAuthMode = currentModel?.credentialAuthMode;
			const currentModelUsesBearerAuth = currentModelCredentialAuthMode === "bearer" || currentModelCredentialAuthMode === "oauth";
			let streamModel: RuntimeModel = { ...currentModel };
			if (currentModelUsesBearerAuth && currentModelAuthToken) {
				opts['apiKey'] = currentModelAuthToken;
				// pi-ai 的 Anthropic provider 从 options.headers 读取自定义 header（不是 model.headers），
				// 所以 Bearer Authorization 必须放在 opts 中传递。
				opts['headers'] = {
					...streamModel.headers,
					authorization: `Bearer ${currentModelAuthToken}`,
				};
				streamModel = {
					...streamModel,
					// pi-ai's Anthropic provider falls back to configured api-key auth.
					// Its Copilot path is the available Bearer-auth transport. streamSimple
					// still resolves credentials from options.apiKey, so keep the token there.
					provider: 'github-copilot',
					apiKey: null,
					authToken: null,
				};
			} else if (currentModelApiKey && !opts['apiKey']) {
				opts['apiKey'] = currentModelApiKey;
			}
			if (opts.toolChoice) {
				const finalCredential = opts.apiKey || streamModel.apiKey || streamModel.authToken;
				logInfo(`[streamFn] credential check: hasOptsApiKey=${!!opts.apiKey}, modelApiKey=${currentModelApiKey ? 'set' : 'null'}, model.authToken=${streamModel.authToken ? 'set' : 'null'}, bearer=${currentModelUsesBearerAuth}, hasFinalCredential=${!!finalCredential}`);
				logInfo("[streamFn] Calling pi-ai streamSimple with model:", {
					id: streamModel.id,
					api: streamModel.api,
					provider: streamModel.provider,
					baseUrl: sanitizeBaseUrlForLogging(streamModel.baseUrl),
					thinking: {
						level: opts.reasoning ?? 'off',
						requestFormat: streamModel.compat && 'thinkingFormat' in streamModel.compat
							? streamModel.compat.thinkingFormat : 'none',
						explicitControl: Boolean(streamModel.reasoning),
					},
				});
				logInfo("[streamFn] Context messages count:", context.messages?.length);
			}

			const stream = piAi.streamSimple(streamModel, context, opts);

			return currentModelUsesBearerAuth ? normalizeStreamProvider(stream, currentModel.provider) : stream;
		};

		const agent: Agent = new Agent({
			sessionId: this.sessionId,
			initialState,
			// Pi calls transformContext before every request, including tool continuations.
			// Its default convertToLlm only filters non-provider roles. Never trim the projected tail.
			beforeToolCall: async ({ toolCall }) => {
				if (this.completedBeforeRetry.some(done => done.name === toolCall.name
					&& isDeepStrictEqual(done.arguments, toolCall.arguments))) {
					return { block: true, reason: "本轮已成功执行相同操作。请使用已有回执继续，勿重复调用。" };
				}
				return undefined;
			},
			transformContext: async (history, signal) => {
				signal?.throwIfAborted();
				// Recovery instructions from prior turns must not influence the next user request.
				const messages = history.filter((message, index) =>
					index >= this.turnHistoryStart || message.role !== "user" || !this.hiddenMessages.has(message)
					|| getMessageText(message).startsWith("[Internal Task Runtime]"));
				const turnRecall = isolated ? "" : await this.prefetchTurnContext(messages, signal);
				signal?.throwIfAborted();
				const { state } = agent;
				// A switch interrupts only this waiter. Resolve again before projecting onto the new service.
				let changed: AbortSignal;
				let model: BudgetModel;
				do {
					changed = this.modelChanged.signal;
					model = await resolveModelWindow(state.model, signal ? AbortSignal.any([signal, changed]) : changed);
					signal?.throwIfAborted();
				} while (changed.aborted);
				const requestModel = { ...state.model, ...model, contextWindow: contextBudget(model).contextWindow };
				try {
					const input = {
						messages, model, stableSystem: state.systemPrompt,
						sessionContext: isolated ? "" : this.sessionContext, tools: state.tools, turnRecall,
						loopWarning: this.loopWarning, retry: this.contextRetry,
					};
					// An explicit continue() replays existing input without appending a prompt.
					const projection = history.length <= this.turnHistoryStart || this.chatRecovery
						? projectContext(input)
						: await compaction.project(
							input, (context, options) => streamWithCredentials(requestModel, context, options).result(),
							signal, this.hiddenMessages,
						);
					signal?.throwIfAborted();
					changed.throwIfAborted();
					prepared = { model: requestModel, changed };
					this.recordBudget(projection.diagnostic);
					this.contextTokenEstimate = estimateAgentContextTokens({
						stableSystem: state.systemPrompt, sessionContext: this.sessionContext,
						turnRecall, history: messages,
					});
					return requestMessages(history, projection);
				} catch (error) {
					if (error instanceof ContextBudgetError) this.recordBudget(error.diagnostic);
					throw error;
				}
			},
			// Bind the credential and window to the same projection even on a model switch.
			getApiKey: () => prepared?.model.apiKey ?? undefined,
			// 使用包装的 streamFn 注入 toolChoice
			streamFn: (model, context, options) => {
				const request = prepared;
				prepared = undefined;
				request?.changed.throwIfAborted();
				return streamWithCredentials(request?.model ?? model, context, { ...options, toolChoice: "auto" });
			},
		});

		// 订阅 Agent 事件并转发到我们的事件发射器
		agent.subscribe((event) => {
			if (agent !== this.agent) return;
			this.handleAgentEvent(event);
			this.routeAgentEvent(event);
		});
		return agent;
	}

	private async prefetchTurnContext(messages: AgentMessage[], signal?: AbortSignal): Promise<string> {
		if (!this.turnContextProvider) return "";
		const index = messages.map(isHumanRequest).lastIndexOf(true);
		const message = messages[index];
		const query = getMessageText(message);
		if (!query || !message) return "";
		try {
			const { timestamp } = message;
			const cached = this.turnContextCache;
			if (!cached || (cached.message !== message &&
				(timestamp === undefined || cached.index !== index || cached.timestamp !== timestamp))) {
				this.turnContextCache = { message, index, timestamp, value: this.turnContextProvider(query) };
			}
			const { value } = this.turnContextCache!;
			if (!signal) return await value;
			// Providers have no cancellation parameter. Stop waiting even if one never settles.
			let stop: (() => void) | undefined;
			const interrupted = new Promise<string>((resolve) => {
				stop = () => resolve("");
				if (signal.aborted) stop();
				else signal.addEventListener("abort", stop, { once: true });
			});
			try {
				return await Promise.race([value, interrupted]);
			} finally {
				if (stop) signal.removeEventListener("abort", stop);
			}
		} catch (error) {
			console.warn("[OriginOSAgent] Turn context prefetch failed", {
				sessionId: this.sessionId,
				errorCategory: error instanceof Error ? error.name : "UnknownError",
			});
			return "";
		}
	}

	private recordBudget(diagnostic: ContextBudgetDiagnostic): void {
		this.contextBudgetDiagnostic = diagnostic;
		logInfo("[LLM ContextBudget]", diagnostic);
	}

	getContextBudgetDiagnostic(): ContextBudgetDiagnostic | undefined {
		const diagnostic = this.contextBudgetDiagnostic;
		return diagnostic && { ...diagnostic, partitions: { ...diagnostic.partitions }, budget: { ...diagnostic.budget } };
	}

	private prepareContextRetry(reason: ContextRetry["reason"], message: AssistantMessage): void {
		if (this.contextRetry) return;
		const usage = message.usage;
		const measured = (usage?.input ?? 0) + (usage?.cacheRead ?? 0) + (usage?.cacheWrite ?? 0);
		const estimated = this.contextBudgetDiagnostic?.retainedTokens ?? 0;
		const previousTokens = measured > 0 && estimated > 0 ? Math.min(measured, estimated) : estimated || measured;
		this.contextRetry = { reason, previousTokens };
		// A retry must not repeat already completed actions, even if the model allocates a new call ID.
		const history = this.agent?.state.messages ?? [];
		const lastRequest = history.map(isHumanRequest).lastIndexOf(true);
		for (const [assistant, ...results] of groupHistory(history.slice(Math.max(0, lastRequest)))) {
			if (assistant?.role !== "assistant" || !results.length) continue;
			for (const block of assistant.content) {
				if (block.type !== "toolCall") continue;
				const result = results.find(item => item.role === "toolResult" && item.toolCallId === block.id);
				if (result?.role === "toolResult" && !getToolEventStatus({ isError: result.isError, result }).failed) {
					this.completedBeforeRetry.push(block);
				}
			}
		}
	}

	/** A failed Pi run already owns the user input and every completed tool. Only prompt for continuation. */
	private async runWithContextRetry(start: () => Promise<void>): Promise<void> {
		const { signal } = this.historyChanged;
		await start();
		if (signal.aborted) return;
		if (this.lastModelError && this.contextRetry?.reason === "provider_context_error") {
			this.lastModelError = null;
			const resume: AgentMessage = {
				role: "user", timestamp: Date.now(),
				content: "[Internal Context Recovery] Continue the current request using the preserved results. Do not repeat successful operations.",
			};
			this.hiddenMessages.add(resume);
			await this.agent!.prompt(resume);
			if (signal.aborted) return;
			if (this.pendingCompletionCandidate?.text.trim() === "") {
				this.pendingCompletionCandidate = null;
				this.lastModelError = new Error(CONTEXT_TOO_LARGE);
			}
		}
	}

	private routeAgentEvent(event: AgentEvent): void {
		const eventType = event.type;
		if ((eventType === "message_start" || eventType === "message_end") && event.message.role === "assistant"
			&& event.message.stopReason === "error" && isProviderContextError(event.message.errorMessage)) {
			if (eventType === "message_start") return;
			this.hiddenMessages.add(event.message);
			this.prepareContextRetry("provider_context_error", event.message);
			this.lastModelError = new Error(CONTEXT_TOO_LARGE);
			return;
		}
		if (eventType === "agent_end" && this.lastModelError?.message === CONTEXT_TOO_LARGE
			&& this.contextRetry?.reason === "provider_context_error" && !this.contextBudgetDiagnostic?.retryCount) return;

		if (this.isCompletionGuardEnabled() && eventType === "tool_execution_end") {
			const status = getToolEventStatus(event);
			if (this.chatRecovery) recordRecoveryTool(this.chatRecovery, event, status);
			// Never copy the validator's appended arguments into a judge or follow-up prompt.
			const failure = this.chatRecovery && status.failed ? this.chatRecovery.failure : undefined;
			const reason = this.chatRecovery ? failure?.reason : status.reason;
			const toolName = failure?.toolName ?? event.toolName;
			this.completionToolTrace.push(
				`${toolName}: ${status.failed ? "failed" : "succeeded"}${reason ? ` (${reason.slice(0, 500)})` : ""}`,
			);
			if (this.completionToolTrace.length > 20) {
				this.completionToolTrace.shift();
			}
			if (status.failed) {
				this.lastToolFailure = {
					toolName,
					toolCallId: event.toolCallId,
					exitCode: status.exitCode,
					reason: reason || "工具返回失败，但未提供具体原因。",
				};
				this.successfulToolAfterFailure = false;
			} else if (this.lastToolFailure) {
				this.successfulToolAfterFailure = true;
			}
		}

		if (
			this.activeCompletionPolicy === "chat_guard" && eventType === "agent_end" &&
			(this.isEmptyStopRecoveryEnabled()
				? this.pendingCompletionCandidate?.text.trim() === ""
				: this.isCompletionGuardEnabled() && (this.chatRecovery || this.pendingPromiseStop || this.pendingCompletionCandidate))
		) {
			this.deferredAgentEndEvent = event;
			return;
		}

		this.emitUiEvent(event);

		if (
			eventType !== "message_end" ||
			event.message.role !== "assistant"
		) {
			return;
		}

		if ((event.message as AssistantMessage).stopReason === "error") {
			const errorMessage =
				(event.message as AssistantMessage).errorMessage?.trim() ||
				"Model stream ended with stopReason=error without an errorMessage";
			this.lastModelError = new Error(errorMessage);
			return;
		}
		const text = Array.isArray(event.message.content)
			? event.message.content
					.filter((block: any) => block.type === "text" && block.text != null)
					.map((block: any) => block.text)
					.join("")
			: "";
		const toolCallCount = Array.isArray(event.message.content)
			? event.message.content.filter((block: any) => block.type === "toolCall").length
			: 0;

		const stopReason = (event.message as AssistantMessage).stopReason;
		if (this.chatRecovery && stopReason === "aborted") this.chatRecovery.stopped = true;
		const isGuardedTerminalResponse =
			stopReason === "stop" ||
			stopReason === "length";
		if (
			this.activeCompletionPolicy === "chat_guard" &&
			isGuardedTerminalResponse &&
			toolCallCount === 0
		) {
			if (stopReason === "length" && !text.trim()) this.prepareContextRetry("empty_length", event.message);
			this.pendingCompletionCandidate = {
				message: event.message,
				text,
				stopReason,
				toolCallCount,
				repeatedResponse: this.assistantLoopGuardTriggered,
			};
		}
	}

	private emitUiEvent(event: AgentEvent): void {
		if (
			(event.type === "message_start" ||
				event.type === "message_end" ||
				event.type === "turn_end") &&
			typeof event.message === "object" &&
			event.message !== null &&
			this.hiddenMessages.has(event.message)
		) {
			return;
		}

		if (event.type === "agent_end") {
			const stateMessages = this.agent?.state.messages ?? [];
			const sourceMessages = stateMessages.length > 0
				? stateMessages
				: event.messages;
			const visibleMessages = sourceMessages.filter(
				(message) =>
					typeof message !== "object" ||
					message === null ||
					!this.hiddenMessages.has(message),
			);
			this.eventEmitter.emit({
				...event,
				messages: visibleMessages.map(stripChatImageBytes),
			});
			return;
		}

		if ((event.type === 'message_start' || event.type === 'message_end' || event.type === 'turn_end') && event.message?.role === 'user') {
			this.eventEmitter.emit({ ...event, message: stripChatImageBytes(event.message) });
			return;
		}
		this.eventEmitter.emit(event);
	}

	private resetCompletionGuard(userRequest = ""): void {
		this.pendingPromiseStop = false;
		this.chatRecovery = null;
		this.lastToolFailure = null;
		this.successfulToolAfterFailure = false;
		this.lastModelError = null;
		this.contextRetry = undefined;
		this.completedBeforeRetry = [];
		this.turnHistoryStart = this.agent?.state.messages.length ?? 0;
		this.loopWarning = undefined;
		this.activeUserRequest = userRequest;
		this.completionToolTrace = [];
		this.pendingCompletionCandidate = null;
		this.deferredAgentEndEvent = null;
		this.previousTaskAssistantTextHash = "";
	}

	private throwIfModelStreamFailed(): void {
		if (this.lastModelError) {
			throw this.lastModelError;
		}
	}

	/**
	 * 组装 completion 模块函数共用的调用上下文。
	 * 可变状态字段以 getter/setter 闭包直接读写主类实例属性（模块函数内的赋值
	 * 经闭包写回 this.xxx，不会停留在 ctx 对象上）；方法回调以实例闭包注入，
	 * 与原 this 调用链行为一致。
	 */
	private createCompletionCtx(): AgentCompletionContext {
		const self = this;
		return {
			historySignal: this.historyChanged.signal,
			get chatRecovery() { return self.chatRecovery; },
			set chatRecovery(value) { self.chatRecovery = value; },
			get pendingCompletionCandidate() {
				return self.pendingCompletionCandidate;
			},
			set pendingCompletionCandidate(value) {
				self.pendingCompletionCandidate = value;
			},
			get pendingPromiseStop() {
				return self.pendingPromiseStop;
			},
			set pendingPromiseStop(value) {
				self.pendingPromiseStop = value;
			},
			get deferredAgentEndEvent() {
				return self.deferredAgentEndEvent;
			},
			set deferredAgentEndEvent(value) {
				self.deferredAgentEndEvent = value;
			},
			get lastToolFailure() {
				return self.lastToolFailure;
			},
			set lastToolFailure(value) {
				self.lastToolFailure = value;
			},
			hiddenMessages: this.hiddenMessages,
			agent: this.agent,
			eventEmitter: this.eventEmitter,
			get activeUserRequest() {
				return self.activeUserRequest;
			},
			get completionToolTrace() {
				return self.completionToolTrace;
			},
			get successfulToolAfterFailure() {
				return self.successfulToolAfterFailure;
			},
			throwIfModelStreamFailed: () => this.throwIfModelStreamFailed(),
			emitUiEvent: (event) => this.emitUiEvent(event),
			getVisibleMessages: () => this.getVisibleMessages(),
			handleAgentEvent: (event) => this.handleAgentEvent(event),
			isEmptyStopRecoveryEnabled: () => this.isEmptyStopRecoveryEnabled(),
			isCompletionGuardEnabled: () => this.isCompletionGuardEnabled(),
			emitCompletionFailureReport: () =>
				this.emitCompletionFailureReport(),
			judgePendingCompletion: () => this.judgePendingCompletion(),
		};
	}

	protected async judgePendingCompletion(): Promise<void> {
		return runJudgePendingCompletion(this.createCompletionCtx());
	}

	private async runTurn(start: () => Promise<void>): Promise<void> {
		const run = () => this.runWithContextRetry(start);
		if (this.activeCompletionPolicy === "task_runtime") {
			const { signal } = this.historyChanged;
			await run();
			if (!signal.aborted) this.throwIfModelStreamFailed();
		} else if (this.isEmptyStopRecoveryEnabled()) {
			await this.runWithEmptyStopRecovery(run);
		} else {
			await this.runWithCompletionGuard(run);
		}
	}

	private async runWithEmptyStopRecovery(
		start: () => Promise<void>,
	): Promise<void> {
		return runWithEmptyStopRecovery(this.createCompletionCtx(), start);
	}

	private async runWithCompletionGuard(
		start: () => Promise<void>,
	): Promise<void> {
		return runWithCompletionGuard(this.createCompletionCtx(), start);
	}

	private emitCompletionFailureReport(): void {
		return runEmitCompletionFailureReport(this.createCompletionCtx());
	}

	/**
	 * 公开的启动方法（如果已停止可以重新启动）
	 */
	async start(config?: OriginOSAgentConfig): Promise<void> {
		if (this.isDestroyed) {
			throw new Error("Agent 已销毁，无法初始化");
		}

		if (config) {
			this.config = config;
		}

		if (this.isInitialized()) {
			// 已初始化，标记为运行中
			this.healthMonitor.markAsRunning();
			return;
		}

		// 需要重新初始化
		if (this.config) {
			this.initialize(this.config);
		}
	}

	/**
	 * 处理 Agent 事件
	 */
	private handleAgentEvent(event: AgentEvent): void {
		switch ((event as any).type) {
			case "agent_start":
				this.state.uiState.isThinking = true;
				this.healthMonitor.markProcessingStart();
				logInfo(`[LLM Event] agent_start`);
				break;

			case "agent_end":
				this.state.uiState.isThinking = false;
				this.state.uiState.activeTools = [];
				this.healthMonitor.markProcessingEnd();
				this.healthMonitor.recordMessageHandled();
				logInfo(`[LLM Event] agent_end — messages=${(event as any).messages?.length ?? 0}`);
				break;

			case "turn_start":
				this.activeTurnSequence = ++this.turnSequence;
				this.state.uiState.isThinking = true;
				this.healthMonitor.markProcessingStart();
				logInfo(`[LLM Event] turn_start — turnSeq=${this.activeTurnSequence}`);
				break;

			case "turn_end": {
				const turnEnd = event as any;
				const msg = turnEnd.message;
				const toolCount = turnEnd.toolResults?.length ?? 0;
				const hasToolCalls = msg?.content?.filter?.((c: any) => c.type === "toolCall")?.length ?? 0;
				this.state.uiState.isThinking = false;
				this.healthMonitor.markProcessingEnd();
				this.healthMonitor.recordMessageHandled();

				// 详细日志：打印 turn 结束时的完整消息结构
				logInfo(
					`[LLM Event] turn_end — turnSeq=${this.activeTurnSequence}, toolCalls=${hasToolCalls}, toolResults=${toolCount}`
				);
				if (msg) {
					const assistantText =
						Array.isArray(msg.content)
							? msg.content
									.filter((block: any) => block.type === "text" && block.text != null)
									.map((block: any) => block.text)
									.join("")
							: "";
					const assistantTextHash = hashText(assistantText);
					const sameAsPreviousAssistant =
						msg.role === "assistant" &&
						assistantText.length > 0 &&
						assistantTextHash === this.previousAssistantTextHash;
					logInfo(
						`[LLM Turn Detail] turnSeq=${this.activeTurnSequence}, model=${msg.model ?? 'unknown'}, provider=${msg.provider ?? 'unknown'}, api=${msg.api ?? 'unknown'}, stopReason=${msg.stopReason ?? 'unknown'}, assistantTextHash=${assistantTextHash}, sameAsPreviousAssistant=${sameAsPreviousAssistant}${sameAsPreviousAssistant ? `, previousTurnSeq=${this.previousAssistantTurnSequence}` : ""}`
					);
					if (msg.content && Array.isArray(msg.content)) {
						msg.content.forEach((block: any, i: number) => {
							if (block.type === "toolCall") {
								logInfo(`[LLM Turn Detail]   toolCall[${i}]: name=${block.name}, id=${block.id}, argsLen=${JSON.stringify(block.arguments)?.length ?? 0}`);
							} else if (block.type === "text") {
								logInfo(`[LLM Turn Detail]   text[${i}]: len=${block.text?.length ?? 0}`);
							} else if (block.type === "thinking") {
								logInfo(`[LLM Turn Detail]   thinking[${i}]: len=${block.thinking?.length ?? 0}`);
							} else {
								logInfo(`[LLM Turn Detail]   block[${i}]: type=${block.type}`);
							}
						});
					}
					if (toolCount > 0) {
						turnEnd.toolResults.forEach((tr: any, i: number) => {
							const content = tr.content?.map((c: any) => c.type === 'text' ? c.text : `[${c.type}]`).join('') ?? '';
							logInfo(`[LLM Turn Detail]   toolResult[${i}]: name=${tr.toolName ?? 'unknown'}, callId=${tr.toolCallId ?? 'unknown'}, length=${content.length}`);
						});
					}
					if (msg.role === "assistant" && assistantText.length > 0) {
						this.previousAssistantTextHash = assistantTextHash;
						this.previousAssistantTurnSequence = this.activeTurnSequence;
					}
				}
				break;
			}

			case "tool_execution_start":
				this.applyLoopProtection(event as any);
				this.state.uiState.activeTools.push({
					toolName: (event as any).toolName,
					startTime: Date.now(),
				});
				logInfo(`[LLM Event] tool_start — ${(event as any).toolName}`);
				break;

			case "tool_execution_end": {
				this.state.uiState.activeTools =
					this.state.uiState.activeTools.filter(
						(t) => t.toolName !== (event as any).toolName
					);
				const toolEndEvent = event as any;
				const resultContent = toolEndEvent.result?.content;
				const resultText = Array.isArray(resultContent)
					? resultContent.filter((c: any) => c.type === 'text').map((c: any) => c.text).join('')
					: typeof resultContent === 'string' ? resultContent : JSON.stringify(toolEndEvent.result ?? '');
				const status = getToolEventStatus(toolEndEvent);
				const toolCallId = toolEndEvent.toolCallId ? `, callId=${toolEndEvent.toolCallId}` : "";
				const exitCode = status.exitCode !== undefined ? `, exitCode=${status.exitCode}` : "";
				const message = `[LLM Event] tool_end — ${toolEndEvent.toolName}${status.failed ? " (ERROR)" : ""}${toolCallId}${exitCode}\n[ToolResult] ${previewToolResult(resultText)}`;
				if (status.failed) {
					console.error(message);
				} else {
					logInfo(message);
				}
				break;
			}

			case "message_start": {
				const msg = (event as any).message;
				const role = msg?.role || "unknown";
				if (role === "assistant") {
					this.activeAssistantMessageSequence = ++this.assistantMessageSequence;
					this.loggedStreamContent = "";
					this.assistantStreamContent = "";
					this.assistantLoopGuardTriggered = false;
					this.toolCallDeltaCount = 0;
					this.toolCallDeltaChars = 0;
				} else {
					this.activeAssistantMessageSequence = 0;
				}
				logInfo(
					`[LLM Event] message_start — role=${role}, turnSeq=${this.activeTurnSequence}${role === "assistant" ? `, assistantMsgSeq=${this.activeAssistantMessageSequence}` : ""}`
				);
				break;
			}

			case "message_update": {
				const update = event as any;
				const eventType = update.assistantMessageEvent?.type || "unknown";
				if (eventType === "text_delta") {
					const delta = update.assistantMessageEvent?.delta || "";
					if (delta.length > 0) {
						const merged = getVisibleStreamDelta(this.assistantStreamContent, delta);
						update.assistantMessageEvent.delta = merged.delta;
						this.assistantStreamContent = merged.content;
						if (merged.delta.length > 0) {
							const logMerged = getVisibleStreamDelta(this.loggedStreamContent, merged.delta);
							this.loggedStreamContent = logMerged.content;
						}
					}
				} else if (eventType === "thinking_delta") {
					const delta = update.assistantMessageEvent?.delta || "";
					if (delta.length > 0) {
						const merged = getVisibleStreamDelta(this.loggedStreamContent, delta);
						this.loggedStreamContent = merged.content;
					}
				}
				if (eventType === "toolcall_delta") {
					const delta = update.assistantMessageEvent?.delta;
					this.toolCallDeltaCount += 1;
					this.toolCallDeltaChars += typeof delta === "string"
						? delta.length
						: JSON.stringify(delta ?? "").length;
				} else if (eventType === "toolcall_start" || eventType === "toolcall_end") {
					const ae = update.assistantMessageEvent || {};
					const deltaSummary = eventType === "toolcall_end"
						? `, deltas=${this.toolCallDeltaCount}, deltaChars=${this.toolCallDeltaChars}`
						: "";
					logInfo(`\n[LLM Event] message_update — ${eventType}${deltaSummary}`);
					if (ae.toolCall) {
						const tc = ae.toolCall;
						logInfo(`  → name=${tc.name}, id=${tc.id}, argsLen=${JSON.stringify(tc.arguments)?.length ?? 0}`);
					}
				}
				break;
			}

			case "message_end": {
				const msg = (event as any).message;
				const role = msg?.role || "unknown";
				const hasToolCalls = msg?.content?.filter?.((c: any) => c.type === "toolCall")?.length ?? 0;
				const textContent = Array.isArray(msg?.content)
					? msg.content.filter((b: any) => b.type === "text" && b.text != null).map((b: any) => b.text).join("")
					: "";
				if (role === "assistant" && textContent.length > 0) {
					const completedHash = hashText(textContent);
					this.assistantLoopGuardTriggered =
						this.previousTaskAssistantTextHash.length > 0 &&
						completedHash === this.previousTaskAssistantTextHash;
					this.previousTaskAssistantTextHash = completedHash;
					if (this.assistantLoopGuardTriggered) {
						console.warn(
							`[LLM LoopGuard] repeated completed assistant response — turnSeq=${this.activeTurnSequence}, assistantMsgSeq=${this.activeAssistantMessageSequence}, textHash=${completedHash}`,
						);
					}
				}
				const stopReason = msg?.stopReason || "";
				const messageEndLog =
					`\n[LLM Event] message_end — role=${role}, turnSeq=${this.activeTurnSequence}${role === "assistant" ? `, assistantMsgSeq=${this.activeAssistantMessageSequence}` : ""}, stopReason=${stopReason}, toolCalls=${hasToolCalls}, textLen=${textContent.length}, textHash=${hashText(textContent)}, loopGuard=${role === "assistant" ? this.assistantLoopGuardTriggered : false}`;
				if (stopReason === "error") {
					const errorMessage =
						typeof msg?.errorMessage === "string" && msg.errorMessage.trim()
							? isProviderContextError(msg.errorMessage) ? "provider_context_error" : redactErrorForLogging(msg.errorMessage)
							: "Model stream ended without an errorMessage";
					console.error(`${messageEndLog}, errorMessage="${errorMessage}"`);
				} else {
					logInfo(messageEndLog);
				}
				if (role === "assistant") {
					this.loggedStreamContent = "";
				}
				break;
			}

			case "agent_error":
				this.healthMonitor.recordError(
					(event as any).error?.message ?? "Unknown agent error"
				);
				console.error(
					`[LLM Event] agent_error: ${redactErrorForLogging(
						(event as any).error?.message ?? String((event as any).error),
					)}`,
				);
				break;
		}
	}

	private applyLoopProtection(event: { toolName?: string; args?: unknown }): void {
		if (!this.agent || !this.sessionId || !event.toolName) {
			return;
		}

		const detector = getLoopDetector(this.sessionId);
		const result = detector.record(event.toolName, event.args ?? {});
		if (result.type === 'ok') {
			return;
		}

		this.loopWarning = result.message;
		console.warn(`[LLM LoopGuard] ${result.type} — ${result.toolName} x${result.count}`);
	}

	/**
	 * 检查 Agent 是否已初始化
	 */
	isInitialized(): boolean {
		return this.state.isInitialized && this.agent !== null;
	}

	/**
	 * 获取健康状态
	 */
	healthCheck(): AgentHealthStatus {
		return this.healthMonitor.getHealthStatus();
	}

	/**
	 * 获取健康监控器实例
	 */
	getHealthMonitor(): HealthMonitor {
		return this.healthMonitor;
	}

	/**
	 * 发送消息给 Agent
	 */
	setChatImageRoot(root: string | undefined): void { this.chatImageRoot = root; }

	getChatModelCapability() {
		if (!this.agent) throw new Error("Agent 未初始化");
		return getChatModelCapability(this.agent.state.model);
	}

	async prepareChatImages(images: unknown): Promise<ChatImageReference[]> {
		if (!this.agent) throw new Error("Agent 未初始化");
		return prepareChatImages(this.chatImageRoot ?? this.projectContext.currentPath, this.agent.state.model, images);
	}

	async prompt(
		message: string | AgentMessage | AgentMessage[],
		images?: Array<ChatImageContent | ChatImageReference>,
		options: AgentExecutionOptions = {},
	): Promise<void> {
		if (!this.agent) {
			throw new Error("Agent 未初始化");
		}
		if (this.isDestroyed) {
			throw new Error("Agent 已销毁");
		}

		const { signal } = this.historyChanged;
		let imageContent: ChatImageContent[] | undefined;
		let imageCount = 0;
		let imageBytes = 0;
		if (images?.length) {
			assertChatVision(this.agent.state.model);
			const refs = images.filter((item): item is ChatImageReference => 'path' in item);
			imageContent = refs.length ? await readChatImages(this.chatImageRoot ?? this.projectContext.currentPath, refs) : images as ChatImageContent[];
			if (signal.aborted) return;
			imageCount = imageContent.length;
			imageBytes = imageContent.reduce((sum, image) => sum + Buffer.byteLength(image.data, "base64"), 0);
			if (imageCount > CHAT_IMAGE_LIMITS.maxCount || imageBytes > CHAT_IMAGE_LIMITS.maxTotalBytes
				|| imageContent.some(image => Buffer.byteLength(image.data, 'base64') > CHAT_IMAGE_LIMITS.maxBytes)) {
				throw new ChatImageError('IMAGE_LIMIT_EXCEEDED', '图片限制为单张 10 MiB、最多 10 张、总计 20 MiB');
			}
			this.agent.state.model.input = ["text", "image"];
			if (refs.length) {
				if (typeof message === 'string') {
					message = { role: 'user', content: [{ type: 'text', text: message }, ...imageContent], timestamp: Date.now(), metadata: { images: refs } } as AgentMessage;
				} else {
					const messages = Array.isArray(message) ? [...message] : [message];
					const index = messages.map(item => item.role).lastIndexOf('user');
					const user = messages[index];
					if (!user || user.role !== 'user') throw new Error('图片必须附属于用户消息');
					messages[index] = { ...user, content: [...(typeof user.content === 'string' ? [{ type: 'text' as const, text: user.content }] : user.content), ...imageContent], metadata: { images: refs } } as AgentMessage;
					message = messages;
				}
				imageContent = undefined;
			}
		}
		// Rehydrate the most recent references within the same per-request image budget.
		const supportsVision = getChatModelCapability(this.agent.state.model).supportsVision;
		const historicalImages: Array<AgentMessage & { role: 'user'; metadata: { images: ChatImageReference[] } }> = [];
		for (const historical of this.agent.state.messages) {
			const stored = historical as AgentMessage & { metadata?: { images?: ChatImageReference[] } };
			if (stored.role !== 'user' || !stored.metadata?.images?.length) continue;
			stored.content = typeof stored.content === 'string' ? stored.content : stored.content.filter(b => b.type === 'text').map(b => b.type === 'text' ? b.text : '').join('');
			historicalImages.push(stored as typeof historicalImages[number]);
		}
		if (supportsVision) for (const stored of historicalImages.reverse()) {
			if (imageBytes >= CHAT_IMAGE_LIMITS.maxTotalBytes || imageCount + stored.metadata.images.length > CHAT_IMAGE_LIMITS.maxCount) continue;
			let restored: ChatImageContent[];
			try { restored = await readChatImages(this.chatImageRoot ?? this.projectContext.currentPath, stored.metadata.images); }
			catch (error) {
				// Deleted or changed historical uploads must not block a later text-only turn.
				if (signal.aborted) return;
				if (error instanceof ChatImageError) continue;
				throw error;
			}
			if (signal.aborted) return;
			const size = restored.reduce((sum, image) => sum + Buffer.byteLength(image.data, 'base64'), 0);
			if (imageBytes + size > CHAT_IMAGE_LIMITS.maxTotalBytes) continue;
			stored.content = [{ type: 'text', text: String(stored.content) }, ...restored];
			imageCount += restored.length;
			imageBytes += size;
			this.agent.state.model.input = ["text", "image"];
		}

		const msgCount = this.agent.state.messages?.length ?? 0;
		const modelInfo = {
			provider: this.agent.state.model.provider,
			id: this.agent.state.model.id,
		};
		const thinkingLevel = this.agent.state.thinkingLevel;
		const toolCount = this.agent.state.tools?.length ?? 0;

		logInfo(`[LLM] >>> Prompt called | Model: ${modelInfo.provider}/${modelInfo.id} | Thinking: ${thinkingLevel} | History msgs: ${msgCount} | Tools: ${toolCount}`);
		if (images && images.length > 0) {
			logInfo(`[LLM] >>> Images: ${images.length} attached`);
		}

		const t0 = Date.now();
		const completionPolicy = options.completionPolicy ?? "chat_guard";
		this.activeOperationCount += 1;
		try {
			this.resetCompletionGuard(getPromptText(message));
			const messages = Array.isArray(message) ? message : [message];
			if (options.internalMessage) {
				for (const candidate of messages) {
					if (typeof candidate === "object" && candidate !== null) {
						this.hiddenMessages.add(candidate);
					}
				}
			} else if (options.internalMessageIndexes) {
				for (const index of options.internalMessageIndexes) {
					const candidate = messages[index];
					if (typeof candidate === "object" && candidate !== null) {
						this.hiddenMessages.add(candidate);
					}
				}
			}
			this.activeCompletionPolicy = completionPolicy;
			await this.runTurn(() => this.agent!.prompt(message as string, imageContent));
			const elapsed = Date.now() - t0;
			logInfo(`[LLM] <<< Prompt completed | Policy: ${completionPolicy} | Elapsed: ${elapsed}ms`);
		} catch (error) {
			const elapsed = Date.now() - t0;
			const agentError = error instanceof Error ? error : new Error(String(error));
			this.state.uiState.isThinking = false;
			this.state.uiState.activeTools = [];
			this.healthMonitor.markProcessingEnd();
			this.healthMonitor.recordError(agentError.message);
			this.eventEmitter.emit({
				type: "agent_error",
				error: agentError,
			} as unknown as AgentEvent);
			console.error(
				`[LLM] <<< Prompt failed | Elapsed: ${elapsed}ms | ${redactErrorForLogging(agentError.message)}`,
			);
			throw agentError;
		} finally {
			this.activeOperationCount -= 1;
			this.lastOperationFinishedAt = Date.now();
			if (!this.isBusy()) this.activeCompletionPolicy = "chat_guard";
		}
	}

	/**
	 * 继续上一次请求（用于重试）
	 */
	async continue(options: AgentExecutionOptions = {}): Promise<void> {
		if (!this.agent) {
			throw new Error("Agent 未初始化");
		}
		if (this.isDestroyed) {
			throw new Error("Agent 已销毁");
		}

		const latestUserRequest = [...this.agent.state.messages]
			.reverse()
			.find((message) => message.role === "user");
		this.resetCompletionGuard(getMessageText(latestUserRequest));
		const completionPolicy = options.completionPolicy ?? "chat_guard";
		this.activeCompletionPolicy = completionPolicy;
		this.activeOperationCount += 1;
		try {
			await this.runTurn(() => this.agent!.continue());
		} finally {
			this.activeOperationCount -= 1;
			this.lastOperationFinishedAt = Date.now();
			if (!this.isBusy()) this.activeCompletionPolicy = "chat_guard";
		}
	}

	isBusy(): boolean {
		return this.activeOperationCount > 0;
	}

	/** The active host tool owns this private loop. Its messages never enter the outer receipt stream. */
	async runIsolatedToolTask(
		tools: AgentTool[], prompt: string, signal: AbortSignal, observe?: (event: AgentEvent) => void,
	): Promise<string> {
		signal.throwIfAborted();
		if (!this.agent || this.isDestroyed || !this.isBusy() || !tools.length || !prompt.trim()) {
			throw new Error("缺少活动工具会话");
		}
		const { model, thinkingLevel, systemPrompt } = this.agent.state;
		const worker = this.createPiAgent({
			model, thinkingLevel, systemPrompt, messages: [],
			tools: bindToolsToSession(tools, this.sessionId),
		}, true);
		// Dedicated transcript observer. Forwarding to the parent emitter would invalidate its single-tool receipt.
		const unsubscribe = observe && worker.subscribe(observe);
		const abort = () => worker.abort();
		signal.addEventListener("abort", abort, { once: true });
		try {
			await worker.prompt(prompt);
			await worker.waitForIdle();
			signal.throwIfAborted();
			const last = worker.state.messages.at(-1);
			if (!last || last.role !== "assistant"
				|| last.stopReason === "error" || last.stopReason === "aborted") {
				throw new Error("逐项工具内部执行未完成");
			}
			return getMessageText(last);
		} finally {
			unsubscribe?.();
			signal.removeEventListener("abort", abort);
		}
	}

	getLastOperationFinishedAt(): number {
		return this.lastOperationFinishedAt;
	}

	/**
	 * 在当前 turn 尚未结束时追加用户消息。
	 * 底层 Pi Agent 会在当前回复完成后按顺序处理，避免并发 prompt()。
	 */
	queueFollowUp(message: string): void {
		if (!this.agent) {
			throw new Error("Agent 未初始化");
		}
		if (this.isDestroyed) {
			throw new Error("Agent 已销毁");
		}
		const followUpMessage: SyntheticUserMessage = {
			role: "user",
			content: [{ type: "text", text: message }],
		};
		this.agent.followUp(followUpMessage as unknown as AgentMessage);
	}

	/**
	 * 订阅事件
	 */
	subscribe(listener: (event: AgentEvent) => void): () => void {
		return this.eventEmitter.subscribe(listener);
	}

	/**
	 * 设置系统提示词
	 */
	setSystemPrompt(prompt: string): void {
		if (!this.agent) {
			throw new Error("Agent 未初始化");
		}
		this.agent.state.systemPrompt = prompt;
		this.logStablePromptDiagnostic("explicit_update");
	}

	setSessionContext(context: string): void {
		this.rawSessionContext = context;
		this.sessionContext = appendRuntimeEnvironmentPrompt(this.rawSessionContext, this.runtimeEnvironment);
	}

	getContextTokenEstimate(): AgentContextTokenEstimate {
		return { ...this.contextTokenEstimate };
	}

	setTurnContextProvider(provider?: (query: string) => Promise<string>): void {
		this.turnContextProvider = provider;
		this.turnContextCache = undefined;
	}

	appendSessionContext(context: string): void {
		if (!context.trim()) return;
		this.setSessionContext([this.rawSessionContext, context].filter(Boolean).join("\n\n---\n\n"));
	}

	private logStablePromptDiagnostic(reason: "initial" | "explicit_update"): void {
		if (!this.agent) return;
		const diagnostic = createAgentPromptBoundary(this.agent.state.systemPrompt);
		logInfo("[OriginOSAgent] Stable prompt:", {
			sessionId: this.sessionId,
			hash: diagnostic.stablePromptHash,
			length: diagnostic.stablePromptLength,
			reason,
		});
	}

	/**
	 * 设置思考级别
	 */
	setThinkingLevel(level: "off" | "minimal" | "low" | "medium" | "high"): void {
		if (!this.agent) {
			throw new Error("Agent 未初始化");
		}
		this.agent.state.thinkingLevel = level;
	}

	/**
	 * 设置模型
	 */
	setModel(model: Model<any>): void {
		if (!this.agent) {
			throw new Error("Agent 未初始化");
		}
		// The launcher can reapply the same configuration on each new user turn.
		if (!isDeepStrictEqual(this.agent.state.model, model)) {
			this.compaction.reset();
			this.modelChanged.abort();
			this.modelChanged = new AbortController();
		}
		this.agent.state.model = model;
	}

	/**
	 * 设置工具
	 */
	setTools(tools: AgentTool<any>[]): void {
		if (!this.agent) {
			throw new Error("Agent 未初始化");
		}
		this.agent.state.tools = tools;
	}

	getTools(): readonly AgentTool<any>[] {
		if (!this.agent) {
			throw new Error("Agent 未初始化");
		}
		return [...this.agent.state.tools];
	}

	/**
	 * 注册单个工具
	 */
	registerTool(tool: AgentTool<any>): void {
		if (!this.agent) {
			throw new Error("Agent 未初始化");
		}
		this.agent.state.tools = [...this.agent.state.tools, tool];
	}

	/**
	 * 移除工具
	 */
	unregisterTool(toolName: string): void {
		if (!this.agent) {
			throw new Error("Agent 未初始化");
		}
		this.agent.state.tools = this.agent.state.tools.filter(
			(t) => t.name !== toolName,
		);
	}

	/**
	 * 清空所有消息
	 */
	clearMessages(): void {
		this.replaceMessages([]);
	}

	/**
	 * 替换所有消息
	 */
	replaceMessages(messages: AgentMessage[]): void {
		if (!this.agent) {
			throw new Error("Agent 未初始化");
		}
		this.historyChanged.abort();
		this.historyChanged = new AbortController();
		// Pi appends a terminal assistant message even when a cancelled transform throws.
		// Give the replacement history its own Pi state before the old loop unwinds.
		if (this.agent.signal) {
			const { model, systemPrompt, thinkingLevel, tools } = this.agent.state;
			this.abort();
			this.agent = this.createPiAgent({ model, systemPrompt, thinkingLevel, tools, messages });
			this.state.uiState.isThinking = false;
			this.state.uiState.activeTools = [];
			this.healthMonitor.markProcessingEnd();
		} else {
			this.agent.state.messages = messages;
		}
		this.compaction.reset();
		this.turnContextCache = undefined;
		this.contextBudgetDiagnostic = undefined;
	}

	/**
	 * 使用当前 Runtime model 的公开元数据恢复持久化消息。
	 */
	replacePersistedMessages(messages: readonly PersistedRuntimeMessage[]): number {
		if (!this.agent) {
			throw new Error("Agent 未初始化");
		}
		const runtimeMessages = mapPersistedMessagesForRuntime(
			messages,
			toRestorableRuntimeModel(this.agent.state.model),
			this.sessionId,
		);
		this.replaceMessages(runtimeMessages);
		return runtimeMessages.length;
	}

	/**
	 * 追加消息
	 */
	appendMessage(message: AgentMessage): void {
		if (!this.agent) {
			throw new Error("Agent 未初始化");
		}
		this.agent.state.messages = [...this.agent.state.messages, message];
	}

	/**
	 * 中断当前操作
	 */
	abort(): void {
		if (!this.agent) {
			return;
		}
		if (this.chatRecovery) this.chatRecovery.stopped = true;
		this.agent.abort();
	}

	/**
	 * 等待空闲状态
	 */
	async waitForIdle(): Promise<void> {
		if (!this.agent) {
			return;
		}
		await this.agent.waitForIdle();
	}

	/**
	 * 获取会话状态
	 */
	async getSessionState(): Promise<SessionData> {
		if (!this.agent) {
			throw new Error("Agent 未初始化");
		}

		return {
			sessionId: this.sessionId,
				messages: this.getVisibleMessages(),
			systemPrompt: this.agent.state.systemPrompt,
			model: {
				provider: this.agent.state.model.provider || "unknown",
				id: this.agent.state.model.id || "unknown",
				supportsVision: this.getChatModelCapability().supportsVision,
			},
			createdAt: Date.now(),
			updatedAt: Date.now(),
			projectContext: this.projectContext,
		};
	}

	private getVisibleMessages(): AgentMessage[] {
		if (!this.agent) {
			return [];
		}
		return this.agent.state.messages.filter(
			(message) =>
				typeof message !== "object" ||
				message === null ||
				!this.hiddenMessages.has(message),
		).map(stripChatImageBytes);
	}

	/**
	 * 销毁 Agent
	 */
	destroy(): void {
		if (this.sessionId) {
			removeLoopDetector(this.sessionId);
		}
		this.historyChanged.abort();
		if (this.agent?.signal) this.abort();
		this.compaction.reset();
		this.isDestroyed = true;
		this.eventEmitter.clear();
		this.healthMonitor.markAsStopped();
		// pi-agent-core 的 Agent 没有显式的 destroy 方法
		// 只需要清理我们的引用和事件监听器
		this.agent = null;
		this.state.isInitialized = false;
	}

	/**
	 * 正确停止 Agent
	 */
	stop(): void {
		this.healthMonitor.markAsStopped();
		this.abort();
	}
}

// 工厂包装：类构造器经参数注入 agent-factory（D4 传参注入预案，
// factory 不持有对 agent.ts 的任何 import，保证单向依赖与零 madge 环）。
export function createOriginOSAgent(
	params: CreateOriginOSAgentParams,
): OriginOSAgent {
	return createOriginOSAgentBase(params, OriginOSAgent);
}

export type {
	CreateOriginOSAgentParams,
	SessionData,
} from "./agent-factory";

function stripChatImageBytes(message: AgentMessage): AgentMessage {
  if (message.role !== 'user' || !Array.isArray(message.content)) return message;
  return { ...message, content: message.content.filter(block => block.type !== 'image') };
}
