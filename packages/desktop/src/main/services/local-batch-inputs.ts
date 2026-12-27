import { createHash, randomUUID } from 'node:crypto';
import { promises as fs, type BigIntStats } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';

import { z } from 'zod';

import {
  boardAttachmentFileName, getAgentCollaborationRunDirectory, openBoardWorkerInputs, type BoardAttachment,
} from '@originos/core/lib/features/agent-collaboration';
import { readVerifiedFileChunks, statCanonicalFile } from '@originos/core/lib/storage';
import { canProtectCompletions, type DesktopProofStorage } from './collaboration-standalone-recovery';
import {
  createFlowBatchReader, resolveFlowBatchSource, type FlowBatchDirectoryInfo, type FlowBatchInputOptions,
} from './local-batch-inputs-flow';

import type {
  StandaloneBatchCandidate, StandaloneBatchHost, StandaloneBatchReceipt, StandaloneBatchScope,
  StandaloneItemAccess, StandaloneItemGrant, StandaloneItemScope,
} from '@originos/core/modules/collaboration-runtime/facade';

export type { FlowBatchDirectoryInfo, FlowBatchInputOptions } from './local-batch-inputs-flow';

const maxFileBytes = 32 * 1024 * 1024;
const maxMetadata = 1024 * 1024;
const maxInputs = 100;
const maxDepth = 1;
const maxEntries = 1000;
const drawing = /\.(dwg|dxf|pdf)$/i;
const extensions: readonly string[] = Object.freeze(['.txt', '.md', '.markdown', '.csv', '.tsv', '.json', '.jsonl',
  '.dwg', '.dxf', '.pdf']);
const hash = (value: unknown): string => createHash('sha256').update(JSON.stringify(value)).digest('hex');

function check(ok: unknown): asserts ok {
  if (!ok) { throw new Error('输入来源无效或授权已失效'); }
}

function safePart(name: string): boolean {
  return !!name && name.trim() === name && !name.startsWith('.') && Buffer.byteLength(name) <= 255 &&
    !/[\\/:*?"<>|\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(name);
}

function safeName(name: string): boolean {
  return safePart(name) && drawing.test(name);
}

function publicPart(name: string): boolean {
  const normalized = name.normalize('NFKC');
  return safePart(name) && safePart(normalized) && !normalized.endsWith('.')
    && (path.sep !== '\\' || !/^(?:con|prn|aux|nul|conin\$|conout\$|com\d|lpt\d) *(?:\.|$)/i.test(normalized))
    && !/(?:password|passwd|credential|secret|token|api[-_ ]?key|private[-_ ]?key|id_(?:rsa|ed25519|ecdsa)|密码|口令|私钥|密钥|凭据|令牌)/i.test(normalized)
    && !/(?:^|[._ -])(?:env|auth|cookies?|keychain|config|settings|pem|key|p12|pfx|kubeconfig|ssh)(?:[._ -]|$)/i.test(normalized)
    && !/\.(?:sh|bash|zsh|command|bat|cmd|ps1|exe|dll|com|js|mjs|cjs|vbs|py|app|lnk|url)(?:\.|$)/i.test(normalized);
}

function flowFileName(value: string): boolean {
  const parts = value.split('/');
  return parts.length <= maxDepth + 1 && parts.every(publicPart) && extensions.includes(path.extname(value).toLowerCase());
}

const name = z.string().refine(safeName);
const bytes = z.number().int().positive().max(maxFileBytes);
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
const frozenRow = z.object({
  displayName: name, fileName: name,
  verified: z.object({ bytes, digest, version: digest }),
});
const frozen = z.object({
  binding: digest, attempt: digest, ref: z.string().uuid(),
  rows: z.array(frozenRow).min(1).max(maxInputs),
});
const flowRow = frozenRow.extend({
  displayName: z.string().refine(publicPart), fileName: z.string().refine(flowFileName),
});
const flowFrozen = frozen.extend({
  rows: z.array(flowRow.refine(row => row.displayName === path.posix.basename(row.fileName))).min(1).max(maxInputs),
});
const boardFrozen = frozen.extend({
  rows: z.array(flowRow).min(1).max(maxInputs),
});
type Frozen = z.infer<typeof frozen>;
type Row = Frozen['rows'][number];

function source(message: string, attachments?: readonly BoardAttachment[]): {
  directory?: string; batchId?: string; attachments?: readonly BoardAttachment[];
} {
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
    // On Windows even \folder is absolute. Require an explicit local drive before resolve can supply one.
    if (path.sep === '\\') check(/^[a-z]:[\\/]/i.test(value));
    check(!/^[/\\]{2}/.test(value) && !/[?*\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(value)
      && !value.split(/[\\/]/).includes('..'));
    const directory = path.resolve(value.replace(/^[a-z]:/, drive => drive.toUpperCase()));
    const { root } = path.parse(directory);
    check(directory !== root && directory.slice(root.length).split(path.sep).every(publicPart));
    inputs.push({ directory });
  }
  if (attachments) {
    check(!inputs.length && attachments.length > 0 && attachments.length <= maxInputs);
    return { attachments };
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
  kind: 'attachment' | 'directory';
  attachments?: readonly BoardAttachment[];
  batchId?: string;
  file: string;
  binding: string;
  dispatchAgentId: string;
  itemAgentId: string;
  dispatchId: string;
  info: FlowBatchDirectoryInfo;
  attempt: string;
  ref?: string;
}

type InputOptions = FlowBatchInputOptions & { readFlow: ReturnType<typeof createFlowBatchReader> };
type Purpose = Parameters<StandaloneItemAccess['authorize']>[1];
type PathContext = { pathBatch: [artifactRoot: string, template: string, receipt: StandaloneBatchReceipt] };

async function context(
  options: InputOptions, scope: StandaloneBatchScope | StandaloneItemScope, signal: AbortSignal, purpose?: Purpose,
): Promise<Context | PathContext> {
  const { runId } = scope;
  check(scope.userId === 'default');
  signal.throwIfAborted();
  check(await canProtectCompletions(options.storage));
  const root = await fs.realpath(options.root);
  check(root === options.root);
  const { binding, message, itemAgentIds, dispatchScope, dispatchDeliveryId, multipleSources, receipt, template } =
    await resolveFlowBatchSource(root, options, scope, purpose);
  const { scope: { definitionId }, definitionVersion } = binding;
  const { assignedAgentId: dispatchAgentId, workItemId: dispatchId } = dispatchScope;
  const itemAgentId = itemAgentIds[0]!;
  check(safePart(dispatchAgentId) && itemAgentIds.every(safePart));
  if (template) {
    check(receipt);
    const artifactRoot = path.join(getAgentCollaborationRunDirectory(definitionId, runId, root), 'artifacts');
    return { pathBatch: [artifactRoot, template, receipt] };
  }
  const { directory, batchId, attachments } = source(message, binding.boardRequest?.attachments);
  // A previously staged attachment names one specific receiving Agent in each session ID.
  if (batchId) check(itemAgentIds.length === 1);
  if (directory) {
    const relative = path.relative(directory, root);
    check(relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative));
  }
  const inputRoot = attachments
    ? path.join(getAgentCollaborationRunDirectory(definitionId, runId, root), 'inputs')
    : await locate(root, directory, itemAgentId);
  const identity = await directoryVersion(inputRoot);
  const info: FlowBatchDirectoryInfo = {
    definitionId, definitionVersion, runId, dispatchAgentId, dispatchDeliveryId, itemAgentIds,
    extensions, maxDepth, maxEntries, maxInputs, maxFileBytes,
  };
  const id = hash(['desktop-batch-inputs-v1', root, 'default', definitionId, runId]);
  const oldFile = path.join(root, '.collaboration-batch-inputs', id);
  // Use the original slot to fence legacy records. Separate independent dispatchers by work item.
  if (multipleSources) check(!await exists(oldFile));
  const file = multipleSources ? path.join(path.dirname(oldFile), hash([id, dispatchId])) : oldFile;
  signal.throwIfAborted();
  return {
    root, inputRoot, kind: directory ? 'directory' : 'attachment', attachments, batchId,
    dispatchAgentId, itemAgentId, dispatchId, file,
    binding: hash(['desktop-flow-inputs-v1', id, binding, dispatchId, dispatchScope.toolName, options.sessionTool,
      inputRoot, identity, info]),
    info, attempt: attemptKey(dispatchScope), ref: receipt?.source.input.ref,
  };
}

async function locate(root: string, directory: string | undefined, itemAgentId: string) {
  const requested = directory ?? path.join(root, 'agents', itemAgentId);
  const inputRoot = await fs.realpath(requested);
  check(inputRoot.normalize() === requested.normalize());
  if (directory) {
    const relative = path.relative(root, inputRoot);
    check(inputRoot !== path.parse(inputRoot).root && path.relative(homedir(), inputRoot) !== ''
      && (relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)));
  }
  return inputRoot;
}

function fileVersion(stat: BigIntStats): string {
  check(stat.isFile() && stat.nlink === 1n && (stat.mode & 0o111n) === 0n);
  return hash([stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].map(String));
}

async function versionAt(file: string): Promise<string> {
  return fileVersion(await statCanonicalFile(file));
}

/** Inspect one opened inode. Keep only the first KiB of inputs, and bound metadata separately. */
async function inspect(file: string, signal: AbortSignal, metadata = false): Promise<{
  data: Buffer; verified: Row['verified'];
}> {
  signal.throwIfAborted();
  const stat = await statCanonicalFile(file);
  const version = fileVersion(stat);
  const size = Number(stat.size);
  check(size > 0 && size <= (metadata ? maxMetadata : maxFileBytes));
  const data = Buffer.alloc(metadata ? size : Math.min(size, 1024));
  const sha = createHash('sha256');
  const text = !metadata && !drawing.test(file) ? new TextDecoder('utf-8', { fatal: true }) : undefined;
  let tail = '';
  let offset = 0;
  for await (const chunk of readVerifiedFileChunks(file, stat, signal)) {
    if (offset < data.length) chunk.copy(data, offset);
    if (text) {
      const value = tail + text.decode(chunk, { stream: offset + chunk.length < size });
      check(!/[\x00-\x08\x0b\x0e-\x1f]/.test(value) && !value.startsWith('#!')
        && !/-----BEGIN [A-Z ]*PRIVATE KEY-----|(?:password|passwd|api[_-]?key|access[_-]?key|token|secret|authorization|密码|密钥|令牌)["']?\s*[:=]/i.test(value));
      tail = value.slice(-128);
    }
    sha.update(chunk);
    offset += chunk.length;
  }
  return { data, verified: { bytes: size, digest: sha.digest('hex'), version } };
}

async function verifyInput(ctx: Context, fileName: string, signal: AbortSignal): Promise<Row['verified']> {
  const { data, verified } = await inspect(path.join(ctx.inputRoot, fileName), signal);
  if (!ctx.batchId && !drawing.test(fileName)) return verified;
  const header = data.toString('latin1');
  const ext = path.extname(fileName).toLowerCase();
  check((ext === '.dwg' && /^AC10\d{2}/.test(header))
    || (ext === '.pdf' && header.startsWith('%PDF-'))
    || (ext === '.dxf' && (header.startsWith('AutoCAD Binary DXF') || /(?:^|\r?\n)\s*SECTION\s*\r?\n/.test(header))));
  return verified;
}

async function boardRows(ctx: Context, attachments: readonly BoardAttachment[], signal: AbortSignal): Promise<Row[]> {
  const rows: Row[] = [];
  for (const receipt of attachments) {
    const fileName = boardAttachmentFileName(receipt);
    const ext = path.extname(receipt.name).toLowerCase();
    check(publicPart(receipt.name) && extensions.includes(ext) && publicPart(fileName)
      && path.extname(fileName).toLowerCase() === ext);
    const verified = await verifyInput(ctx, fileName, signal);
    check(verified.bytes === receipt.size && verified.digest === receipt.sha256);
    rows.push({ fileName, displayName: receipt.name, verified });
  }
  // Recheck Core's original file identities after inspection. Even an identical copy made while
  // the dispatcher waited for its tool call must not become the new authorized version.
  const { definitionId, runId, dispatchDeliveryId } = ctx.info;
  signal.throwIfAborted();
  await openBoardWorkerInputs(definitionId, runId, dispatchDeliveryId, ctx.root);
  return rows;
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
    check(publicPart(originalName));
    const verified = await verifyInput(ctx, fileName, signal);
    check(`sha256:${verified.digest}` === item.sha256 && verified.bytes === item.bytes);
    rows.push({ fileName, displayName: originalName, verified });
  }
  return rows;
}

async function directoryRows(ctx: Context, signal: AbortSignal): Promise<Row[]> {
  const names: string[] = [];
  let remaining = maxEntries;
  async function collect(prefix: string, depth: number) {
    const directory = path.resolve(ctx.inputRoot, prefix);
    const version = await directoryVersion(directory);
    for await (const file of await fs.opendir(directory)) {
      signal.throwIfAborted();
      const name = prefix + file.name;
      check(--remaining >= 0);
      if (!publicPart(file.name)) continue;
      if (depth < maxDepth && file.isDirectory()) {
        await collect(name + '/', depth + 1);
        continue;
      }
      if (!file.isFile() || !flowFileName(name)) continue;
      names.push(name);
      check(names.length <= maxInputs);
    }
    check(await directoryVersion(directory) === version);
  }
  await collect('', 0);
  const collator = new Intl.Collator('zh-CN', { numeric: true });
  names.sort((a, b) => collator.compare(a, b) || Buffer.compare(Buffer.from(a), Buffer.from(b)));
  const rows: Row[] = [];
  for (const fileName of names) {
    // Skip unsafe files without disclosing even their names.
    const verified = await verifyInput(ctx, fileName, signal).catch(() => { signal.throwIfAborted(); return undefined; });
    if (verified) rows.push({ fileName, displayName: path.posix.basename(fileName), verified });
  }
  check(rows.length);
  return rows;
}

async function exists(file: string): Promise<boolean> {
  try { await fs.lstat(file); return true; }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw error;
  }
}

/** Bind the whole ordered private snapshot, including names and versions, even before a receipt exists. */
function snapshotBinding(ctx: Context, record: Omit<Frozen, 'binding'>): string {
  const { attempt, ref, rows } = record;
  return hash([ctx.binding, attempt, ref, rows.map(row => inputRef(ref, row))]);
}

async function load(ctx: Context, storage: DesktopProofStorage, signal: AbortSignal): Promise<Frozen | undefined> {
  if (!await exists(ctx.file)) {
    check(!ctx.ref);
    return;
  }
  const { data } = await inspect(ctx.file, signal, true);
  const { result } = await storage.decryptStringAsync(data);
  const schema = ctx.attachments ? boardFrozen : ctx.batchId ? frozen : flowFrozen;
  const saved = schema.parse(JSON.parse(result));
  check(saved.binding === snapshotBinding(ctx, saved));
  check(saved.attempt === ctx.attempt && (!ctx.ref || saved.ref === ctx.ref));
  check(new Set(saved.rows.map(row => row.fileName)).size === saved.rows.length);
  if (ctx.attachments) {
    check(saved.rows.length === ctx.attachments.length && ctx.attachments.every((receipt, index) => {
      const row = saved.rows[index]!;
      return row.fileName === boardAttachmentFileName(receipt) && row.displayName === receipt.name
        && row.verified.bytes === receipt.size && row.verified.digest === receipt.sha256;
    }));
  }
  signal.throwIfAborted();
  return saved;
}

async function save(
  ctx: Context, storage: DesktopProofStorage, record: Omit<Frozen, 'binding'>, signal: AbortSignal,
): Promise<void> {
  const sealed = await storage.encryptStringAsync(JSON.stringify({ binding: snapshotBinding(ctx, record), ...record }));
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
  const id = hash([ref, fileName, displayName, verified.version, verified.digest, verified.bytes]);
  return id + path.extname(fileName).toLowerCase();
}

/** One service per desktop data root. Agent IDs and the definition come exclusively from the confirmed run. */
export function createFlowBatchInputs(config: FlowBatchInputOptions) {
  const options = { ...config, readFlow: createFlowBatchReader() };
  const { storage } = options;
  const pending = new Set<string>();

  const authorizeBatch: StandaloneBatchHost['authorize'] = async (scope, signal) => {
    try {
      const resolved = await context(options, scope, signal);
      if ('pathBatch' in resolved) {
        const { reopenPathBatch } = await import('@originos/core/modules/collaboration-runtime/facade');
        const { grant } = await reopenPathBatch(...resolved.pathBatch, signal);
        return {
          ...grant,
          async listInputs(listSignal): Promise<readonly StandaloneBatchCandidate[]> {
            const active = AbortSignal.any([signal, listSignal]);
            try {
              const now = await context(options, scope, active);
              check('pathBatch' in now);
              const current = await reopenPathBatch(...now.pathBatch, active);
              check(current.grant.batchId === grant.batchId);
              return await current.grant.listInputs(active);
            } catch {
              active.throwIfAborted();
              throw new Error('未获准读取本批文件');
            }
          },
        };
      }
      const ctx = resolved;
      check(ctx.dispatchId === scope.workItemId);
      const { attempt } = ctx;
      const saved = await load(ctx, storage, signal);
      // A lost record must never recreate the handle already pinned by the ledger.
      const ref = saved?.ref ?? randomUUID();
      let first: Promise<void> | undefined;
      async function current(listSignal: AbortSignal) {
        const now = await context(options, scope, listSignal);
        check(!('pathBatch' in now) && now.binding === ctx.binding && now.attempt === attempt);
        return now;
      }
      async function freeze(listSignal: AbortSignal): Promise<void> {
        check(!pending.has(ctx.file));
        pending.add(ctx.file);
        try {
          listSignal.throwIfAborted();
          check(!await load(await current(listSignal), storage, listSignal));
          if (ctx.kind === 'directory') check(await options.confirmDirectory(ctx.inputRoot, ctx.info) === true);
          await current(listSignal);
          const rows = ctx.attachments ? await boardRows(ctx, ctx.attachments, listSignal)
            : ctx.batchId ? await preparedRows(ctx, listSignal) : await directoryRows(ctx, listSignal);
          await current(listSignal);
          await save(ctx, storage, { attempt, ref, rows }, listSignal);
        } finally {
          pending.delete(ctx.file);
        }
      }
      return {
        scope, input: { kind: ctx.kind, ref }, batchId: ctx.batchId ?? `local-${ref}`,
        async listInputs(listSignal): Promise<StandaloneBatchCandidate[]> {
          const active = AbortSignal.any([signal, listSignal]);
          active.throwIfAborted();
          try {
            if (!saved) await (first ??= freeze(active));
            const record = await load(await current(active), storage, active);
            check(record && record.ref === ref && record.attempt === attempt);
            if (ctx.attachments) {
              for (const row of record.rows) {
                active.throwIfAborted();
                check(await versionAt(path.join(ctx.inputRoot, row.fileName)) === row.verified.version);
              }
            }
            active.throwIfAborted();
            return record.rows.map(row => ({
              displayName: row.displayName, inputRef: inputRef(ref, row), digest: row.verified.digest,
            }));
          } catch {
            active.throwIfAborted();
            throw new Error('未获准读取本批文件');
          }
        },
      };
    } catch { signal.throwIfAborted(); return null; }
  };

  async function resolveItem(scope: StandaloneItemScope, signal: AbortSignal, purpose: Purpose): Promise<StandaloneItemGrant> {
    const ctx = await context(options, scope, signal, purpose);
    if ('pathBatch' in ctx) {
      const { reopenPathBatchItem } = await import('@originos/core/modules/collaboration-runtime/facade');
      return reopenPathBatchItem(...ctx.pathBatch, scope, signal);
    }
    const saved = await load(ctx, storage, signal);
    check(saved && scope.input.ref === saved.ref
      && scope.input.kind === ctx.kind && scope.batchId === (ctx.batchId ?? `local-${saved.ref}`));
    const row = saved.rows.find(item => inputRef(saved.ref, item) === scope.inputRef);
    check(row && row.verified.digest === scope.digest
      && scope.sourceKey === hash([scope.input.kind, saved.ref, scope.inputRef])
      && scope.itemId === `item-${hash([scope.runId, scope.workItemId, scope.manifestDigest, scope.sourceKey])}`);
    // Core streams and hashes the bytes before use. Under the ledger lock only recheck file identity.
    check(await versionAt(path.join(ctx.inputRoot, row.fileName)) === row.verified.version);
    signal.throwIfAborted();
    return { scope, inputRoot: ctx.inputRoot, relativePath: row.fileName, inputBytes: row.verified.bytes };
  }

  const authorizeItem: StandaloneItemAccess['authorize'] = async (scope, purpose, signal) => {
    try { return await resolveItem(scope, signal, purpose); }
    catch { signal.throwIfAborted(); return null; }
  };

  return { authorizeBatch, authorizeItem };
}
