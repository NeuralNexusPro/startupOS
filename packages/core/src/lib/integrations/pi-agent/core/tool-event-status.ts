type UnknownRecord = Record<string, unknown>;

export interface ToolEventStatus {
	failed: boolean;
	exitCode?: number | null;
	reason?: string;
}

function asRecord(value: unknown): UnknownRecord | undefined {
	return value !== null && typeof value === "object" && !Array.isArray(value)
		? value as UnknownRecord
		: undefined;
}

function parseStructuredText(value: unknown): UnknownRecord | undefined {
	if (typeof value !== "string") {
		return undefined;
	}

	try {
		return asRecord(JSON.parse(value));
	} catch {
		return undefined;
	}
}

function getStructuredResult(result: unknown): UnknownRecord[] {
	const resultRecord = asRecord(result);
	if (!resultRecord) {
		return [];
	}

	const candidates = [resultRecord];
	const details = asRecord(resultRecord["details"]);
	if (details) {
		candidates.unshift(details);
	}

	const content = resultRecord["content"];
	if (Array.isArray(content)) {
		for (const block of content) {
			const blockRecord = asRecord(block);
			const parsed = parseStructuredText(blockRecord?.["text"]);
			if (parsed) {
				candidates.push(parsed);
			}
		}
	}

	return candidates;
}

function getTextResult(result: unknown): string | undefined {
	const resultRecord = asRecord(result);
	const content = resultRecord?.["content"];
	if (!Array.isArray(content)) {
		return undefined;
	}
	const text = content
		.map((block) => {
			const record = asRecord(block);
			return typeof record?.["text"] === "string" ? record["text"] : "";
		})
		.filter(Boolean)
		.join("\n")
		.trim();
	return text || undefined;
}

function getReason(record: UnknownRecord, exitCode?: number | null): string | undefined {
	for (const key of ["error", "message", "stderr"] as const) {
		const value = record[key];
		if (typeof value === "string" && value.trim()) {
			return value.trim();
		}
	}

	return exitCode !== undefined && exitCode !== null
		? `exitCode=${exitCode}`
		: undefined;
}

function isStructuredToolFailure(value: unknown): boolean {
	const record = asRecord(value);
	return !!record && (record["success"] === false
		|| (typeof record["exitCode"] === "number" && record["exitCode"] !== 0)
		|| (typeof record["error"] === "string" && record["error"].trim().length > 0));
}

/** Replaying history must not parse potentially large tool bodies. */
export function hasToolFailureStatus(receipt: { isError?: boolean; details?: unknown }): boolean {
	return receipt.isError === true || isStructuredToolFailure(receipt.details) || isStructuredToolFailure(receipt);
}

export function getToolEventStatus(event: {
	isError?: boolean;
	result?: unknown;
}): ToolEventStatus {
	for (const candidate of getStructuredResult(event.result)) {
		if (isStructuredToolFailure(candidate)) {
			const exitCode = typeof candidate["exitCode"] === "number" ? candidate["exitCode"] : undefined;
			return {
				failed: true,
				exitCode,
				reason: getReason(candidate, exitCode),
			};
		}
	}

	if (event.isError) {
		return {
			failed: true,
			reason: getTextResult(event.result) || "SDK reported tool execution error",
		};
	}

	return { failed: false };
}

// Only the active empty-response retry owns this state. The rolling judge trace
// can contain older failures and can evict the event that stopped a large batch.
export interface ChatRecovery {
	stopped?: boolean;
	question?: boolean;
	terminated?: boolean;
	failure?: { toolName: string; reason: string };
}

const SAFE_IDENTIFIER = /^[a-zA-Z_][a-zA-Z0-9_-]{0,63}$/;

function missingParameters(reason: string): string[] {
	// Pi appends the raw arguments after a blank line. Only accept the validator's
	// required-property lines, never a substring found in an argument or a path.
	const lines = reason.slice(0, 2048).split(/\r?\n\r?\n/, 1)[0]!.split(/\r?\n/);
	const missing = new Set<string>();
	for (const line of lines) {
		const match = /^\s*- [\w.-]+: must have required propert(?:y|ies) (.+)$/u.exec(line);
		if (!match) continue;
		for (const name of match[1]!.split(", ")) {
			if (SAFE_IDENTIFIER.test(name)) missing.add(name);
			if (missing.size === 5) return [...missing];
		}
	}
	return [...missing];
}

export function recordRecoveryTool(
	recovery: ChatRecovery,
	event: { toolName: string; result: unknown },
	status: ToolEventStatus,
): void {
	const result = asRecord(event.result);
	const details = asRecord(result?.["details"]);
	const termination = asRecord(details?.["runtimeTermination"])?.["reason"];
	if (termination === "batch_cancelled") {
		// Skipped siblings must not replace the failure that terminated their batch.
		if (!recovery.terminated) recovery.stopped = true;
		return;
	}
	if (!status.failed && event.toolName === "ask_user_question") recovery.question = true;
	const reason = status.reason ?? "";
	const invalid = termination === "repeated_preparation_failure" || details?.["runtimePreparationFailure"] === true ||
		reason.startsWith("Validation failed for tool ");
	const preparation = termination === "repeated_preparation_failure" || (invalid && result?.["terminate"] === true);
	if (termination === "tool_requested_stop" ||
		(result?.["terminate"] === true && !preparation && termination !== "unchanged_tool_outcome")) {
		recovery.stopped = true;
	}
	if (recovery.terminated) return; // parallel completions cannot undo the stop
	recovery.terminated = preparation || termination === "unchanged_tool_outcome";
	if (!status.failed && !preparation) {
		recovery.failure = undefined;
		return;
	}
	const toolName = SAFE_IDENTIFIER.test(event.toolName) ? event.toolName : "当前工具";
	const missing = invalid ? missingParameters(reason) : [];
	recovery.failure = {
		toolName,
		reason: invalid
			? `${toolName} 参数校验失败${missing.length ? `，缺少必填参数 ${missing.join("、")}` : ""}。请补充或更正参数后在当前会话继续。`
			: `${toolName} 执行失败。请检查工具输入后在当前会话继续。`,
	};
}
