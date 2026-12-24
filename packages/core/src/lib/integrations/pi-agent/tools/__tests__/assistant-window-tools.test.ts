// @vitest-environment node
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AgentToolUpdateCallback } from "@originos/pi-agent-adapter";
import { AgentManager } from "../../agent-manager";
import { bindToolsToSession } from "../bind-session";
import { bashTools } from "../bash-tools";
import { getToolContext, getToolContextManager, removeToolContext, setToolContext } from "../context";
import { fileTools } from "../file-tools";
import { getToolRegistry } from "../registry";

let root: string;

function register(id: string, directory = id) {
	const context = {
		sessionId: id, projectId: "project-" + id, entryId: "entry-" + id,
		agentType: "assistant", workingDirectory: join(root, directory),
	};
	setToolContext(id, context);
	return context;
}

const read = fileTools.find(tool => tool.name === "read_file")!;

beforeEach(async () => {
	root = await mkdtemp(join(tmpdir(), "assistant-tool-"));
	vi.stubEnv("DATA_ROOT", root);
	for (const id of ["A", "B"]) {
		await mkdir(join(root, id));
		await writeFile(join(root, id, "note"), id);
	}
});

afterEach(async () => {
	getToolContextManager().clear();
	vi.unstubAllEnvs();
	await rm(root, { recursive: true, force: true });
});

describe("T07 会话绑定与异步工具", () => {
	it("交错等待、嵌套调用和进度回执都保留各自的目录和授权", async () => {
		const a = register("A");
		const b = register("B");
		const original = { ...a };
		const gate = Promise.withResolvers<void>();
		const entered = Promise.withResolvers<void>();
		const run = (id: string, update: AgentToolUpdateCallback<unknown>) => {
			const [nested] = bindToolsToSession([read], id);
			const [outer] = bindToolsToSession([{
				async execute(callId: string, _params: unknown, signal?: AbortSignal, onUpdate?: AgentToolUpdateCallback<unknown>) {
					if (id === "A") {
						entered.resolve();
						await gate.promise;
					}
					const context = getToolContext();
					expect(Object.isFrozen(context)).toBe(true);
					expect(getToolContext(id)).toBe(context);
					expect(() => getToolContext(id === "A" ? "B" : "A")).toThrow("TOOL_CONTEXT_MISMATCH");
					const result = await nested.execute(callId, { filePath: "note" }, signal);
					onUpdate?.({ content: [], details: { callId, context } });
					return result.details;
				},
			}], id);
			return outer.execute("call-" + id, { sessionId: "B", workingDirectory: b.workingDirectory }, undefined, update);
		};
		const updateA = vi.fn();
		const updateB = vi.fn();
		const pending = run("A", updateA);
		await entered.promise;
		a.workingDirectory = b.workingDirectory;
		getToolContextManager().setDefaultContext(b);
		await expect(run("B", updateB)).resolves.toMatchObject({ content: "1\tB" });
		expect(updateA).not.toHaveBeenCalled();
		register("A", "B");
		gate.resolve();
		await expect(pending).resolves.toMatchObject({ content: "1\tA" });
		expect(updateA).toHaveBeenCalledWith({ content: [], details: { callId: "call-A", context: original } });
		expect(updateB).toHaveBeenCalledWith({ content: [], details: { callId: "call-B", context: b } });
		expect(getToolContext()).toEqual(b);
	});

	it("由另一个异步来源触发进度时恢复原来的会话，返回后不污染触发者", async () => {
		register("A");
		register("B");
		const ready = Promise.withResolvers<AgentToolUpdateCallback<unknown>>();
		const done = Promise.withResolvers<void>();
		const [a] = bindToolsToSession([{
			async execute(_id: string, _params: unknown, _signal?: AbortSignal, onUpdate?: AgentToolUpdateCallback<unknown>) {
				ready.resolve(onUpdate!);
				await done.promise;
			},
		}], "A");
		const seen: string[] = [];
		const pending = a.execute("A", {}, undefined, () => seen.push(getToolContext().sessionId!));
		const emit = await ready.promise;
		const [b] = bindToolsToSession([{
			async execute() {
				emit({ content: [], details: {} });
				seen.push(getToolContext().sessionId!);
			},
		}], "B");
		await b.execute();
		done.resolve();
		await pending;
		expect(seen).toEqual(["A", "B"]);
	});

	it("B 触发 A 的取消时，A 的同步取消回调也不能读到 B", async () => {
		register("A");
		getToolContextManager().setDefaultContext(register("B"));
		const controller = new AbortController();
		const observed = Promise.withResolvers<string>();
		const [a] = bindToolsToSession([{
			async execute(_id: string, _params: unknown, signal?: AbortSignal) {
				signal?.addEventListener("abort", () => {
					try {
						observed.resolve(getToolContext().sessionId ?? "default");
					} catch {
						observed.resolve("revoked");
					}
				});
				await observed.promise;
			},
		}], "A");
		const [b] = bindToolsToSession([{ execute: async () => controller.abort() }], "B");
		const pending = a.execute("A", {}, controller.signal);
		await b.execute();
		await expect(pending).rejects.toMatchObject({ name: "AbortError" });
		await expect(observed.promise).resolves.toBe("revoked");
	});

	it("已绑定命令没有可信目录时禁止采用工具参数中的其他会话路径", async () => {
		setToolContext("A", { sessionId: "A" });
		getToolContextManager().setDefaultContext(register("B"));
		const [tool] = bindToolsToSession(bashTools, "A");
		await expect(tool.execute("no-dir", { command: "pwd", workingDirectory: join(root, "B") }))
			.resolves.toMatchObject({ details: { success: false, error: "TOOL_WORKING_DIRECTORY_MISSING" } });
	});

	it("兼容先安装工具再注入上下文，未注入和移除后都不能借用默认会话", async () => {
		const [tool] = bindToolsToSession([read], "A");
		const b = register("B");
		getToolContextManager().setDefaultContext(b);
		const run = () => tool.execute("read", { filePath: "note" });
		await expect(run()).rejects.toThrow("TOOL_CONTEXT_MISSING");
		expect(getToolContext("A")).toEqual({});
		expect(() => setToolContext("A", b)).toThrow("TOOL_CONTEXT_MISMATCH");
		register("A");
		await expect(run()).resolves.toMatchObject({ details: { content: "1\tA" } });
		removeToolContext("A");
		await expect(run()).rejects.toThrow("TOOL_CONTEXT_EXPIRED");
		expect(getToolContext("A")).toEqual({});
		register("A", "B");
		await expect(run()).rejects.toThrow("TOOL_CONTEXT_EXPIRED");
	});

	it("AgentManager 复用时原工具读取新目录，销毁重建后只有新工具可执行", async () => {
		vi.useFakeTimers({ toFake: ["setInterval"] });
		const registry = getToolRegistry();
		registry.register(read);
		const manager = new AgentManager({}, { initializeTools: () => {}, integrateMemory: vi.fn() });
		const open = (dir: string) => manager.getOrCreateAgent("A", "project", {
			agentBaseDir: join(root, dir), agentType: "skill",
		});
		try {
			const original = await open("A");
			const tool = original.getTools().find(candidate => candidate.name === read.name)!;
			const run = () => tool.execute("read", { filePath: "note" });
			await expect(run()).resolves.toMatchObject({ details: { content: "1\tA" } });
			expect(await open("B")).toBe(original);
			await expect(run()).resolves.toMatchObject({ details: { content: "1\tB" } });
			manager.removeAgent("A");
			const replacement = await open("A");
			await expect(run()).rejects.toThrow("TOOL_CONTEXT_EXPIRED");
			const next = replacement.getTools().find(candidate => candidate.name === read.name)!;
			await expect(next.execute("new", { filePath: "note" })).resolves.toMatchObject({ details: { content: "1\tA" } });
		} finally {
			manager.removeAgent("A");
			registry.unregister(read.name);
			vi.useRealTimers();
		}
	});

	it.each(["abort", "remove", "clear", "complete"])("%s 后屏蔽迟到回调和上下文访问", async mode => {
		register("A");
		const controller = new AbortController();
		const resume = Promise.withResolvers<void>();
		const entered = Promise.withResolvers<void>();
		const late = Promise.withResolvers<void>();
		const update = vi.fn();
		const [tool] = bindToolsToSession([{
			async execute(_id: string, _params: unknown, signal?: AbortSignal, onUpdate?: AgentToolUpdateCallback<unknown>) {
				void resume.promise.then(() => {
					onUpdate?.({ content: [], details: "late" });
					try {
						expect(() => getToolContext()).toThrow();
						expect(signal?.aborted).toBe(mode !== "complete");
						late.resolve();
					} catch (error) {
						late.reject(error);
					}
				});
				entered.resolve();
				if (mode !== "complete") await resume.promise;
			},
		}], "A");
		const pending = tool.execute("blocked", {}, controller.signal, update);
		await entered.promise;
		if (mode === "abort") controller.abort();
		if (mode === "remove") removeToolContext("A");
		if (mode === "clear") getToolContextManager().clear();
		if (mode === "complete") await pending;
		else await expect(pending).rejects.toMatchObject({ name: "AbortError" });
		getToolContextManager().setDefaultContext(register("B"));
		resume.resolve();
		await late.promise;
		expect(update).not.toHaveBeenCalled();
	});

	it("取消前已失效的信号不能启动工具，也不能跨会话嵌套执行", async () => {
		register("A");
		register("B");
		const execute = vi.fn(async (_id: string, _params: unknown, _signal?: AbortSignal) => "ok");
		const [b] = bindToolsToSession([{ execute }], "B");
		await expect(b.execute("old", {}, AbortSignal.abort())).rejects.toMatchObject({ name: "AbortError" });
		const [a] = bindToolsToSession([{ execute: async () => b.execute("cross", {}) }], "A");
		await expect(a.execute()).rejects.toThrow("TOOL_CONTEXT_MISMATCH");
		expect(execute).not.toHaveBeenCalled();
		await expect(b.execute("next", {})).resolves.toBe("ok");
	});

	it.skipIf(process.platform === "win32")("进程组停止失败时向宿主返回未确认错误", async () => {
		vi.stubEnv("HOME", root);
		vi.stubEnv("SHELL", "/bin/bash");
		register("A");
		const [tool] = bindToolsToSession(bashTools, "A");
		const controller = new AbortController();
		const pending = tool.execute("stop-failed", { command: "echo $$ > pid; exec sleep 60" }, controller.signal);
		try {
			const pid = await vi.waitFor(async () => {
				const value = Number(await readFile(join(root, "A", "pid"), "utf8"));
				expect(value).toBeGreaterThan(0);
				return value;
			}, { timeout: 5000 });
			const kill = process.kill;
			vi.spyOn(process, "kill").mockImplementation((id, signal) => {
				if (id === -pid) throw new Error("unable to signal process group");
				return kill(id, signal);
			});
			controller.abort();
			await expect(pending).rejects.toThrow("TOOL_PROCESS_STOP_FAILED");
			expect(() => process.kill(pid, 0)).toThrow(/ESRCH/);
		} finally {
			controller.abort();
			await Promise.allSettled([pending]);
			vi.restoreAllMocks();
		}
	});

	it.skipIf(process.platform === "win32")("停止 A 会终止真实 shell 和子进程，B 仍可运行", async () => {
		vi.stubEnv("HOME", root);
		vi.stubEnv("SHELL", "/bin/bash");
		register("A");
		register("B");
		const [a] = bindToolsToSession(bashTools, "A");
		const [b] = bindToolsToSession(bashTools, "B");
		const controller = new AbortController();
		const running = a.execute("a", {
			command: 'sleep 60 & echo "$$ $!" > pids; wait',
			workingDirectory: join(root, "B"),
		}, controller.signal);
		try {
			const pids = await vi.waitFor(async () => {
				const ids = (await readFile(join(root, "A", "pids"), "utf8")).trim().split(" ").map(Number);
				expect(ids).toHaveLength(2);
				for (const pid of ids) expect(process.kill(pid, 0)).toBe(true);
				return ids;
			}, { timeout: 5000 });
			controller.abort();
			await expect(running).rejects.toMatchObject({ name: "AbortError" });
			await vi.waitFor(() => {
				for (const pid of pids) expect(() => process.kill(pid, 0)).toThrow(/ESRCH/);
			});
			await expect(b.execute("b", { command: "cat note" })).resolves.toMatchObject({ details: { stdout: "B" } });
		} finally {
			controller.abort();
			await Promise.allSettled([running]);
		}
	});
});
