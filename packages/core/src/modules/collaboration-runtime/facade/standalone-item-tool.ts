import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import type { AgentEvent, AgentTool } from '@originos/pi-agent-adapter';

import { CHAT_FILE_LIMITS } from '../../../types/chat-image';
import {
  acceptedOutputPin, inspectItemFile, itemInputPath, itemOutputDirectory, recheckItemFile, snapshotItemFile, writeItemFile,
} from './standalone-item-files';
import {
  acceptStandaloneItemDetails, standaloneItemFileRef, standaloneItemScope, verifyStandaloneItemReceipt,
  type StandaloneItemAttempt, type StandaloneItemFile, type StandaloneItemOutput, type StandaloneItemScope,
} from './standalone-item-receipt';
import { digest, label } from './standalone-item-schema';

export interface StandaloneItemGrant {
  readonly scope: StandaloneItemScope;
  /** Canonical host-owned root. All members have slash-separated paths relative to this root. */
  readonly inputRoot: string;
  readonly relativePath: string;
  readonly inputBytes: number;
  /** The row may name a directory. Only its first file supplies the native input digest. */
  readonly primaryName?: string;
  readonly additionalFiles?: readonly {
    readonly relativePath: string;
    readonly displayName: string;
    readonly bytes: number;
    readonly digest: string;
  }[];
}

/** A stable, non-bearer reference is valid only for this original input, owner and run. */
export type StandaloneSupplementScope = Pick<StandaloneItemAttempt,
  'definitionId' | 'runId' | 'workItemId' | 'itemId' | 'userId' | 'manifestDigest' | 'inputRef' | 'digest'>
  & { readonly reference: string };
export interface StandaloneSupplementGrant extends Omit<StandaloneItemGrant, 'scope' | 'primaryName' | 'additionalFiles'> {
  readonly scope: StandaloneSupplementScope;
  readonly digest: string;
  readonly displayName?: string;
}

export interface StandaloneItemAccess {
  readonly userId: string;
  readonly toolName: string;
  /** Resolve the original batch grant and opaque inputRef, checking the requesting user's access anew. */
  authorize(
    scope: StandaloneItemScope, purpose: 'execute' | 'submit' | 'read', signal: AbortSignal,
  ): Promise<StandaloneItemGrant | null>;
  /** Resolve an additional file independently. Never accept a path or a grant from the caller. */
  authorizeSupplement?(scope: StandaloneSupplementScope, signal: AbortSignal): Promise<StandaloneSupplementGrant | null>;
}

export interface StandaloneItemHost extends StandaloneItemAccess {
  readonly executionMode?: undefined;
  /** Host-only implementation, subject to the same isolation check as a session tool. */
  readonly executionTool?: AgentTool;
  /** Attest the loaded implementation, not a model-supplied name or a tool's self-description. */
  isIsolatedTool(execute: unknown): boolean;
}

export interface StandaloneItemToolParameters {
  readonly mode: 'item-files-v1';
  /** The host consumes this listener before invoking the private tool. Never part of the model schema. */
  readonly observeConversation?: (event: AgentEvent) => void;
  readonly source: StandaloneItemScope;
  readonly input: StandaloneItemFile;
  readInput(): AsyncIterable<Uint8Array>;
  /** Only when source.supplement.reference is present. The original input always stays separate. */
  readSupplement?(): AsyncIterable<Uint8Array>;
  writeOutput(displayName: string, data: AsyncIterable<Uint8Array>): Promise<StandaloneItemOutput>;
}

function check(value: unknown): asserts value {
  if (!value) throw new Error('逐项文件授权或回执无效');
}

type InputFile = Pick<StandaloneItemFile, 'bytes' | 'digest'> & { file: string; displayName?: string };
type InputPurpose = 'execute' | 'submit' | 'read';

/** The host binds the ordered inventory and its versions to inputRef. Copy the descriptors
 * before awaiting filesystem checks so an in-place grant change cannot rewrite our comparison. */
async function authorizedInput(
  host: StandaloneItemAccess, source: StandaloneItemScope,
  purpose: InputPurpose, signal: AbortSignal, reference?: string,
) {
  signal.throwIfAborted();
  check(host.userId === source.userId && host.toolName === source.toolName);
  const grant = await host.authorize(source, purpose, signal);
  check(grant && isDeepStrictEqual(grant.scope, source));
  const { inputRoot, relativePath, inputBytes, primaryName, additionalFiles = [] } = grant;
  check(Number.isSafeInteger(inputBytes) && inputBytes >= 0
    && (primaryName === undefined || label.safeParse(primaryName).success));
  // The dedicated v1 tool has only readInput and readSupplement. Never drop a group member
  // or pass it as a supplement to make it fit that protocol.
  check(grant.additionalFiles === undefined || Array.isArray(grant.additionalFiles));
  check(1 + additionalFiles.length + (reference ? 1 : 0) <= CHAT_FILE_LIMITS.maxCount);
  if (additionalFiles.length) check(source.executionMode === 'agent-session-v1' && source.input.kind === 'directory');
  if (source.executionMode) check(inputBytes <= CHAT_FILE_LIMITS.maxBytes);
  const members = additionalFiles.map(({ relativePath, displayName, bytes, digest: hash }) => {
    check(typeof relativePath === 'string' && label.safeParse(displayName).success && digest.safeParse(hash).success
      && Number.isSafeInteger(bytes) && bytes >= 0 && bytes <= CHAT_FILE_LIMITS.maxBytes);
    return { relativePath, displayName, bytes, digest: hash };
  });
  signal.throwIfAborted();
  const files: InputFile[] = [{
    file: await itemInputPath(inputRoot, relativePath), bytes: inputBytes, digest: source.digest, displayName: primaryName,
  }];
  for (const { relativePath: relative, ...metadata } of members) {
    signal.throwIfAborted();
    files.push({ file: await itemInputPath(inputRoot, relative), ...metadata });
  }
  const supplement = reference ? await authorizedSupplement(host, source, reference, signal) : undefined;
  if (supplement) files.push(supplement);
  check(new Set(files.map(file => file.file)).size === files.length);
  return { files, supplement };
}

async function authorizedSupplement(
  host: StandaloneItemAccess, attempt: StandaloneItemAttempt, reference: string, signal: AbortSignal,
) {
  const { definitionId, runId, workItemId, itemId, userId, manifestDigest, inputRef, digest } = attempt;
  check(host.userId === userId && host.toolName === attempt.toolName && reference !== inputRef
    && reference !== attempt.input.ref);
  const scope = Object.freeze({ definitionId, runId, workItemId, itemId, userId, manifestDigest, inputRef, digest, reference });
  const grant = await host.authorizeSupplement?.(scope, signal);
  signal.throwIfAborted();
  check(grant && !('primaryName' in grant) && !('additionalFiles' in grant)
    && isDeepStrictEqual(grant.scope, scope) && /^[0-9a-f]{64}$/.test(grant.digest)
    && Number.isSafeInteger(grant.inputBytes) && grant.inputBytes > 0);
  const { inputRoot, relativePath, inputBytes, digest: hash, displayName } = grant;
  if (attempt.executionMode) check(inputBytes <= CHAT_FILE_LIMITS.maxBytes
    && (displayName === undefined || label.safeParse(displayName).success));
  return { file: await itemInputPath(inputRoot, relativePath), bytes: inputBytes, digest: hash, displayName };
}

async function resolveInputs(
  host: StandaloneItemAccess, source: StandaloneItemScope, purpose: InputPurpose, signal: AbortSignal, reference?: string,
) {
  const resolve = () => authorizedInput(host, source, purpose, signal, reference);
  const group = await resolve();
  return {
    ...group,
    async recheck(versions: readonly StandaloneItemFile[]) {
      check(versions.length === group.files.length && isDeepStrictEqual(group, await resolve()));
      for (const [index, file] of group.files.entries()) {
        signal.throwIfAborted();
        await recheckItemFile(file.file, versions[index]!);
      }
    },
  };
}

/** Hash every original outside the lock. Only the primary version belongs to the native receipt. */
async function inspectInputs(
  host: StandaloneItemAccess, source: StandaloneItemScope, purpose: InputPurpose, signal: AbortSignal,
  reference?: string, expected?: StandaloneItemFile,
) {
  const inputs = await resolveInputs(host, source, purpose, signal, reference);
  if (expected) check(inputs.files[0]!.bytes === expected.bytes);
  const versions: StandaloneItemFile[] = [];
  for (const [index, file] of inputs.files.entries()) {
    versions.push(await inspectItemFile(file.file, index === 0 && expected ? expected : file, signal));
  }
  return { digest: inputs.supplement?.digest, recheck: () => inputs.recheck(versions) };
}

/** Read-only preflight on the previous attempt. The reserved read scope never produces a tool event or receipt. */
export async function checkResumeInputs(
  host: StandaloneItemAccess, previous: StandaloneItemAttempt, reference: string | undefined, signal: AbortSignal,
) {
  return inspectInputs(host, standaloneItemScope(previous, 'resume-input'), 'read', signal, reference);
}

// Session input grants precede the first turn. The reserved scope can never be submitted as evidence.
export async function prepareSessionInputs(
  host: StandaloneItemAccess, source: StandaloneItemScope, displayName: string, signal: AbortSignal,
) {
  const inputs = await resolveInputs(host, source, 'execute', signal, source.supplement?.reference);
  check(inputs.supplement?.digest === source.supplement?.digest);
  const primaryName = inputs.files[0]!.displayName ?? displayName;
  const snapshots: Awaited<ReturnType<typeof snapshotItemFile>>[] = [];
  const close = async () => { await Promise.all(snapshots.map(file => file.close())); };
  try {
    for (const file of inputs.files) {
      snapshots.push(await snapshotItemFile(file.file, file, signal));
    }
    const versions = snapshots.map(snapshot => snapshot.metadata);
    const attachments = snapshots.map(({ metadata, read }, index) => {
      const file = inputs.files[index]!;
      const name = index === 0 ? primaryName : file.displayName ?? path.basename(file.file);
      return { name, bytes: metadata.bytes, digest: metadata.digest, read };
    });
    return {
      input: Object.freeze({ ...versions[0]!, displayName: primaryName }), attachments, close,
      recheck: () => inputs.recheck(versions),
    };
  } catch (error) {
    await close();
    throw error;
  }
}

/** Prepare only inside captureAgentToolReceipt, after the real tool_execution_start event. */
export async function prepareStandaloneItemTool(
  root: string, host: StandaloneItemHost, source: StandaloneItemScope, signal: AbortSignal,
) {
  const { files, supplement } = await authorizedInput(host, source, 'execute', signal, source.supplement?.reference);
  check(files.length === (supplement ? 2 : 1) && supplement?.digest === source.supplement?.digest);
  const input = files[0]!;
  const snapshot = await snapshotItemFile(input.file, input, signal);
  let attachment: Awaited<ReturnType<typeof snapshotItemFile>> | undefined;
  const close = async () => { await Promise.all([snapshot.close(), attachment?.close()]); };
  try {
    if (supplement) attachment = await snapshotItemFile(supplement.file, supplement, signal);
    let received = !attachment;
    signal.throwIfAborted();
    const folder = await itemOutputDirectory(root, source, true);
    let active = true;
    let consumed = false;
    let writing = 0;
    let invalid = false;
    const outputs: StandaloneItemOutput[] = [];
    const names = new Set<string>();
    const parameters: StandaloneItemToolParameters = Object.freeze({
      mode: 'item-files-v1' as const, source, input: snapshot.metadata,
      async *readInput() {
        check(active && !signal.aborted);
        yield* snapshot.read();
        consumed = true;
      },
      ...(attachment ? {
        async *readSupplement() {
          check(active && attachment && !signal.aborted);
          yield* attachment.read();
          received = true;
        },
      } : {}),
      async writeOutput(displayName: string, data: AsyncIterable<Uint8Array>) {
        check(active && !signal.aborted);
        writing++;
        try {
          check(typeof displayName === 'string' && displayName.length <= 255 && !names.has(displayName));
          const index = names.size;
          names.add(displayName);
          const ref = standaloneItemFileRef(source, displayName);
          const metadata = await writeItemFile(folder, ref, data, signal);
          check(active && !signal.aborted);
          const output = Object.freeze({ ...metadata, ref, displayName });
          outputs[index] = output;
          return output;
        } catch {
          invalid = true;
          throw new Error('逐项工具写入失败');
        } finally {
          writing--;
        }
      },
    });
    return {
      parameters,
      accept(details: unknown) {
        active = false;
        check(consumed && received && !invalid && !writing && !signal.aborted);
        return acceptStandaloneItemDetails(details, source, snapshot.metadata, outputs);
      },
      async close() {
        active = false;
        await close();
      },
    };
  } catch (error) {
    await close();
    throw error;
  }
}

/** Hash outside the ledger lock. The caller must recheck identity, access and current claim inside it. */
export async function checkStandaloneItemFiles(
  root: string, host: StandaloneItemAccess, value: unknown, attempt: StandaloneItemAttempt, evidenceHash: string,
  purpose: 'submit' | 'read' = 'submit',
) {
  const receipt = verifyStandaloneItemReceipt(value, attempt, evidenceHash);
  const { source, outputs } = receipt;
  const signal = new AbortController().signal;
  try {
    const inputs = await inspectInputs(host, source, purpose, signal,
      purpose === 'submit' ? source.supplement?.reference : undefined, receipt.input);
    if (purpose === 'submit') check(inputs.digest === source.supplement?.digest);
    const folder = await itemOutputDirectory(root, source);
    const pins: StandaloneItemOutput[] = [];
    for (const output of outputs) {
      const file = path.join(folder, output.ref);
      const pin = purpose === 'read' ? await acceptedOutputPin(root, file, output) : output;
      await inspectItemFile(file, pin, signal);
      pins.push(pin);
    }
    return {
      receipt,
      async recheck() {
        try {
          await inputs.recheck();
          check(folder === await itemOutputDirectory(root, source));
          for (const file of pins) await recheckItemFile(path.join(folder, file.ref), file);
        } catch {
          throw new Error('逐项文件已变更或授权已失效');
        }
      },
    };
  } catch {
    throw new Error('逐项文件缺失、越界、已变更或未获授权');
  }
}

/** Only pass an already registered ledger receipt and independently confirmed historical attempt.
 * The consumer sees a stream of the verified bytes, never an address it could reopen later. */
export async function readStandaloneItemArtifact<T>(
  root: string, host: StandaloneItemAccess, value: unknown, attempt: StandaloneItemAttempt, evidenceHash: string,
  ref: string, consume: (data: AsyncIterable<Uint8Array>) => Promise<T>, signal = new AbortController().signal,
): Promise<T> {
  const receipt = verifyStandaloneItemReceipt(value, attempt, evidenceHash);
  const output = receipt.outputs.find(file => file.ref === ref);
  check(output);
  const { source } = receipt;
  try {
    const inputs = await inspectInputs(host, source, 'read', signal, undefined, receipt.input);
    const folder = await itemOutputDirectory(root, source);
    const file = path.join(folder, output.ref);
    const pin = await acceptedOutputPin(root, file, output);
    const snapshot = await snapshotItemFile(file, pin, signal);
    try {
      await inputs.recheck();
      await recheckItemFile(file, pin);
      return await consume(snapshot.read());
    } finally {
      await snapshot.close();
    }
  } catch {
    throw new Error('逐项产物缺失、越界、已变更或未获授权');
  }
}
