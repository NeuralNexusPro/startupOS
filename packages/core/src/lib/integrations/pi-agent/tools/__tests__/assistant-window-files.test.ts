// @vitest-environment node
import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { bindToolsToSession } from "../bind-session";
import { getToolContextManager, removeToolContext, setToolContext } from "../context";
import { codingTools } from "../coding-tools";
import { fileTools } from "../file-tools";
import { changeManagedFile } from "../managed-file";
import { resolveToolPath } from "../path-utils";

let root: string;
let dir: string;

function session(id: string) {
	setToolContext(id, { workingDirectory: dir, projectId: "same-project", agentType: "assistant" });
	const tools = bindToolsToSession(fileTools, id);
	return (name: string, filePath: string, params: Record<string, unknown> = {}, signal?: AbortSignal, progress?: () => void) =>
		tools.find(tool => tool.name === name)!.execute(id + "-" + name, { filePath, ...params }, signal, progress);
}

beforeEach(async () => {
	root = await mkdtemp(join(tmpdir(), "assistant-files-"));
	vi.stubEnv("DATA_ROOT", root);
	dir = join(root, "shared");
	await mkdir(dir);
	await writeFile(join(dir, "note"), "before");
});

afterEach(async () => {
	getToolContextManager().clear();
	vi.unstubAllEnvs();
	await rm(root, { recursive: true, force: true });
});

const conflict = { success: false, code: "FILE_VERSION_CONFLICT" };

describe("T07 受管文件共享写入", () => {
	it.each([
		["write_file", { content: "stale" }],
		["edit_file", { oldString: "before", newString: "stale" }],
		["delete_file", {}],
	] as const)("%s 自动核对该会话上次读取的版本，冲突不改变文件", async (name, params) => {
		const a = session("A");
		const b = session("B");
		await Promise.all([a("read_file", "./note"), b("read_file", "data/shared/note")]);
		const first = await a("edit_file", "nested/../note", { oldString: "before", newString: "before+A" });
		expect(first.details).toMatchObject({ success: true, replacementCount: 1 });
		// AgentManager 在每一轮刷新上下文，不能因此遗忘该会话之前读到的版本。
		setToolContext("B", { workingDirectory: dir, projectId: "same-project", agentType: "assistant" });
		const stale = await b(name, "data\\shared\\note", params);
		expect(stale.details).toMatchObject(conflict);
		expect(stale.content).toEqual([{ type: "text", text: JSON.stringify(stale.details) }]);
		expect(await readFile(join(dir, "note"), "utf8")).toBe("before+A");
		await b("read_file", "note");
		expect((await b(name, "note", params)).details).toMatchObject({ success: true });
	});

	it("显式版本可跨调用核对，成功删除后不能用旧内容覆盖重建结果", async () => {
		const a = session("A");
		const b = session("B");
		const { version } = (await a("read_file", "note")).details as { version: string };
		expect(version).toEqual(expect.any(String));
		await a("delete_file", "note", { expectedVersion: version });
		expect((await b("write_file", "note", { content: "B", expectedVersion: "missing" })).details)
			.toMatchObject({ success: true, type: "create" });
		expect((await a("write_file", "note", { content: "old" })).details).toMatchObject(conflict);
		removeToolContext("A");
		const next = session("A");
		expect((await next("delete_file", "note", { expectedVersion: version })).details).toMatchObject(conflict);
		expect(await readFile(join(dir, "note"), "utf8")).toBe("B");
		expect((await next("delete_file", "note")).details).toMatchObject({ success: true, type: "file" });
	});

	it("没有预读时同时创建同一目标也只有一个提交", async () => {
		const a = session("A");
		const b = session("B");
		const results = await Promise.all([
			a("write_file", "sub/./file", { content: "A" }),
			b("write_file", "data/shared/sub/file", { content: "B" }),
		]);
		expect(results.map(result => result.details)).toEqual(expect.arrayContaining([
			expect.objectContaining({ success: true, type: "create" }),
			expect.objectContaining(conflict),
		]));
		const winner = results.findIndex(result => (result.details as { success: boolean }).success);
		expect(await readFile(join(dir, "sub", "file"), "utf8")).toBe(["A", "B"][winner]);
	});

	it("同一真实路径和上级目录互斥，无关文件并行；取消要等待已开始的操作释放目标", async () => {
		const entered = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		await mkdir(join(dir, "folder"));
		await symlink(join(dir, "folder"), join(dir, "alias"), "junction");
		session("A");
		const b = session("B");
		const controller = new AbortController();
		const [writer] = bindToolsToSession([{
			async execute(_id: string, _params: unknown, signal?: AbortSignal) {
				return changeManagedFile(resolveToolPath("alias/note"), signal, undefined, async () => {
					entered.resolve();
					await release.promise;
					return "A";
				});
			},
		}], "A");
		const pending = writer.execute("pending", {}, controller.signal);
		const settled = vi.fn();
		void pending.then(settled, settled);
		try {
			await entered.promise;
			controller.abort();
			expect((await b("write_file", "folder/note", { content: "B" })).details).toMatchObject(conflict);
			expect((await b("delete_file", "folder")).details).toMatchObject(conflict);
			expect((await b("write_file", "note", { content: "B" })).details).toMatchObject({ success: true });
			expect(settled).not.toHaveBeenCalled();
		} finally {
			release.resolve();
		}
		await expect(pending).rejects.toMatchObject({ name: "AbortError" });
		expect(await readdir(join(dir, "folder"))).toEqual([]);
		expect((await b("write_file", "folder/note", { content: "B" })).details).toMatchObject({ success: true });
	});

	it("提交前再次核对版本，外部改动不会被静默覆盖", async () => {
		session("A");
		const [writer] = bindToolsToSession([{
			async execute() {
				return changeManagedFile(resolveToolPath("note"), undefined, undefined, async () => {
					await writeFile(join(dir, "note"), "external change");
					return "stale";
				});
			},
		}], "A");
		await expect(writer.execute()).rejects.toMatchObject({ code: conflict.code });
		expect(await readFile(join(dir, "note"), "utf8")).toBe("external change");
		expect(await readdir(dir)).toEqual(["note"]);
	});

	it("递归删除前复核已列目录和读过的后代", async () => {
		const a = session("A");
		const b = session("B");
		await b("write_file", "folder/nested/file", { content: "old" });
		await a("list_files", ".", { directory: "folder" });
		await a("read_file", "folder/nested/file");
		await b("write_file", "folder/nested/file", { content: "new" });
		expect((await a("delete_file", "folder")).details).toMatchObject(conflict);
		await a("read_file", "folder/nested/file");
		await b("write_file", "folder/other", { content: "extra" });
		expect((await a("delete_file", "folder")).details).toMatchObject(conflict);
		await a("list_files", ".", { directory: "folder" });
		expect((await a("delete_file", "folder")).details).toMatchObject({ success: true, type: "directory" });
	});

	it("拒绝越界符号链接，写入和删除均不影响其他会话目录", async () => {
		const a = session("A");
		const outside = join(root, "outside");
		await mkdir(outside);
		await writeFile(join(outside, "note"), "private");
		await symlink(outside, join(dir, "escape"), "junction");
		for (const name of ["read_file", "write_file", "edit_file", "delete_file"]) {
			const result = await a(name, "escape/note", { oldString: "private", newString: "wrong", content: "wrong" });
			expect(result.details).toMatchObject({ success: false, error: expect.stringContaining("boundary") });
		}
		expect((await a("write_file", "escape/new/file", { content: "wrong" })).details).toMatchObject({ success: false });
		expect(await readFile(join(outside, "note"), "utf8")).toBe("private");
		expect(await readdir(outside)).toEqual(["note"]);
	});

	it("校验失败或进度回调内取消，均保留原内容且没有暂存文件", async () => {
		const a = session("A");
		const original = '{"n":1}';
		await writeFile(join(dir, "valid.json"), original);
		expect((await a("write_file", "valid.json", { content: "{" })).details).toMatchObject({ success: false });
		expect((await a("edit_file", "valid.json", { oldString: "1", newString: "!" })).details).toMatchObject({ success: false });
		for (const name of ["write_file", "edit_file", "delete_file"]) {
			const controller = new AbortController();
			await expect(a(name, "valid.json", {
				content: "{}", oldString: "1", newString: "2",
			}, controller.signal, () => controller.abort())).rejects.toMatchObject({ name: "AbortError" });
			expect(await readFile(join(dir, "valid.json"), "utf8")).toBe(original);
		}
		expect((await readdir(dir)).sort()).toEqual(["note", "valid.json"]);
	});
});

it("通用文件工具隔离看板附件、暂存和绑定，保留旧任务及同名项目路径", async () => {
	const a = session("A");
	const runs = "agent-collaborations/flow/runs";
	const run = runs + "/run-board-other";
	const uploads = "agent-collaborations/.board-uploads";
	const files = [uploads + "/id/blob", run + "/inputs/private.txt", run + "/board-inputs.json", run + "/binding.json"];
	const visible = [run + "/artifacts/report.md", runs + "/run-board-old/binding.json", "projects/project/" + files[1]];
	for (const name of [...files, ...visible]) {
		await mkdir(join(root, name, ".."), { recursive: true });
		await writeFile(join(root, name), "before");
	}
	await symlink(join(root, files[1]!), join(root, "file-alias"));
	await symlink(join(root, files[3]!), join(root, "binding-alias"));
	await symlink(join(root, run, "inputs"), join(root, "input-alias"), "junction");
	await symlink(join(root, uploads), join(root, "upload-alias"), "junction");
	const { files: entries } = (await a("list_files", ".", { directory: "data", recursive: true })).details as {
		files: { path: string }[];
	};
	const paths = entries.map(entry => entry.path);
	expect(paths).toEqual(expect.arrayContaining(visible));
	for (const name of [...files, uploads, run + "/inputs", "file-alias", "input-alias", "binding-alias", "upload-alias"]) {
		expect(paths).not.toContain(name);
	}
	for (const folder of [uploads, run + "/inputs", "input-alias", "upload-alias"]) {
		expect((await a("list_files", ".", { directory: "data/" + folder })).details).toMatchObject({ success: false });
		expect((await a("write_file", "data/" + folder + "/new", { content: "new" })).details).toMatchObject({ success: false });
	}
	for (const name of [...files, "file-alias", "input-alias/private.txt", "binding-alias", "upload-alias/id/blob"]) {
		const file = "data/" + name;
		expect((await a("read_file", file)).details).toMatchObject({ success: false });
		expect((await a("write_file", file, { content: "{}" })).details).toMatchObject({ success: false });
		expect((await a("edit_file", file, { oldString: "before", newString: "{}" })).details).toMatchObject({ success: false });
		expect((await a("delete_file", file)).details).toMatchObject({ success: false });
	}
	for (const parent of [run, runs, "agent-collaborations/flow", "agent-collaborations"]) {
		expect((await a("delete_file", "data/" + parent)).details).toMatchObject({ success: false });
	}
	for (const name of files) expect(await readFile(join(root, name), "utf8")).toBe("before");
	for (const name of visible) {
		expect((await a("read_file", "data/" + name)).details).toMatchObject({ success: true });
		expect((await a("write_file", "data/" + name, { content: "{}" })).details).toMatchObject({ success: true });
	}
});

it.skipIf(spawnSync("rg", ["--version"]).status !== 0)("搜索与 glob 不从父目录或别名暴露看板文件", async () => {
	const runs = "agent-collaborations/flow/runs";
	const run = runs + "/run-board-other";
	const visible = [runs + "/run-board-old/binding.json", "projects/p/" + run + "/inputs/visible.txt"];
	for (const name of [...visible, run + "/inputs/private.txt", run + "/binding.json", run + "/board-inputs.json",
		"agent-collaborations/.board-uploads/id/file.txt"]) {
		await mkdir(join(root, name, ".."), { recursive: true });
		await writeFile(join(root, name), "fixture");
	}
	await symlink(join(root, runs), join(root, "runs-alias"), "junction");
	await symlink(join(root, run, "inputs/private.txt"), join(root, "file-alias"));
	session("A");
	for (const tool of bindToolsToSession(codingTools, "A")) {
		const pattern = tool.name === "search_code" ? "fixture" : "**/*.*";
		const search = (path: string) => tool.execute("search", { pattern, glob: "**/*", path });
		const result = await search("data");
		expect(result.details).toMatchObject({ success: true, count: 2 });
		expect(JSON.stringify(result.details)).toContain("visible.txt");
		expect(JSON.stringify(result.details)).toContain("run-board-old");
		expect((await search("data/runs-alias")).details).toMatchObject({ success: true, count: 1 });
		expect((await search("data/file-alias")).details).toMatchObject({ success: false });
	}
});
