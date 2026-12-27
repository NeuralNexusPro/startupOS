import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import type { AgentTool } from '@originos/pi-agent-adapter';
import { z } from 'zod';

import { collaborationIdPattern } from '../../../lib/features/agent-collaboration/editor';
import type { BoardAttachment } from '../../../lib/features/agent-collaboration';
import { IDENTIFIER } from './contract-execution-shared';

const digest = z.string().regex(/^[0-9a-f]{64}$/);
const id = z.string().regex(collaborationIdPattern);
const operation = z.string().max(256).regex(IDENTIFIER).refine(value => !value.includes('..'));
const toolId = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/);
const opaque = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,255}$/).refine(value => !value.includes('..'));
const label = z.string().max(255).refine(value => !!value.trim() && !/[\\/:\p{Cc}]/u.test(value)
  && value !== '.' && value !== '..');

const attemptSchema = z.object({
  userId: label, runId: id, workItemId: operation, assignedAgentId: label,
  attemptId: operation, claimOperationId: operation, sessionId: z.string().regex(/^acb-[a-f0-9]{32}$/),
}).strict();
const scopeSchema = attemptSchema.extend({ toolName: toolId, toolCallId: toolId }).strict();
const inputSchema = z.object({ kind: z.enum(['attachment', 'directory']), ref: opaque }).strict().readonly();
const sourceSchema = scopeSchema.extend({ input: inputSchema }).strict().readonly();
const candidateSchema = z.object({ displayName: label, inputRef: opaque, digest: digest.optional() }).strict();
const entrySchema = z.object({ sourceKey: digest, displayName: label, inputRef: opaque, digest }).strict().readonly();
const exclusionSchema = z.object({
  sourceKey: digest, displayName: label,
  reason: z.string().max(1000).refine(value => !!value.trim() && !/\p{Cc}/u.test(value)),
}).strict().readonly();

// Zod reconstructs these closed records in declared field order. Array order is the tool's order.
const manifestSchema = z.object({
  schemaVersion: z.literal(1), batchId: opaque,
  entries: z.array(entrySchema).readonly(), exclusions: z.array(exclusionSchema).readonly(),
}).strict().readonly();
const toolResultSchema = z.object({ source: sourceSchema, manifest: manifestSchema }).strict();
const receiptSchema = toolResultSchema.extend({ manifestDigest: digest, evidenceHash: digest }).strict().readonly();

export type StandaloneBatchAttempt = Readonly<z.infer<typeof attemptSchema>>;
export type StandaloneBatchScope = Readonly<z.infer<typeof scopeSchema>>;
export type StandaloneBatchInput = z.infer<typeof inputSchema>;
export type StandaloneBatchCandidate = Readonly<z.infer<typeof candidateSchema>>;
export type StandaloneBatchManifest = z.infer<typeof manifestSchema>;
export type StandaloneBatchToolResult = Readonly<z.infer<typeof toolResultSchema>>;
export type StandaloneBatchReceipt = z.infer<typeof receiptSchema>;

export interface StandaloneBatchGrant {
  readonly scope: StandaloneBatchScope;
  /** Opaque attachment batch or directory grant handle. No filesystem path crosses this boundary. */
  readonly input: StandaloneBatchInput;
  readonly batchId: string;
  /** Return stable, opaque inputRef values scoped to this grant and host-verified digests.
   * The host checks real paths/ownership before reading. Missing digests can only be excluded. */
  listInputs(signal: AbortSignal): Promise<readonly StandaloneBatchCandidate[]>;
}

export interface StandaloneBatchHost {
  readonly userId: string;
  readonly toolName: string;
  /** Trusted host implementation for the fresh dispatch session only. */
  readonly executionTool?: AgentTool;
  /** Resolve the run's intent against host-owned permissions, never against tool arguments. */
  authorize(scope: StandaloneBatchScope, signal: AbortSignal): Promise<StandaloneBatchGrant | null>;
}

export interface StandaloneBatchToolParameters {
  readonly mode: 'manifest-only';
  readonly source: StandaloneBatchReceipt['source'];
  readonly batchId: string;
  readonly inputs: readonly (StandaloneBatchCandidate & { readonly sourceKey: string })[];
}

function hash(text: string): string {
  return createHash('sha256').update(text).digest('hex');
}

/** Bind the ordered candidate list without passing upload IDs or paths to the dispatcher. */
export function boardSelectionDigest(attachments: readonly Pick<BoardAttachment, 'name' | 'sha256'>[]): string {
  return hash(JSON.stringify(attachments.map(({ name, sha256 }) => [name, sha256])));
}

function sourceKey(input: StandaloneBatchInput, inputRef: string): string {
  return hash(JSON.stringify([input.kind, input.ref, inputRef]));
}

function manifestDigest(manifest: StandaloneBatchManifest, input: StandaloneBatchInput): string {
  if (!manifest.entries.length) throw new Error('没有可执行的输入，请检查分发结果');
  const keys = new Set<string>();
  for (const row of [...manifest.entries, ...manifest.exclusions]) {
    if (keys.has(row.sourceKey)) throw new Error('清单来源键重复');
    keys.add(row.sourceKey);
  }
  for (const entry of manifest.entries) {
    if (entry.sourceKey !== sourceKey(input, entry.inputRef)) throw new Error('清单输入来源键不匹配');
  }
  return hash(JSON.stringify(manifest));
}

/** Bind the existing reviewable evidence file to the complete, ordered tool result. */
export function standaloneBatchEvidence(receipt: Pick<StandaloneBatchReceipt, 'source' | 'manifest' | 'manifestDigest'>): string {
  const { entries, exclusions } = receipt.manifest;
  const binding = hash(JSON.stringify([receipt.source, receipt.manifestDigest]));
  if (receipt.source.toolCallId === `paths-${receipt.source.sessionId}`) {
    return `已按交付路径核验本轮产物，共 ${entries.length} 项。\n回执摘要 ${binding}`;
  }
  return `分发清单已提交，有效输入 ${entries.length} 项，排除 ${exclusions.length} 项。\n回执摘要 ${binding}`;
}

function acceptToolResult(
  parameters: StandaloneBatchToolParameters, details: unknown, preserveOrder: boolean,
): StandaloneBatchReceipt {
  const parsed = toolResultSchema.safeParse(details);
  if (!parsed.success) throw new Error('分发工具清单格式无效');
  const { source, manifest } = parsed.data;
  if (!isDeepStrictEqual(parameters.source, source) || manifest.batchId !== parameters.batchId) {
    throw new Error('分发工具清单来源不匹配');
  }
  const normalized = { source, manifest, manifestDigest: manifestDigest(manifest, source.input) };
  const remaining = new Map(parameters.inputs.map((row, index) => [row.sourceKey, { ...row, index }]));
  let previous = -1;
  for (const entry of manifest.entries) {
    const authorized = remaining.get(entry.sourceKey);
    if (!authorized || authorized.displayName !== entry.displayName || authorized.inputRef !== entry.inputRef
      || authorized.digest !== entry.digest) throw new Error('清单输入越权或版本不匹配');
    // Even identical files have distinct source keys. Exclusions may create gaps, never inversions.
    if (preserveOrder && authorized.index <= previous) throw new TypeError('分发清单与本次所选附件顺序不一致');
    previous = authorized.index;
    remaining.delete(entry.sourceKey);
  }
  for (const row of manifest.exclusions) {
    if (remaining.get(row.sourceKey)?.displayName !== row.displayName) throw new Error('清单排除项来源不匹配');
    remaining.delete(row.sourceKey);
  }
  if (remaining.size) throw new Error('清单缺少输入或排除原因');
  return Object.freeze({ ...normalized, evidenceHash: hash(standaloneBatchEvidence(normalized)) });
}

export async function prepareStandaloneBatchTool(
  host: StandaloneBatchHost, scope: StandaloneBatchScope, signal: AbortSignal, selectionDigest?: string,
) {
  const expected = scopeSchema.readonly().safeParse(scope);
  if (!expected.success || scope.userId !== host.userId || scope.toolName !== host.toolName) {
    throw new Error('分发工具调用身份无效');
  }
  signal.throwIfAborted();
  let input: StandaloneBatchInput;
  let batchId: string;
  let rows: readonly StandaloneBatchCandidate[];
  try {
    const grant = await host.authorize(expected.data, signal);
    if (!grant || !isDeepStrictEqual(grant.scope, expected.data)) throw new Error('授权主体不匹配');
    input = inputSchema.parse(grant.input);
    batchId = opaque.parse(grant.batchId);
    signal.throwIfAborted();
    rows = z.array(candidateSchema).parse(await grant.listInputs(signal));
  } catch {
    signal.throwIfAborted();
    // Host and filesystem errors can carry private names or paths.
    throw new Error('未获准读取本批次，请重新提供有效批次');
  }
  signal.throwIfAborted();
  if (selectionDigest !== undefined && (input.kind !== 'attachment' || !rows.length
    || rows.some(row => !row.digest)
    || boardSelectionDigest(rows.map(row => ({ name: row.displayName, sha256: row.digest! }))) !== selectionDigest)) {
    throw new TypeError('分发候选与本次所选附件或顺序不一致');
  }
  const source = Object.freeze({ ...expected.data, input });
  const inputs = rows.map(row => Object.freeze({ sourceKey: sourceKey(input, row.inputRef), ...row }));
  if (new Set(inputs.map(row => row.sourceKey)).size !== inputs.length) throw new Error('清单来源键重复');
  const parameters: StandaloneBatchToolParameters = Object.freeze({
    mode: 'manifest-only', source, batchId, inputs: Object.freeze(inputs),
  });
  return { parameters, accept: (details: unknown) => acceptToolResult(parameters, details, selectionDigest !== undefined) };
}

/**
 * For persisted receipts only. expected must come from the confirmed attempt and trusted
 * ledger evidence. For a first submission also require isCapturedStandaloneBatchReceipt.
 */
export function verifyStandaloneBatchReceipt(
  value: unknown, expected: StandaloneBatchAttempt & { readonly evidenceHash: string },
): StandaloneBatchReceipt {
  const parsed = receiptSchema.safeParse(value);
  if (!parsed.success) throw new Error('分发工具回执无效');
  const receipt = parsed.data;
  const { input, toolCallId: _call, toolName: _name, ...attempt } = receipt.source;
  const { evidenceHash, ...owner } = expected;
  if (!isDeepStrictEqual(attempt, owner) || receipt.evidenceHash !== evidenceHash
    || manifestDigest(receipt.manifest, input) !== receipt.manifestDigest
    || hash(standaloneBatchEvidence(receipt)) !== evidenceHash) {
    throw new Error('分发工具回执与执行或验收证据不匹配');
  }
  return receipt;
}

export function batchWorkerReceipt(receipt: StandaloneBatchReceipt) {
  const { evidenceHash, source: { sessionId } } = receipt;
  // The legacy run API exposes the evidence path. The digest already binds the attempt and source.
  return { sessionId, evidenceHash, evidenceRef: `evidence/${evidenceHash}.md` };
}
