import { createHash, randomUUID } from 'node:crypto';
import { constants, promises as fs, type BigIntStats } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';

import { readAgentCollaborationRunBinding } from '@originos/core/lib/features/agent-collaboration';
import { z } from 'zod';

import { canProtectCompletions, type DesktopProofStorage } from './collaboration-standalone-recovery';

import type {
  StandaloneBatchCandidate, StandaloneBatchHost, StandaloneBatchScope, StandaloneItemGrant, StandaloneItemHost,
  StandaloneItemScope,
} from '@originos/core/modules/collaboration-runtime/facade';

const maxDrawing = 32 * 1024 * 1024;
const maxMetadata = 1024 * 1024;
const maxInputs = 100;
const drawing = /\.(dwg|dxf|pdf)$/i;
const hash = (value: unknown): string => createHash('sha256').update(JSON.stringify(value)).digest('hex');

interface Options {
  root: string;
  definitionId: string;
  dispatchAgentId: string;
  itemAgentId: string;
  sessionTool?: string;
  confirmDirectory(directory: string): Promise<boolean>;
  storage: DesktopProofStorage;
}

function check(ok: unknown): asserts ok {
  if (!ok) { throw new Error('图纸来源无效或授权已失效'); }
}

function safeName(name: string): boolean {
  return name.trim() === name && !name.startsWith('.') && Buffer.byteLength(name) <= 255 &&
    !/[\\/:*?"<>|\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(name) && drawing.test(name);
}

const name = z.string().refine(safeName);
const bytes = z.number().int().positive().max(maxDrawing);
const digest = z.string().regex(/^[a-f0-9]{64}$/);
const prepared = z.object({
  data: z.object({
    batchId: z.string(),
    items: z.array(z.object({
      id: z.string(), originalName: name, fileName: name, bytes, sessionId: z.string(),
      sha256: z.string().regex(/^sha256:[a-f0-9]{64}$/),
    })).min(1).max(maxInputs),
  }),
});
const frozen = z.object({
  binding: digest, attempt: digest, ref: z.string().uuid(),
  rows: z.array(z.object({
    displayName: name, fileName: name,
    verified: z.object({ bytes, digest, version: digest }).optional(),
  })).min(1).max(maxInputs),
});
type Frozen = z.infer<typeof frozen>;
type Row = Frozen['rows'][number];

function source(message: string): { directory?: string; batchId?: string } {
  const inputs = [];
  for (const text of message.split(/\r?\n/)) {
    const line = text.trim();
    const batch = line.replace(/^(?:图纸)?批次(?:号|引用)?\s*[:：]?\s*/, '');
    if (batch.startsWith('bm-')) {
      check(/^bm-[a-f0-9]{24}$/.test(batch));
      inputs.push({ batchId: batch });
      continue;
    }
    const value = line.replace(/^(?:图纸目录|输入目录|目录|文件夹)\s*[:：]?\s*/, '').replace(/^["“](.*)["”]$/, '$1');
    if (!path.isAbsolute(value)) { continue; }
    check(!/^[/\\]{2}/.test(value) && !/[?*\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(value)
      && !value.split(/[\\/]/).includes('..'));
    inputs.push({ directory: path.resolve(value) });
  }
  check(inputs.length === 1);
  return inputs[0]!;
}

async function directoryVersion(directory: string): Promise<string> {
  const stat = await fs.lstat(directory, { bigint: true });
  check(stat.isDirectory() && await fs.realpath(directory) === directory);
  // Adding a file must not invalidate a previously frozen directory.
  return hash([stat.dev, stat.ino, stat.birthtimeNs].map(String));
}

interface Context {
  root: string;
  inputRoot: string;
  batchId?: string;
  file: string;
  binding: string;
  dispatchAgentId: string;
  itemAgentId: string;
  dispatchId: string;
  parentId: string;
}

async function context(options: Options, runId: string, signal: AbortSignal): Promise<Context> {
  signal.throwIfAborted();
  check(await canProtectCompletions(options.storage));
  const root = await fs.realpath(options.root);
  const binding = await readAgentCollaborationRunBinding(options.definitionId, runId, root);
  check(binding?.boardRequest);
  const { dispatchAgentId, itemAgentId, sessionTool } = options;
  const steps = binding.plan.levels.flat();
  const parent = steps.find(step => step.agentId === itemAgentId && step.execution?.mode === 'forEach');
  check(parent && parent.dependsOn.length === 1);
  const upstream = steps.find(step => step.deliveryId === parent.dependsOn[0]);
  check(upstream?.agentId === dispatchAgentId);
  const { directory, batchId } = source(binding.boardRequest.message);
  const requested = directory ?? path.join(root, 'agents', itemAgentId);
  const inputRoot = await fs.realpath(requested);
  check(inputRoot.normalize() === requested.normalize());
  if (directory) {
    const relative = path.relative(root, inputRoot);
    check(inputRoot !== path.parse(inputRoot).root && inputRoot !== homedir()
      && (relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)));
  }
  const identity = await directoryVersion(inputRoot);
  const id = hash(['desktop-batch-inputs-v1', root, 'default', options.definitionId, runId]);
  signal.throwIfAborted();
  return {
    root, inputRoot, batchId, dispatchAgentId, itemAgentId, file: path.join(root, '.collaboration-batch-inputs', id),
    binding: hash([id, binding.definitionVersion, binding.preparedAt, binding.boardRequest.requestId,
      binding.boardRequest.message, upstream.deliveryId, parent.deliveryId, inputRoot, identity,
      // V1 ciphertext and identity stay byte-for-byte compatible. A V2 grant cannot adopt a V1 manifest.
      ...(sessionTool ? ['agent-session-v1', dispatchAgentId, itemAgentId, sessionTool] : [])]),
    dispatchId: `${runId}:${upstream.deliveryId}`, parentId: `${runId}:${parent.deliveryId}`,
  };
}

function fileVersion(stat: BigIntStats): string {
  check(stat.isFile() && stat.nlink === 1n);
  return hash([stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].map(String));
}

async function versionAt(file: string): Promise<string> {
  const stat = await fs.lstat(file, { bigint: true });
  check(await fs.realpath(file) === file);
  return fileVersion(stat);
}

/** Inspect one opened inode. Keep only the first KiB of drawings, and bound metadata separately. */
async function inspect(file: string, signal: AbortSignal, metadata = false): Promise<{
  data: Buffer; verified: NonNullable<Row['verified']>;
}> {
  signal.throwIfAborted();
  const version = await versionAt(file);
  check(constants.O_NOFOLLOW);
  const handle = await fs.open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = await handle.stat({ bigint: true });
    const size = Number(stat.size);
    check(fileVersion(stat) === version && size > 0 && size <= (metadata ? maxMetadata : maxDrawing));
    const data = Buffer.alloc(metadata ? size : Math.min(size, 1024));
    const buffer = Buffer.alloc(Math.min(size, 128 * 1024));
    const sha = createHash('sha256');
    for (let offset = 0; offset < size;) {
      signal.throwIfAborted();
      const { bytesRead } = await handle.read(buffer, 0, Math.min(buffer.length, size - offset), offset);
      check(bytesRead);
      if (offset < data.length) { buffer.copy(data, offset, 0, bytesRead); }
      sha.update(buffer.subarray(0, bytesRead));
      offset += bytesRead;
    }
    check(fileVersion(await handle.stat({ bigint: true })) === version && await versionAt(file) === version);
    signal.throwIfAborted();
    return { data, verified: { bytes: size, digest: sha.digest('hex'), version } };
  } finally {
    await handle.close();
  }
}

async function verifyDrawing(ctx: Context, fileName: string, signal: AbortSignal): Promise<NonNullable<Row['verified']>> {
  const { data, verified } = await inspect(path.join(ctx.inputRoot, fileName), signal);
  const header = data.toString('latin1');
  const ext = path.extname(fileName).toLowerCase();
  check((ext === '.dwg' && /^AC10\d{2}/.test(header))
    || (ext === '.pdf' && header.startsWith('%PDF-'))
    || (ext === '.dxf' && (header.startsWith('AutoCAD Binary DXF') || /(?:^|\r?\n)\s*SECTION\s*\r?\n/.test(header))));
  return verified;
}

async function preparedRows(ctx: Context, signal: AbortSignal): Promise<Row[]> {
  const { root, batchId } = ctx;
  const file = path.join(root, 'agents', ctx.dispatchAgentId, 'viewer', 'batches', `${batchId}.json`);
  const { data } = await inspect(file, signal, true);
  const batch = prepared.parse(JSON.parse(data.toString())).data;
  check(batch.batchId === batchId);
  const rows: Row[] = [];
  for (const [index, item] of batch.items.entries()) {
    const { fileName, originalName, id } = item;
    const ext = path.extname(originalName).toLowerCase();
    check(id === String(index + 1).padStart(3, '0') && item.sessionId === `agent-${ctx.itemAgentId}-${batchId}-${id}`
      && fileName === `${batchId}-${id}-${item.sha256.slice(7, 19)}${ext}`);
    const verified = await verifyDrawing(ctx, fileName, signal);
    check(`sha256:${verified.digest}` === item.sha256 && verified.bytes === item.bytes);
    rows.push({ fileName, displayName: originalName, verified });
  }
  return rows;
}

async function directoryRows(ctx: Context, signal: AbortSignal): Promise<Row[]> {
  const names: string[] = [];
  for await (const file of await fs.opendir(ctx.inputRoot)) {
    signal.throwIfAborted();
    if (safeName(file.name)) { names.push(file.name); }
    check(names.length <= maxInputs);
  }
  const collator = new Intl.Collator('zh-CN', { numeric: true });
  names.sort((a, b) => collator.compare(a, b) || Buffer.compare(Buffer.from(a), Buffer.from(b)));
  const rows: Row[] = [];
  for (const fileName of names) {
    // The dispatch tool can only exclude an unreadable or invalid drawing. No path is returned.
    const verified = await verifyDrawing(ctx, fileName, signal).catch(() => { signal.throwIfAborted(); return undefined; });
    rows.push({ fileName, displayName: fileName, verified });
  }
  check(rows.some(row => row.verified));
  return rows;
}

async function load(ctx: Context, storage: DesktopProofStorage, signal: AbortSignal): Promise<Frozen | undefined> {
  try { await fs.lstat(ctx.file); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') { return; }
    throw error;
  }
  const { data } = await inspect(ctx.file, signal, true);
  const { result } = await storage.decryptStringAsync(data);
  const saved = frozen.parse(JSON.parse(result));
  check(saved.binding === ctx.binding);
  signal.throwIfAborted();
  return saved;
}

async function save(ctx: Context, storage: DesktopProofStorage, record: Frozen, signal: AbortSignal): Promise<void> {
  const sealed = await storage.encryptStringAsync(JSON.stringify(record));
  check(sealed.length > 0 && sealed.length <= maxMetadata);
  const folder = path.dirname(ctx.file);
  await fs.mkdir(folder, { mode: 0o700, recursive: true });
  await directoryVersion(folder);
  const temp = `${ctx.file}.${randomUUID()}.tmp`;
  try {
    await fs.writeFile(temp, sealed, { flag: 'wx', mode: 0o600, flush: true, signal });
    signal.throwIfAborted();
    await fs.link(temp, ctx.file);
  } finally {
    await fs.rm(temp, { force: true });
  }
}

function attemptKey(scope: StandaloneBatchScope): string {
  return hash([scope.userId, scope.runId, scope.workItemId, scope.assignedAgentId, scope.attemptId,
    scope.claimOperationId, scope.sessionId, scope.toolName, scope.toolCallId]);
}

/** Bind the ledger's opaque handle to the exact private mapping, including the original display name. */
function inputRef(ref: string, row: Row): string {
  const { fileName, displayName, verified } = row;
  const id = hash([ref, fileName, displayName, verified?.version, verified?.digest, verified?.bytes]);
  return id + path.extname(fileName).toLowerCase();
}

export function createLocalBatchInputs(options: Options): {
  authorizeBatch: StandaloneBatchHost['authorize'];
  authorizeItem: StandaloneItemHost['authorize'];
  displayName(scope: StandaloneItemScope, signal: AbortSignal): Promise<string>;
} {
  const { storage } = options;
  const pending = new Set<string>();

  const authorizeBatch: StandaloneBatchHost['authorize'] = async (scope, signal) => {
    if (scope.userId !== 'default' || scope.assignedAgentId !== options.dispatchAgentId) { return null; }
    try {
      const ctx = await context(options, scope.runId, signal);
      check(ctx.dispatchId === scope.workItemId);
      const attempt = attemptKey(scope);
      const saved = await load(ctx, storage, signal);
      check(!saved || saved.attempt === attempt);
      // A lost record must never recreate the handle already pinned by the ledger.
      const ref = saved?.ref ?? randomUUID();
      let first: Promise<Row[]> | undefined;
      async function freeze(listSignal: AbortSignal): Promise<Row[]> {
        check(!pending.has(ctx.file));
        pending.add(ctx.file);
        try {
          listSignal.throwIfAborted();
          check(!await load(ctx, storage, listSignal));
          if (!ctx.batchId) { check(await options.confirmDirectory(ctx.inputRoot) === true); }
          check((await context(options, scope.runId, listSignal)).binding === ctx.binding);
          const rows = ctx.batchId ? await preparedRows(ctx, listSignal) : await directoryRows(ctx, listSignal);
          check((await context(options, scope.runId, listSignal)).binding === ctx.binding);
          await save(ctx, storage, { binding: ctx.binding, attempt, ref, rows }, listSignal);
          return rows;
        } finally {
          pending.delete(ctx.file);
        }
      }
      return {
        scope, input: { kind: ctx.batchId ? 'attachment' : 'directory', ref }, batchId: ctx.batchId ?? `local-${ref}`,
        async listInputs(listSignal): Promise<StandaloneBatchCandidate[]> {
          const active = AbortSignal.any([signal, listSignal]);
          active.throwIfAborted();
          try {
            const rows = saved?.rows ?? await (first ??= freeze(active));
            active.throwIfAborted();
            return rows.map(row => ({
              displayName: row.displayName, inputRef: inputRef(ref, row),
              ...(row.verified && { digest: row.verified.digest }),
            }));
          } catch {
            active.throwIfAborted();
            throw new Error('未获准读取本批图纸');
          }
        },
      };
    } catch { signal.throwIfAborted(); return null; }
  };

  async function resolveItem(scope: StandaloneItemScope, signal: AbortSignal): Promise<{
    displayName: string; grant: StandaloneItemGrant;
  }> {
    check(scope.userId === 'default' && scope.definitionId === options.definitionId && scope.assignedAgentId === options.itemAgentId);
    const ctx = await context(options, scope.runId, signal);
    const saved = await load(ctx, storage, signal);
    check(saved && ctx.parentId === scope.workItemId && scope.input.ref === saved.ref
      && scope.input.kind === (ctx.batchId ? 'attachment' : 'directory') && scope.batchId === (ctx.batchId ?? `local-${saved.ref}`));
    const row = saved.rows.find(item => inputRef(saved.ref, item) === scope.inputRef);
    check(row?.verified && row.verified.digest === scope.digest
      && scope.sourceKey === hash([scope.input.kind, saved.ref, scope.inputRef])
      && scope.itemId === `item-${hash([scope.runId, scope.workItemId, scope.manifestDigest, scope.sourceKey])}`);
    // Core streams and hashes the bytes before use. Under the ledger lock only recheck file identity.
    check(await versionAt(path.join(ctx.inputRoot, row.fileName)) === row.verified.version);
    signal.throwIfAborted();
    return {
      displayName: row.displayName,
      grant: { scope, inputRoot: ctx.inputRoot, relativePath: row.fileName, inputBytes: row.verified.bytes },
    };
  }

  const authorizeItem: StandaloneItemHost['authorize'] = async (scope, _purpose, signal) => {
    try { return (await resolveItem(scope, signal)).grant; }
    catch { signal.throwIfAborted(); return null; }
  };

  async function displayName(scope: StandaloneItemScope, signal: AbortSignal): Promise<string> {
    try { return (await resolveItem(scope, signal)).displayName; }
    catch { signal.throwIfAborted(); throw new Error('未获准读取该图纸名称'); }
  }

  return { authorizeBatch, authorizeItem, displayName };
}
