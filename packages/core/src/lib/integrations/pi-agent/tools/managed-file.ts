import { createHash, randomUUID } from "node:crypto";
import { constants, promises as fs, type BigIntStats } from "node:fs";
import path from "node:path";
import { containsPrivateBoardInputs, isPrivateBoardInput } from "./managed-board-inputs";
import { checkWorkerRead, checkWorkerWrite, workerDelivery } from "./worker-inputs";
import { getToolContext } from "./context";
import { currentToolCall, runManagedOperation } from "./execution-scope";
import type { ResolvedToolPath } from "./path-utils";

export class FileVersionConflict extends Error {
	readonly code = "FILE_VERSION_CONFLICT";
	constructor() {
		super("文件版本冲突，请重新读取文件后再操作。");
	}
}

// 按会话登记周期保留读到的版本。刷新工作目录不清空历史，撤销后同 ID 不继承。
const observations = new WeakMap<object, Map<string, string>>();

function observedVersions(): Map<string, string> {
	const owner = currentToolCall()?.lifetime ?? workerDelivery() ?? getToolContext();
	let versions = observations.get(owner);
	if (!versions) {
		versions = new Map();
		observations.set(owner, versions);
	}
	return versions;
}

function missing(error: unknown): boolean {
	return (error as NodeJS.ErrnoException).code === "ENOENT";
}

// 新建目标可能还没有父目录。从最近存在的祖先解析实际路径，不跟随悬空链接。
async function canonicalPath(file: string): Promise<string> {
	try {
		return await fs.realpath(file);
	} catch (error) {
		if (!missing(error) || path.dirname(file) === file) throw error;
		const entry = await fs.lstat(file).catch(cause => {
			if (!missing(cause)) throw cause;
		});
		if (entry && entry.isSymbolicLink()) throw new Error("Invalid path: dangling symlink");
		return path.join(await canonicalPath(path.dirname(file)), path.basename(file));
	}
}

export async function canonicalToolPath(target: ResolvedToolPath): Promise<string> {
	checkWorkerRead(target.fullPath);
	const [file, boundary] = await Promise.all([canonicalPath(target.fullPath), canonicalPath(target.boundary)]);
	if (workerDelivery() && file !== target.fullPath) throw new Error("交付目录不允许使用路径别名");
	const relative = path.relative(boundary, file);
	if (relative === ".." || relative.startsWith(".." + path.sep) || path.isAbsolute(relative)) {
		throw new Error("Invalid path: symlink escapes tool boundary");
	}
	if (currentToolCall()?.context.isolated && (file !== target.fullPath || boundary !== target.boundary)) {
		throw new Error("Invalid item path");
	}
	if (await isPrivateBoardInput(file) || (target.fullPath !== file && await isPrivateBoardInput(target.fullPath))) {
		throw new Error("请通过本次任务授权的输入工具读取附件");
	}
	return file;
}

function keyOf(file: string): string {
	return process.platform === "win32" || process.platform === "darwin" ? file.normalize().toLowerCase() : file;
}

export function managedFileVersion(stat: BigIntStats): string {
	return [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join("-");
}

async function inspect(file: string) {
	try {
		const stat = await fs.stat(file, { bigint: true });
		const delivery = workerDelivery();
		if (delivery && (stat.isFile() && stat.nlink !== 1n || !stat.isFile() && delivery.upstreamFiles.includes(file))) {
			throw new Error("交付文件类型或链接无效");
		}
		if (currentToolCall()?.context.isolated && stat.isFile() && stat.nlink !== 1n) throw new Error("Invalid item link");
		return { stat, version: managedFileVersion(stat) };
	} catch (error) {
		if (!missing(error)) throw error;
		return { stat: undefined, version: "missing" };
	}
}

export async function readManagedPath<T>(
	target: ResolvedToolPath,
	signal: AbortSignal | undefined,
	read: (file: string) => Promise<T>,
) {
	const versions = observedVersions();
	const file = await canonicalToolPath(target);
	const { stat, version } = await inspect(file);
	signal?.throwIfAborted();
	currentToolCall();
	if (!stat) {
		versions.set(keyOf(file), version);
		throw new Error(`File not found: ${target.displayPath}`);
	}
	if (!stat.isFile() && !stat.isDirectory()) throw new Error("Not a regular file or directory");
	const content = await read(file);
	if ((await inspect(file)).version !== version) throw new FileVersionConflict();
	signal?.throwIfAborted();
	currentToolCall();
	versions.set(keyOf(file), version);
	return { content, version };
}

// 只有目标相同或目录与后代重叠时互斥。解析路径期间已完成的竞争提交也要拒绝。
const writing = new Set<string>();
const resolving = new Set<Set<string>>();

function overlaps(first: string, second: string): boolean {
	return first === second || first.startsWith(second + path.sep) || second.startsWith(first + path.sep);
}

async function replaceFile(
	file: string, content: string | Uint8Array, mode: number | undefined, check: () => void, beforeCommit: () => Promise<void>,
): Promise<void> {
	check();
	const dir = path.dirname(file);
	await fs.mkdir(dir, { recursive: true });
	check();
	// 先在同目录暂存。校验、取消或版本检查失败都保留原文件。
	const temporary = path.join(dir, `.originos-${randomUUID()}.tmp`);
	const handle = await fs.open(temporary, "wx", mode);
	try {
		try {
			check();
			await handle.writeFile(content, "utf8");
			if (mode !== undefined && process.platform !== "win32") await handle.chmod(mode);
		} finally {
			await handle.close();
		}
		await beforeCommit();
		check();
		if (workerDelivery() && mode === undefined) {
			// Exclusive publication prevents two writers from silently replacing a new member.
			await fs.link(temporary, file);
			await fs.unlink(temporary);
		} else {
			await fs.rename(temporary, file);
		}
	} catch (error) {
		await fs.rm(temporary, { force: true });
		throw error;
	}
}

type Contents = string | Uint8Array;
type Change = "delete" | ((file: { exists: boolean; read: () => Promise<string> }) => Promise<Contents> | Contents);

export function changeManagedFile(
	target: ResolvedToolPath,
	signal: AbortSignal | undefined,
	expectedVersion: string | undefined,
	change: Change,
) {
	return runManagedOperation(async () => {
		const versions = observedVersions();
		const committed = new Set(writing);
		resolving.add(committed);
		let file: string;
		try {
			checkWorkerWrite(target.fullPath);
			file = await canonicalToolPath(target);
			checkWorkerWrite(file);
			// The upload root is also the native tool's fallback search directory. Only generic outputs are writable.
			if (currentToolCall()?.context.isolated && !file.startsWith(path.join(target.boundary, "output") + path.sep)) {
				throw new Error("Item file tools can only write under output/");
			}
		} finally {
			resolving.delete(committed);
		}
		const key = keyOf(file);
		if ([...writing, ...committed].some(other => overlaps(key, other))) throw new FileVersionConflict();
		writing.add(key);
		try {
			const { stat, version } = await inspect(file);
			const observed = versions.get(key);
			if ((observed !== undefined && observed !== version) ||
				(expectedVersion !== undefined && expectedVersion !== version)) throw new FileVersionConflict();

			const check = () => {
				signal?.throwIfAborted();
				currentToolCall();
				checkWorkerWrite(file);
			};
			const beforeCommit = async () => {
				if (await canonicalToolPath(target) !== file || (await inspect(file)).version !== version) {
					throw new FileVersionConflict();
				}
			};

			check();
			let type: "directory" | "file" | "create" | "update";
			let written: { previousVersion: string; bytesWritten: number; digest: string } | undefined;
			if (change === "delete") {
				if (!stat) throw new Error(`File not found: ${target.displayPath}`);
				if (file === await canonicalPath(target.boundary)) throw new Error("Cannot delete tool boundary");
				const link = (await fs.lstat(target.fullPath)).isSymbolicLink();
				type = stat.isDirectory() && !link ? "directory" : "file";
				if (type === "directory") {
					if (await containsPrivateBoardInputs(file)) throw new Error("不能删除任务输入");
					// 目录的时间戳不能反映深层文件变更，删除前也复核本会话读过的后代。
					for (const [child, previous] of versions) {
						check();
						if (child.startsWith(key + path.sep) && (await inspect(child)).version !== previous) {
							throw new FileVersionConflict();
						}
					}
				}
				await beforeCommit();
				check();
				if (type === "directory") {
					await fs.rm(file, { recursive: true });
					for (const child of versions.keys()) {
						if (child.startsWith(key + path.sep)) versions.delete(child);
					}
				} else {
					await fs.unlink(link ? target.fullPath : file);
				}
			} else {
				if (stat && !stat.isFile()) throw new Error("Not a regular file");
				if (stat) await fs.access(file, constants.W_OK);
				type = stat ? "update" : "create";
				const content = await change({ exists: Boolean(stat), read: () => fs.readFile(file, "utf8") });
				// Bind isolated writes to the exact UTF-8 payload, including edits. Never infer it by reopening the path.
				if (currentToolCall()?.context.isolated) {
					written = {
						previousVersion: version, bytesWritten: Buffer.byteLength(content, "utf8"),
						digest: createHash("sha256").update(content).digest("hex"),
					};
				}
				await replaceFile(file, content, stat ? Number(stat.mode & 0o777n) : undefined, check, beforeCommit);
			}
			for (const pending of resolving) pending.add(key);
			const next = (await inspect(file)).version;
			versions.set(key, next);
			return { type, version: next, written };
		} finally {
			writing.delete(key);
		}
	});
}
