import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';

import { itemOutputDirectory, writeItemFile } from './standalone-item-files';
import {
  sessionItemReceipt, standaloneItemFileRef, type StandaloneItemAttempt,
  type StandaloneItemFile, type StandaloneItemOutput,
} from './standalone-item-receipt';
import { digest, sourceSchema, toolId } from './standalone-item-schema';
import { checkStandaloneItemFiles, type StandaloneItemAccess, type StandaloneItemHost } from './standalone-item-tool';

export interface StandaloneItemSessionCall {
  readonly toolName: string;
  readonly callId: string;
  readonly details: unknown;
  readonly isError: boolean;
}

export interface StandaloneItemSessionSource {
  readonly toolName: string;
  readonly callId: string;
  readonly inputDigest: string;
  /** Stable opaque version of the accepted group. Never a filesystem path. */
  readonly buildId: string;
}

export interface StandaloneItemSessionFile extends StandaloneItemSessionSource {
  readonly displayName: string;
  readonly bytes: number;
  readonly digest: string;
  /** Open only the corresponding authorized version. The host owns native path and grant checks. */
  read(): AsyncIterable<Uint8Array>;
}

export interface StandaloneItemSessionResult {
  readonly attempt: StandaloneItemAttempt;
  /** Positive evidence of final acceptance and exit, including any external work. */
  readonly stopped: true;
  readonly source: StandaloneItemSessionSource;
  /** The complete ordered inventory from the accepted record, independent of file availability. */
  readonly expectedFiles: readonly string[];
  readonly files: readonly StandaloneItemSessionFile[];
}

/** Host-only, once after the final turn. Interpret native structured results, never text or a directory listing.
 * Return null unless the native contract proves provenance, acceptance and exit for this input and build. */
export type StandaloneItemSessionReader = (request: {
  readonly attempt: StandaloneItemAttempt;
  readonly input: StandaloneItemFile & { readonly displayName: string };
  readonly calls: readonly StandaloneItemSessionCall[];
  readonly agentBaseDir: string;
  readonly dataRoot: string;
  readonly signal: AbortSignal;
}) => Promise<StandaloneItemSessionResult | null>;

export interface StandaloneItemSessionHost extends StandaloneItemAccess {
  readonly executionMode: 'agent-session-v1';
  readonly executionTool?: never;
  readonly isIsolatedTool?: never;
  /** toolName is the stable grant/reader identity. Actual tool identities come from the session events. */
  readonly readSessionResult: StandaloneItemSessionReader;
  isSessionReader(reader: unknown): boolean;
}

export type StandaloneItemExecutionHost = StandaloneItemHost | StandaloneItemSessionHost;

function check(value: unknown): asserts value {
  if (!value) throw new Error('逐项会话交付来源或版本不一致');
}

export function isSessionHost(host: StandaloneItemExecutionHost): host is StandaloneItemSessionHost {
  return host.executionMode === 'agent-session-v1';
}

export function assertSessionReader(host: StandaloneItemSessionHost) {
  check(host.executionMode === 'agent-session-v1' && !host.executionTool && !host.isIsolatedTool
    && toolId.safeParse(host.toolName).success && typeof host.readSessionResult === 'function'
    && typeof host.isSessionReader === 'function' && host.isSessionReader(host.readSessionResult) === true);
}

export async function captureSessionFiles(
  root: string, host: StandaloneItemSessionHost, request: Parameters<StandaloneItemSessionReader>[0],
  assertCurrent: () => Promise<void>,
) {
  const { attempt, input, calls, signal } = request;
  // Keep immutable evidence independent of objects passed to the reader. Native details never enter the ledger.
  const evidence = new Map<string, { toolName: string; detailsDigest: string }>();
  for (const { toolName, callId, details, isError } of calls) {
    if (isError || toolName === 'ask_user_question' || !details || typeof details !== 'object' || Array.isArray(details)
      || 'ok' in details && details.ok === false || 'success' in details && details.success === false
      || Object.keys(details).every(name => name === 'presentationAction')) continue;
    evidence.set(callId, { toolName, detailsDigest: createHash('sha256').update(JSON.stringify(details)).digest('hex') });
  }
  if (!evidence.size) return null;
  await assertCurrent();
  const group = await host.readSessionResult(Object.freeze(request));
  if (!group) return null;
  check(group.stopped === true && isDeepStrictEqual(attempt, group.attempt)
    && Array.isArray(group.expectedFiles) && Array.isArray(group.files) && group.files.length
    && isDeepStrictEqual(group.expectedFiles, group.files.map(file => file.displayName))
    && new Set(group.expectedFiles).size === group.files.length);
  const { buildId, callId } = group.source;
  function provenance(source: StandaloneItemSessionSource) {
    const call = evidence.get(source.callId);
    check(call && call.toolName === source.toolName && source.inputDigest === input.digest && source.buildId === buildId);
    return call;
  }
  const source = sourceSchema.parse({
    ...attempt, toolCallId: callId, sessionResult: {
      ...provenance(group.source), buildId,
      files: group.files.map(file => ({ ...provenance(file), callId: file.callId, displayName: file.displayName })),
    },
  });
  const files = group.files.map(file => {
    check(Number.isSafeInteger(file.bytes) && file.bytes > 0 && digest.safeParse(file.digest).success);
    return { displayName: file.displayName, bytes: file.bytes, digest: file.digest, read: file.read.bind(file) };
  });
  await assertCurrent();
  const folder = await itemOutputDirectory(root, source, true);
  const outputs: StandaloneItemOutput[] = [];
  for (const file of files) {
    await assertCurrent();
    const ref = standaloneItemFileRef(source, file.displayName);
    async function* readDeclaredBytes() {
      let remaining = file.bytes;
      for await (const chunk of file.read()) {
        signal.throwIfAborted();
        check(chunk instanceof Uint8Array && chunk.byteLength <= remaining);
        remaining -= chunk.byteLength;
        yield chunk;
      }
      check(!remaining);
    }
    const metadata = await writeItemFile(folder, ref, readDeclaredBytes(), signal);
    check(metadata.bytes === file.bytes && metadata.digest === file.digest);
    outputs.push({ ...metadata, ref, displayName: file.displayName });
  }
  const { displayName: _name, ...metadata } = input;
  const receipt = sessionItemReceipt(source, metadata, outputs);
  const checked = await checkStandaloneItemFiles(root, host, receipt, attempt, receipt.evidenceHash);
  await checked.recheck();
  await assertCurrent();
  return receipt;
}
