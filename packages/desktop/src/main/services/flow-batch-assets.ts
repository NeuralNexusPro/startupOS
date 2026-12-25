import { constants, promises as fs, type BigIntStats } from 'node:fs';
import path from 'node:path';
import { compileFunction } from 'node:vm';
import { createHash } from 'node:crypto';
import type { AgentTool } from '@originos/pi-agent-adapter';
import { parse } from 'yaml';
import { z } from 'zod';

// Existing optional protocols, never Agent IDs. A different allowed tool is not a board entry.
const boardNames = { dispatch: 'submit_drawing_manifest', summary: 'summarize_model_collection' } as const;
const boardPath = 'runtime/board.cjs';
const config = z.object({
  runtimeModule: z.string().optional(), boardRuntimeModule: z.string().optional(),
  allowedTools: z.array(z.string()).nullish(), disabledTools: z.array(z.string()).nullish(),
});

function check(value: unknown): asserts value {
  if (!value) throw new Error('批量助手定义、工具或权限已失效');
}

// Worker owners may have Unicode names or dots. A collaboration ID would reject either.
export function validAgentDirectory(id: string) {
  return typeof id === 'string' && id.length > 0 && id.length <= 255
    && !/^[.\s]|[.\s]$|[\\/:*?"<>|\p{Cc}]/u.test(id);
}

function version(stat: BigIntStats) {
  check(stat.isFile() && stat.nlink === 1n);
  return [stat.dev, stat.ino, stat.ctimeNs, stat.size].join(':');
}

async function stamp(file: string, optional = false) {
  const stat = await fs.lstat(file, { bigint: true }).catch((error: NodeJS.ErrnoException) => {
    if (optional && error.code === 'ENOENT') return undefined;
    throw error;
  });
  if (!stat) return;
  check(await fs.realpath(file) === file);
  return version(stat);
}

async function text(file: string, expected: string) {
  check(constants.O_NOFOLLOW);
  const handle = await fs.open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = await handle.stat({ bigint: true });
    check(version(stat) === expected && stat.size <= 1024 * 1024);
    const content = await handle.readFile('utf8');
    check(version(await handle.stat({ bigint: true })) === expected);
    return content;
  } finally { await handle.close(); }
}

async function toolDefinition(dir: string) {
  const file = path.join(dir, 'Tool.md');
  const pin = await stamp(file, true);
  return { file, pin, markdown: pin ? await text(file, pin) : undefined };
}

/** Pin only the selected definition for this operation. No directory walk or installation-wide hash list. */
export async function flowAgent(root: string, agentId: string, role?: keyof typeof boardNames) {
  check(path.isAbsolute(root) && validAgentDirectory(agentId));
  const dir = path.join(root, 'agents', agentId);
  const agent = path.join(dir, 'Agent.md');
  const pins = new Map<string, string | undefined>([[agent, await stamp(agent)]]);
  const { file, pin, markdown } = await toolDefinition(dir);
  pins.set(file, pin);
  const header = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(markdown ?? '')?.[1];
  check(header !== undefined || !markdown?.startsWith('---'));
  const { runtimeModule, boardRuntimeModule, allowedTools, disabledTools } = config.parse(header ? parse(header) ?? {} : {});
  const allowed = new Set(allowedTools);
  const disabled = new Set(disabledTools);
  check(allowed.size === (allowedTools?.length ?? 0));
  if (runtimeModule !== undefined) {
    check(/^[\w.-]+(?:\/[\w.-]+)*$/.test(runtimeModule) && !runtimeModule.split('/').some(s => s === '.' || s === '..')
      && runtimeModule.toLowerCase() !== boardPath);
    const entry = path.join(dir, runtimeModule);
    pins.set(entry, await stamp(entry));
  }
  async function recheck() {
    await Promise.all([...pins].map(async ([name, expected]) => check(await stamp(name, !expected) === expected)));
  }
  async function verifyWorkspace(dataRoot: string, agentBaseDir: string) {
    check(path.isAbsolute(dataRoot) && dataRoot !== root && agentBaseDir === path.join(dataRoot, 'agents', agentId));
    await stamp(path.join(agentBaseDir, 'Agent.md'));
    // A revoked native declaration must not turn a completed native session into a plain file session.
    check((await toolDefinition(agentBaseDir)).markdown === markdown);
  }
  const name = role && boardRuntimeModule !== undefined ? boardNames[role] : undefined;
  if (name) {
    check(boardRuntimeModule === boardPath && runtimeModule && /^runtime\/[\w-]+\.cjs$/.test(runtimeModule)
      && allowed.has(name) && !disabled.has(name));
    const board = path.join(dir, boardPath);
    pins.set(board, await stamp(board));
  }

  async function loadBoard(active: () => void): Promise<AgentTool['execute']> {
    const board = path.join(dir, boardPath);
    const expected = pins.get(board);
    check(name && expected);
    const source = await text(board, expected);
    await recheck();
    active();
    // Run only the inspected bytes of this trusted CJS adapter. Reopening by pathname could load a
    // replacement or a stale require.cache entry. Both supported adapters need only the hash primitive.
    const module = { exports: {} as Record<string, unknown> };
    compileFunction(source, ['exports', 'module', 'require'], { filename: board })(
      module.exports, module, (id: string) => { check(id === 'node:crypto'); return { createHash }; },
    );
    const create = module.exports['createBoardTool'];
    check(typeof create === 'function');
    active();
    const tool: Pick<AgentTool, 'name' | 'execute'> = await create({ agentBaseDir: dir, dataRoot: root });
    check(tool?.name === name && typeof tool.execute === 'function');
    await recheck();
    active();
    return tool.execute.bind(tool);
  }
  return { name, allowed, disabled, runtimeModule, recheck, verifyWorkspace, loadBoard };
}
