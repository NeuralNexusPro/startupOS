import type { AgentTool } from '@originos/pi-agent-adapter';
import { Type } from '@sinclair/typebox';

import type { CollaborationExecutionStore } from './contract-execution';
import type { StandaloneBatchCollection } from './standalone-batch-collection';

/** Only a live, authorized downstream receives this port. No caller supplies paths, sessions or attempts. */
export interface StandaloneBatchUpstream {
  readonly manifest: StandaloneBatchCollection['manifest'];
  recheck(): Promise<void>;
  readFile<T>(
    itemId: string, ref: string, consume: (data: AsyncIterable<Uint8Array>) => Promise<T>, signal?: AbortSignal,
  ): Promise<T>;
}

export async function openBatchUpstream(
  store: CollaborationExecutionStore,
  input: { definitionId: string; runId: string; workItemId: string; operationId: string },
  parentId: string, lifetime: AbortSignal,
): Promise<StandaloneBatchUpstream> {
  const checked = await store.openStandaloneBatchInput(input, parentId);
  const recheck = async () => {
    lifetime.throwIfAborted();
    await checked.recheck();
    lifetime.throwIfAborted();
  };
  return {
    // Keep the authorization snapshot private even if an injected Worker mutates its copy.
    manifest: structuredClone(checked.manifest), recheck,
    async readFile(itemId, ref, consume, signal) {
      lifetime.throwIfAborted();
      const row = checked.manifest.items.find(entry => entry.itemId === itemId);
      if (!row?.artifacts.some(file => file.ref === ref)) throw new Error('文件不属于本轮交付集合');
      return store.readStandaloneItemFile({
        definitionId: input.definitionId, runId: input.runId, workItemId: parentId, itemId, attemptId: row.attemptId,
      }, ref, async data => {
        await recheck();
        return consume(data);
      }, signal ? AbortSignal.any([signal, lifetime]) : lifetime);
    },
  };
}

const parameters = Type.Object({
  workItemId: Type.String(), offset: Type.Integer({ minimum: 0 }),
}, { additionalProperties: false });
export const collectionToolName = 'read_batch_collection';

/** Pi receives a bounded page of authorized references, never file bodies or private tool receipts. */
export function collectionTool(inputs: readonly StandaloneBatchUpstream[], name = collectionToolName): AgentTool<typeof parameters> {
  return {
    name, label: '查看已验收的批次引用',
    description: '按上游工作项读取本次已验收的集合清单。offset 从 0 起，按 nextOffset 继续。',
    parameters,
    async execute(_id, { workItemId, offset }, signal) {
      const input = inputs.find(entry => entry.manifest.workItemId === workItemId);
      if (!input || !Number.isSafeInteger(offset) || offset < 0) throw new Error('无权读取该交付集合');
      signal?.throwIfAborted();
      await input.recheck();
      signal?.throwIfAborted();
      const { items, roundId } = input.manifest;
      const page = items.slice(offset, offset + 20);
      const next = offset + page.length;
      const details = { workItemId, roundId, total: items.length, items: page, nextOffset: next < items.length ? next : null };
      return { content: [{ type: 'text', text: JSON.stringify(details) }], details };
    },
  };
}
