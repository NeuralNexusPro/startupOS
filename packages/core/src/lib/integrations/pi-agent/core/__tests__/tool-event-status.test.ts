import { describe, expect, it } from "vitest";
import { getToolEventStatus, recordRecoveryTool, type ChatRecovery } from "../tool-event-status";

describe("getToolEventStatus", () => {
	it("treats a successful structured result as successful", () => {
		expect(getToolEventStatus({
			result: {
				details: { success: true, exitCode: 0 },
			},
		})).toEqual({ failed: false });
	});

	it("recognizes an SDK tool error", () => {
		expect(getToolEventStatus({ isError: true })).toMatchObject({
			failed: true,
			reason: "SDK reported tool execution error",
		});
	});

	it("retains plain-text SDK failure details", () => {
		expect(getToolEventStatus({
			isError: true,
			result: {
				content: [{
					type: "text",
					text: "Access denied while reading the attachment",
				}],
			},
		})).toEqual({
			failed: true,
			reason: "Access denied while reading the attachment",
		});
	});

	it("retains structured failure details when the SDK also marks an error", () => {
		expect(getToolEventStatus({
			isError: true,
			result: {
				details: {
					success: false,
					exitCode: 9,
					error: "spawn failed",
				},
			},
		})).toEqual({
			failed: true,
			exitCode: 9,
			reason: "spawn failed",
		});
	});

	it("recognizes a business failure in result details", () => {
		expect(getToolEventStatus({
			result: {
				details: {
					success: false,
					exitCode: 1,
					stderr: "PowerShell parser error",
				},
			},
		})).toEqual({
			failed: true,
			exitCode: 1,
			reason: "PowerShell parser error",
		});
	});

	it("recognizes a non-zero exit code without an explicit success flag", () => {
		expect(getToolEventStatus({
			result: {
				details: { exitCode: 127 },
			},
		})).toEqual({
			failed: true,
			exitCode: 127,
			reason: "exitCode=127",
		});
	});

	it("recognizes a structured JSON result in a text content block", () => {
		expect(getToolEventStatus({
			result: {
				content: [{
					type: "text",
					text: JSON.stringify({
						success: false,
						error: "command timed out",
					}),
				}],
			},
		})).toEqual({
			failed: true,
			exitCode: undefined,
			reason: "command timed out",
		});
	});

	it("ignores non-JSON tool output that contains error-like text", () => {
		expect(getToolEventStatus({
			result: {
				content: [{ type: "text", text: "error examples in documentation" }],
			},
		})).toEqual({ failed: false });
	});
});

describe("chat retry tool outcomes", () => {
	it("keeps the cause of a terminated batch through cancelled siblings and parallel successes", () => {
		const recovery: ChatRecovery = {};
		recordRecoveryTool(recovery, {
			toolName: "create_item",
			result: { terminate: true, details: { runtimeTermination: { reason: "repeated_preparation_failure" } } },
		}, {
			failed: true,
			reason: 'Validation failed for tool "create_item":\n  - kind: must have required properties kind, count\n\nReceived arguments:\n  - private: must have required properties private',
		});
		for (let i = 0; i < 25; i++) {
			recordRecoveryTool(recovery, {
				toolName: "skipped",
				result: { terminate: true, details: { runtimeTermination: { reason: "batch_cancelled" } } },
			}, { failed: true });
		}
		recordRecoveryTool(recovery, { toolName: "read", result: {} }, { failed: false });

		expect(recovery.failure?.reason).toContain("缺少必填参数 kind、count");
		expect(recovery.failure?.reason).not.toMatch(/private|skipped/);
		expect(recovery.stopped).toBeFalsy();
	});

	it("uses a generic validation message for unsafe identifiers and clears a resolved failure", () => {
		const recovery: ChatRecovery = {};
		recordRecoveryTool(recovery, {
			toolName: "/private/path",
			result: { details: { runtimePreparationFailure: true } },
		}, { failed: true, reason: "  - kind: must have required properties /private/value" });
		expect(recovery.failure?.reason).toContain("参数校验失败");
		expect(JSON.stringify(recovery)).not.toMatch(/private|kind/);
		recordRecoveryTool(recovery, { toolName: "inspect", result: {} }, { failed: false });
		expect(recovery.failure).toBeUndefined();
	});
});
