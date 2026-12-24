import { NextResponse } from 'next/server';

import { publicWorkerError } from '@/services/agent-collaboration/worker-error';

import type { BoardBatchResult } from '@/services/agent-collaboration/board-host';
import type { StandaloneRunLedger, StandaloneWorkItemState } from '@originos/core/modules/collaboration-runtime/facade';

// Parser diagnostics may quote ledger bytes. Filesystem errors include private paths.
export function runError(error: unknown, fallback: string): string {
  if (!(error instanceof Error) || error instanceof SyntaxError || error instanceof TypeError
      || error.name === 'ZodError' || 'path' in error || 'syscall' in error) { return fallback; }
  return publicWorkerError(error.message);
}

// A frozen plan may include the static execution settings of a batch-capable host.
type StaticExecution = { mode: 'once' } | { mode: 'forEach'; maxConcurrency: number };

function staticExecution(value?: StaticExecution): StaticExecution | undefined {
  if (value?.mode === 'once') { return { mode: value.mode }; }
  if (value?.mode === 'forEach') { return { mode: value.mode, maxConcurrency: value.maxConcurrency }; }
  return undefined;
}

function stopProgress(run: StandaloneRunLedger): { stopRequestedAt: string; unconfirmedItems: number } | undefined {
  if (!run.stopRequestedAt) { return; }
  const unconfirmedItems = run.workItems.reduce((count, parent) => count
    + (parent.batch?.items.filter(row => row.status === 'running' || row.status === 'unknown').length ?? 0), 0);
  return { stopRequestedAt: run.stopRequestedAt, unconfirmedItems };
}

/** Return committed public state only. A stop marker does not prove that a tool exited. */
export function batchResponse({ ledger, item }: BoardBatchResult): NextResponse {
  return NextResponse.json({ data: {
    definitionId: ledger.scope.definitionId, runId: ledger.runId, revision: ledger.revision,
    ...stopProgress(ledger),
    itemStatus: item?.status, itemRevision: item?.revision,
  } }, { headers: { 'Cache-Control': 'private, no-store' } });
}

/** The legacy run API never grants access to a Worker session, even after confirmation. */
export function runResponse(value: StandaloneRunLedger | StandaloneRunLedger[], status = 200): NextResponse {
  const runs = Array.isArray(value) ? value : [value];
  const data = runs.map(run => ({
    runId: run.runId,
    scope: { kind: run.scope.kind, definitionId: run.scope.definitionId },
    definitionVersion: run.definitionVersion,
    status: run.status,
    ...stopProgress(run),
    revision: run.revision,
    createdAt: run.createdAt,
    // Keep the legacy array shape. Even claim and submit IDs identify historical attempts.
    operations: [],
    workItems: run.workItems.map((item: StandaloneWorkItemState & { execution?: StaticExecution }) => {
      const { machineReceipt, approvalReceipt, workerReceipt } = item;
      return {
        id: item.id,
        deliveryId: item.deliveryId,
        assignedAgentId: item.assignedAgentId,
        agentType: item.agentType,
        dependsOn: item.dependsOn,
        execution: staticExecution(item.execution),
        externalInputs: item.externalInputs,
        inputArtifactRefs: item.inputArtifactRefs,
        outputArtifactRef: item.outputArtifactRef,
        artifactPath: item.artifactPath,
        criteria: item.criteria.map(({ id, check, description }) => ({ id, check, description })),
        requiresHitl: item.requiresHitl,
        approverName: item.approverName,
        status: item.status,
        revision: item.revision,
        // Recovery uses the current lease only. A previous claim must not become a history link.
        claimOperationId: item.status === 'running' ? item.claimOperationId : undefined,
        leaseExpiresAt: item.leaseExpiresAt,
        failureReason: item.failureReason && publicWorkerError(item.failureReason),
        machineReceipt: machineReceipt && {
          status: machineReceipt.status, checkedAt: machineReceipt.checkedAt,
          reason: machineReceipt.reason && publicWorkerError(machineReceipt.reason),
        },
        approvalReceipt: approvalReceipt && {
          operationId: approvalReceipt.operationId, approverName: approvalReceipt.approverName,
          decision: approvalReceipt.decision, decidedAt: approvalReceipt.decidedAt, note: approvalReceipt.note,
        },
        workerReceipt: workerReceipt && {
          evidenceRef: workerReceipt.evidenceRef, evidenceHash: workerReceipt.evidenceHash,
        },
      };
    }),
  }));
  return NextResponse.json({ data: Array.isArray(value) ? data : data[0] }, { status });
}
