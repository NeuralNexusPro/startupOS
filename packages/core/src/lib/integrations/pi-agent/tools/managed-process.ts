import { spawn, type ChildProcess } from "node:child_process";
import { currentToolCall, runManagedOperation, ToolProcessStopError } from "./execution-scope";

interface ProcessOptions {
	cwd: string;
	env?: NodeJS.ProcessEnv;
	signal?: AbortSignal;
	timeout?: number;
	stdout: (chunk: Buffer) => void;
	stderr: (chunk: Buffer) => void;
}

async function stopTree(child: ChildProcess): Promise<void> {
	if (!child.pid) return;
	if (process.platform !== "win32") {
		// 每个受管命令使用独立进程组，shell 已退出时仍可终止继承管道的子进程。
		try {
			process.kill(-child.pid, "SIGKILL");
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
		}
		return;
	}

	const pid = String(child.pid);
	await new Promise<void>((resolve, reject) => {
		const kill = spawn("taskkill.exe", ["/pid", pid, "/T", "/F"], { windowsHide: true, stdio: "ignore" });
		kill.once("error", reject);
		kill.once("close", code => code === 0 ? resolve() : reject(new ToolProcessStopError()));
	});
}

/** 只有进程退出并关闭输出管道后才结算，取消和超时共用同一条清理路径。 */
export function runManagedProcess(command: string, args: string[], options: ProcessOptions): Promise<number | null> {
	return runManagedOperation(async () => {
		const signals = new Set([options.signal, currentToolCall()?.signal]);
		for (const signal of signals) signal?.throwIfAborted();
		const child = spawn(command, args, {
			cwd: options.cwd,
			env: options.env,
			detached: process.platform !== "win32",
			windowsHide: true,
		});
		child.stdout.on("data", options.stdout);
		child.stderr.on("data", options.stderr);

		let stopping: Promise<void> | undefined;
		let failure: unknown;
		const stop = () => {
			stopping ??= stopTree(child).catch(() => {
				failure = new ToolProcessStopError();
				// 仍尝试终止直接子进程，但不能据此宣称整棵进程树已退出。
				try { child.kill("SIGKILL"); } catch { /* 等待 close 或宿主停止超时 */ }
			});
		};
		const timer = options.timeout && setTimeout(() => {
			failure ??= Object.assign(new Error("Tool timed out"), { code: "ETIMEDOUT" });
			stop();
		}, options.timeout);
		for (const signal of signals) signal?.addEventListener("abort", stop, { once: true });
		try {
			const code = await new Promise<number | null>(resolve => {
				child.once("error", error => { failure ??= error; });
				child.once("close", resolve);
			});
			await stopping;
			if (failure) throw failure;
			for (const signal of signals) signal?.throwIfAborted();
			return code;
		} finally {
			if (timer) clearTimeout(timer);
			for (const signal of signals) signal?.removeEventListener("abort", stop);
		}
	});
}
