/**
 * 文件系统工具
 * 提供基础的文件操作功能，参考 Claude Code FileReadTool/FileWriteTool/FileEditTool 实现
 */

import type { Static } from "@sinclair/typebox";
import { Type } from "@sinclair/typebox";
import type { AgentToolResult, AgentToolUpdateCallback } from "@originos/pi-agent-adapter";
import type { ToolRegistration } from "../types";
import { promises as fs } from "fs";
import { changeManagedFile, FileVersionConflict, readManagedPath } from "./managed-file";
import { isPrivateBoardInput } from "./managed-board-inputs";
import path from "path";
import { joinToolDisplayPath, normalizeToolDisplayPath, resolveToolPath } from "./path-utils";

function checkAbort(signal?: AbortSignal): void {
	if (signal?.aborted) {
		throw new DOMException("Tool execution was aborted", "AbortError");
	}
}

// ============================================================================
// 工具执行辅助
// ============================================================================

interface ToolExecutionContext {
	toolCallId: string;
	toolName: string;
	signal?: AbortSignal;
	onUpdate?: AgentToolUpdateCallback<unknown>;
}

function createToolContext(
	toolCallId: string,
	toolName: string,
	signal?: AbortSignal,
	onUpdate?: AgentToolUpdateCallback<unknown>
): ToolExecutionContext {
	return { toolCallId, toolName, signal, onUpdate };
}

function sendProgress(ctx: ToolExecutionContext, message: string, progress?: number): void {
	if (!ctx.onUpdate || ctx.signal?.aborted) return;
	ctx.onUpdate({
		content: [{ type: "text" as const, text: message }],
		details: { status: "in_progress", message, progress, timestamp: Date.now() },
	});
}

function fileError(error: unknown, filePath: string): AgentToolResult<unknown> {
	const details = {
		success: false,
		error: error instanceof Error ? error.message : String(error),
		...(error instanceof FileVersionConflict && { code: error.code }),
		filePath: normalizeToolDisplayPath(filePath),
	};
	return { details, content: [{ type: "text", text: JSON.stringify(details) }] };
}

/**
 * 给文件内容添加行号（参考 Claude Code addLineNumbers）
 */
function addLineNumbers(content: string, startLine = 1): string {
	const lines = content.split("\n");
	const width = String(startLine + lines.length - 1).length;
	return lines
		.map((line, i) => `${String(startLine + i).padStart(width, " ")}\t${line}`)
		.join("\n");
}

// ============================================================================
// 文件内容校验
// 提交前校验，失败时保留原文件。
// ============================================================================

interface ValidationResult {
	valid: boolean;
	error?: string;
}

function validateFileContent(filePath: string, content: string): ValidationResult {
	const ext = path.extname(filePath).toLowerCase();

	switch (ext) {
		case ".json":
			try {
				JSON.parse(content);
				return { valid: true };
			} catch (e) {
				return { valid: false, error: `JSON 格式无效: ${(e as Error).message}` };
			}

		case ".md":
			// Markdown 校验：检查是否包含常见的格式问题
			// 1. 检查未闭合的代码块
			const codeBlockCount = (content.match(/```/g) || []).length;
			if (codeBlockCount % 2 !== 0) {
				return { valid: false, error: "Markdown 存在未闭合的代码块（``` 数量应为偶数）" };
			}
			return { valid: true };

		case ".yml":
		case ".yaml":
			// YAML 基础校验：检查缩进是否混合了 tab 和空格
			const hasTab = /^\t/m.test(content);
			const hasIndent = /^ {1,}/m.test(content);
			if (hasTab && hasIndent) {
				return { valid: false, error: "YAML 缩进混用了 tab 和空格" };
			}
			return { valid: true };

		case ".js":
		case ".ts":
		case ".jsx":
		case ".tsx":
			// JS/TS 基础校验：检查大括号是否匹配（简单启发式）
			const openBraces = (content.match(/{/g) || []).length;
			const closeBraces = (content.match(/}/g) || []).length;
			if (openBraces !== closeBraces) {
				return { valid: false, error: `JS/TS 大括号不匹配: { ${openBraces} 个, } ${closeBraces} 个` };
			}
			return { valid: true };

		default:
			// 未知类型，不做校验
			return { valid: true };
	}
}

// ============================================================================
// 工具: 读取文件
// 参考 Claude Code FileReadTool — 支持 offset/limit 分段读取大文件
// ============================================================================

const ReadFileParamsSchema = Type.Object({
	filePath: Type.String({ minLength: 1, description: "文件路径，相对于工作目录（system prompt 中已告知）。不要拼接 `data/projects/...` 等绝对路径，直接写相对路径如 `output/report.md`。" }),
	offset: Type.Optional(Type.Number({ description: "从第几行开始读取（1-based），用于读取大文件的特定部分" })),
	limit: Type.Optional(Type.Number({ description: "最多读取多少行，与 offset 配合使用" })),
});

const ReadFileTool: ToolRegistration = {
	name: "read_file",
	label: "读取文件",
	description: "读取指定文件的内容。支持 offset/limit 参数分段读取大文件。返回带行号的内容，便于后续 edit_file 精确定位。",
	parameters: ReadFileParamsSchema,
	category: "file",
	enabled: true,
	async execute(
		toolCallId: string,
		params: Static<typeof ReadFileParamsSchema>,
		signal?: AbortSignal,
		onUpdate?: AgentToolUpdateCallback<unknown>
	): Promise<AgentToolResult<unknown>> {
		const ctx = createToolContext(toolCallId, "read_file", signal, onUpdate);

		try {
			checkAbort(ctx.signal);

			const target = resolveToolPath(params.filePath);
			const { displayPath } = target;
			sendProgress(ctx, `正在读取文件: ${displayPath}`, 0.3);
			const { content: rawContent, version } = await readManagedPath(target, signal, file => fs.readFile(file, "utf8"));
			const allLines = rawContent.split("\n");
			const totalLines = allLines.length;

			// 处理 offset/limit 分段读取
			let content: string;
			let startLine: number;
			let isPartialView = false;

			if (params.offset !== undefined || params.limit !== undefined) {
				const offset = Math.max(1, params.offset ?? 1);
				const limit = params.limit ?? 2000;
				const startIdx = offset - 1; // 转为 0-based
				const endIdx = Math.min(startIdx + limit, totalLines);
				const selectedLines = allLines.slice(startIdx, endIdx);
				content = addLineNumbers(selectedLines.join("\n"), offset);
				startLine = offset;
				isPartialView = endIdx < totalLines || startIdx > 0;
			} else {
				content = addLineNumbers(rawContent);
				startLine = 1;
			}

			checkAbort(ctx.signal);
			sendProgress(ctx, `文件读取完成`, 1);

			const result = {
				success: true,
				filePath: displayPath,
				version,
				content,
				totalLines,
				startLine,
				isPartialView,
				...(isPartialView && {
					note: `显示第 ${startLine} 行起的内容，共 ${totalLines} 行。使用 offset/limit 参数读取其他部分。`,
				}),
			};

			return {
				details: result,
				content: [{ type: "text" as const, text: JSON.stringify(result) }],
			};
		} catch (error) {
			return fileError(error, params.filePath);
		}
	},
};

// ============================================================================
// 工具: 写入文件
// 参考 Claude Code FileWriteTool — 区分 create/update，返回操作类型
// ============================================================================

const expectedVersion = Type.Optional(Type.String({ description: "可传入 read_file 返回的版本。版本冲突时请先重新读取文件。" }));

const WriteFileParamsSchema = Type.Object({
	expectedVersion,
	filePath: Type.String({ minLength: 1, description: "文件路径，相对于工作目录。不要拼接绝对路径。不存在的目录会自动创建。" }),
	content: Type.String({ description: "要写入的完整内容。注意：会完整覆盖原文件，如需追加请先 read_file 再 write_file。" }),
});

const WriteFileTool: ToolRegistration = {
	name: "write_file",
	label: "写入文件",
	description: "将内容写入指定文件（完整覆盖）。如果文件不存在则创建，如果已存在则更新。目录不存在时自动创建。返回操作类型（create/update）。",
	parameters: WriteFileParamsSchema,
	category: "file",
	enabled: true,
	async execute(
		toolCallId: string,
		params: Static<typeof WriteFileParamsSchema>,
		signal?: AbortSignal,
		onUpdate?: AgentToolUpdateCallback<unknown>
	): Promise<AgentToolResult<unknown>> {
		const ctx = createToolContext(toolCallId, "write_file", signal, onUpdate);

		try {
			checkAbort(ctx.signal);

			const target = resolveToolPath(params.filePath);
			const { displayPath } = target;
			const bytesWritten = Buffer.byteLength(params.content, "utf8");
			const { type: operationType, version, written } = await changeManagedFile(target, signal, params.expectedVersion, ({ exists }) => {
				const validation = validateFileContent(params.filePath, params.content);
				if (!validation.valid) throw new Error(`文件写入校验失败: ${validation.error}`);
				sendProgress(ctx, `${exists ? "更新" : "创建"}文件: ${displayPath}`, 0.6);
				return params.content;
			});
			sendProgress(ctx, `文件${operationType === "create" ? "创建" : "更新"}完成 (${bytesWritten} bytes)`, 1);

			const result = {
				success: true,
				type: operationType,
				version,
				filePath: displayPath,
				bytesWritten,
				message: operationType === "create"
					? `文件已创建: ${displayPath}`
					: `文件已更新: ${displayPath}`,
			};

			return {
				details: written ? { ...result, ...written } : result,
				content: [{ type: "text" as const, text: JSON.stringify(result) }],
			};
		} catch (error) {
			return fileError(error, params.filePath);
		}
	},
};

// ============================================================================
// 工具: 编辑文件
// 参考 Claude Code FileEditTool — 查找替换，多匹配时要求明确 replaceAll
// ============================================================================

const EditFileParamsSchema = Type.Object({
	expectedVersion,
	filePath: Type.String({ minLength: 1, description: "文件路径，相对于工作目录。不要拼接绝对路径。" }),
	oldString: Type.String({ minLength: 1, description: "要查找的字符串，必须是文件内唯一存在的子串。如果有多处相同内容，需提供更多上下文或设置 replaceAll=true。" }),
	newString: Type.String({ description: "替换后的字符串。可以为空字符串（表示删除 oldString）。" }),
	replaceAll: Type.Optional(Type.Boolean({ description: "是否替换所有匹配项，默认 false（只替换第一处且要求唯一）" })),
});

const EditFileTool: ToolRegistration = {
	name: "edit_file",
	label: "编辑文件",
	description: "通过查找替换来编辑文件内容。查找 oldString 并替换为 newString。如果有多个匹配项但 replaceAll=false，工具会报错要求提供更多上下文或设置 replaceAll=true。适合对已有文件做局部修改，避免全量重写。",
	parameters: EditFileParamsSchema,
	category: "file",
	enabled: true,
	async execute(
		toolCallId: string,
		params: Static<typeof EditFileParamsSchema>,
		signal?: AbortSignal,
		onUpdate?: AgentToolUpdateCallback<unknown>
	): Promise<AgentToolResult<unknown>> {
		const ctx = createToolContext(toolCallId, "edit_file", signal, onUpdate);

		try {
			checkAbort(ctx.signal);

			if (params.oldString === params.newString) {
				throw new Error("No changes to make: oldString and newString are exactly the same");
			}

			const target = resolveToolPath(params.filePath);
			const { displayPath } = target;
			let replacementCount = 0;
			let originalLength = 0;
			let newLength = 0;
			const { version, written } = await changeManagedFile(target, signal, params.expectedVersion, async ({ exists, read }) => {
				if (!exists) throw new Error(`File not found: ${displayPath}`);
				sendProgress(ctx, `读取文件: ${displayPath}`, 0.2);
				const originalContent = await read();
				checkAbort(ctx.signal);
				sendProgress(ctx, `查找匹配内容...`, 0.4);

				if (!originalContent.includes(params.oldString)) {
					const preview = params.oldString.length > 100
						? params.oldString.substring(0, 100) + '...'
						: params.oldString;
					throw new Error(`String to replace not found in file.\nString: ${preview}`);
				}

				const matches = originalContent.split(params.oldString).length - 1;

				// 多个匹配但未设置 replaceAll — 报错要求明确（参考 Claude Code 行为）
				if (matches > 1 && !params.replaceAll) {
					const preview = params.oldString.length > 100
						? params.oldString.substring(0, 100) + '...'
						: params.oldString;
					throw new Error(
						`Found ${matches} matches of the string to replace, but replaceAll is false. ` +
						`To replace all occurrences, set replaceAll to true. ` +
						`To replace only one occurrence, please provide more context to uniquely identify the instance.\n` +
						`String: ${preview}`
					);
				}

				checkAbort(ctx.signal);

				let newContent: string;

				if (params.replaceAll) {
					newContent = originalContent.split(params.oldString).join(params.newString);
					replacementCount = matches;
				} else {
					const index = originalContent.indexOf(params.oldString);
					newContent =
						originalContent.substring(0, index) +
						params.newString +
						originalContent.substring(index + params.oldString.length);
					replacementCount = 1;
				}

				if (originalContent === newContent) {
					throw new Error("No changes made after replacement");
				}

				checkAbort(ctx.signal);
				sendProgress(ctx, `写入修改后的内容...`, 0.7);

				const validation = validateFileContent(params.filePath, newContent);
				if (!validation.valid) throw new Error(`文件编辑校验失败: ${validation.error}`);
				originalLength = originalContent.length;
				newLength = newContent.length;
				return newContent;
			});

			sendProgress(ctx, `文件编辑完成 (${replacementCount} 处替换)`, 1);

			const result = {
				success: true,
				filePath: displayPath,
				replacementCount,
				version,
				originalLength,
				newLength,
				message: params.replaceAll
					? `已替换所有 ${replacementCount} 处匹配内容`
					: `已替换 1 处匹配内容`,
			};

			return {
				details: written ? { ...result, ...written } : result,
				content: [{ type: "text" as const, text: JSON.stringify(result) }],
			};
		} catch (error) {
			return fileError(error, params.filePath);
		}
	},
};

// ============================================================================
// 工具: 列出文件
// 支持 recursive 递归列出子目录
// ============================================================================

const ListFilesParamsSchema = Type.Object({
	directory: Type.Optional(Type.String({ default: "." })),
	recursive: Type.Optional(Type.Boolean({ description: "是否递归列出子目录，默认 false" })),
});

const ListFilesTool: ToolRegistration = {
	name: "list_files",
	label: "列出文件",
	description: "列出指定目录中的文件和子目录。设置 recursive=true 可递归列出所有子目录内容。",
	parameters: ListFilesParamsSchema,
	category: "file",
	enabled: true,
	async execute(
		toolCallId: string,
		params: Static<typeof ListFilesParamsSchema>,
		signal?: AbortSignal,
		onUpdate?: AgentToolUpdateCallback<unknown>
	): Promise<AgentToolResult<unknown>> {
		const ctx = createToolContext(toolCallId, "list_files", signal, onUpdate);

		try {
			checkAbort(ctx.signal);

			const dirPath = params.directory || ".";
			const target = resolveToolPath(dirPath);
			const { boundary, displayPath } = target;

			sendProgress(ctx, `扫描目录: ${displayPath}`, 0.3);

			// 递归列目录时通过 realpath 检查每个 entry，防止 symlink 指向 boundary 外。
			let realBoundary: string;
			try {
				realBoundary = await fs.realpath(boundary);
			} catch {
				realBoundary = boundary;
			}

			async function readDirRecursive(dir: string, base: string): Promise<Array<{ name: string; path: string; type: string }>> {
				const entries = await fs.readdir(dir, { withFileTypes: true });
				const items: Array<{ name: string; path: string; type: string }> = [];
				for (const entry of entries) {
					checkAbort(signal);
					const entryAbs = path.join(dir, entry.name);
					let realEntry: string;
					try {
						realEntry = await fs.realpath(entryAbs);
					} catch {
						continue; // 损坏的 symlink 或权限不足，跳过
					}
					if (realEntry !== realBoundary && !realEntry.startsWith(realBoundary + path.sep)) {
						continue; // entry 通过 symlink 越界，跳过
					}
					if (await isPrivateBoardInput(realEntry) || (entryAbs !== realEntry && await isPrivateBoardInput(entryAbs))) continue;
					const relativePath = joinToolDisplayPath(base, entry.name);
					const type = entry.isDirectory() ? "directory" : "file";
					items.push({ name: entry.name, path: relativePath, type });
					if (entry.isDirectory() && params.recursive) {
						const children = await readDirRecursive(entryAbs, relativePath);
						items.push(...children);
					}
				}
				return items;
			}

			const { content: files, version } = await readManagedPath(target, signal, dir => readDirRecursive(dir, ""));

			checkAbort(ctx.signal);
			sendProgress(ctx, `找到 ${files.length} 个项目`, 1);

			const result = {
				success: true,
				directory: displayPath,
				version,
				files,
				count: files.length,
			};

			return {
				details: result,
				content: [{ type: "text" as const, text: JSON.stringify(result) }],
			};
		} catch (error) {
			const errorResult = {
				success: false,
				error: error instanceof Error ? error.message : String(error),
				...(error instanceof FileVersionConflict && { code: error.code }),
				directory: normalizeToolDisplayPath(params.directory || "."),
			};
			return {
				details: errorResult,
				content: [{
					type: "text" as const,
					text: JSON.stringify(errorResult),
				}],
			};
		}
	},
};

// ============================================================================
// 工具: 删除文件
// ============================================================================

const DeleteFileParamsSchema = Type.Object({
	expectedVersion,
	filePath: Type.String({ minLength: 1, description: "文件或目录路径，相对于工作目录。注意：目录会被递归删除，操作不可逆。" }),
});

const DeleteFileTool: ToolRegistration = {
	name: "delete_file",
	label: "删除文件",
	description: "删除指定的文件或目录（目录会递归删除，不可逆）。返回 JSON：{ success, message }；失败时 { success: false, error }。",
	parameters: DeleteFileParamsSchema,
	category: "file",
	enabled: true,
	async execute(
		toolCallId: string,
		params: Static<typeof DeleteFileParamsSchema>,
		signal?: AbortSignal,
		onUpdate?: AgentToolUpdateCallback<unknown>
	): Promise<AgentToolResult<unknown>> {
		const ctx = createToolContext(toolCallId, "delete_file", signal, onUpdate);

		try {
			checkAbort(ctx.signal);

			const target = resolveToolPath(params.filePath);
			const { displayPath } = target;
			sendProgress(ctx, `删除文件: ${displayPath}`, 0.5);
			const { type, version } = await changeManagedFile(target, signal, params.expectedVersion, "delete");
			sendProgress(ctx, `删除完成: ${displayPath}`, 1);

			const result = {
				success: true,
				filePath: displayPath,
				version,
				type,
				message: `已删除: ${displayPath}`,
			};

			return {
				details: result,
				content: [{ type: "text" as const, text: JSON.stringify(result) }],
			};
		} catch (error) {
			return fileError(error, params.filePath);
		}
	},
};

// ============================================================================
// 导出所有文件工具
// ============================================================================

export const fileTools: ToolRegistration[] = [
	ReadFileTool,
	WriteFileTool,
	EditFileTool,
	ListFilesTool,
	DeleteFileTool,
];
