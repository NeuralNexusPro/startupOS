import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import {
  CanonicalOntologyStore,
  type CanonicalFactRecord,
} from '../../ontology';
import {
  collaborationArtifactPath,
  createCollaborationArtifactRef,
  type CollaborationRunSnapshot,
  type OutcomeCommitInput,
} from '../../../../modules/collaboration-runtime/facade';
import { ArtifactOutcomeDrafts } from '../composition/contract-execution-adapters';
import type { ContractArtifactEnvelope } from '../composition/contract-runtime-types';

const roots: string[] = [];
const createdAt = '2026-11-01T08:00:00.000Z';

async function writeArtifact(
  root: string,
  envelope: ContractArtifactEnvelope,
): Promise<string> {
  const filePath = collaborationArtifactPath(
    root,
    'project-1',
    envelope.runId,
    envelope.workItemId,
    envelope.attemptId,
  );
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  await fs.writeFile(filePath, JSON.stringify(envelope), 'utf8');
  return createCollaborationArtifactRef(
    'project-1',
    envelope.runId,
    envelope.workItemId,
    envelope.attemptId,
  );
}

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) =>
    fs.rm(root, { recursive: true, force: true })
  ));
});

describe('ArtifactOutcomeDrafts', () => {
  it('reconciles exact downstream input facts from the upstream artifact and fact ledger', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'originos-outcome-drafts-'));
    roots.push(root);
    const runId = 'run-1';
    const sourceWorkItemId = 'run-1:source';
    const sourceAttemptId = 'run-1:source:attempt-1';
    const consumerWorkItemId = 'run-1:consumer';
    const consumerAttemptId = 'run-1:consumer:attempt-1';
    const inputFact: CanonicalFactRecord = {
      ref: {
        ontologyId: 'ontology-1',
        ontologyVersion: '1',
        conceptId: 'trend',
        factTypeId: 'trend-record',
        factId: 'trend-2026-11-01',
        factVersion: '1',
      },
      value: { title: 'Daily trend' },
      source: { sourceType: 'runtime', sourceId: sourceWorkItemId },
      operationId: 'operation-source',
      revision: 1,
      acceptedAt: new Date(createdAt),
    };
    await new CanonicalOntologyStore(root).appendFact('project-1', inputFact);

    const sourceArtifactRef = await writeArtifact(root, {
      schemaVersion: '1.0.0',
      requestId: 'source-request',
      runId,
      workItemId: sourceWorkItemId,
      attemptId: sourceAttemptId,
      targetId: 'source-agent',
      content: JSON.stringify({
        outcome: {
          actionId: 'record-trend',
          inputFactRefs: [],
          outputs: [{
            factId: inputFact.ref.factId,
            factTypeId: inputFact.ref.factTypeId,
            value: inputFact.value,
            source: { sourceType: 'runtime', sourceId: sourceWorkItemId },
          }],
          expectedRevision: 0,
        },
      }),
      createdAt,
    });
    const consumerArtifactRef = await writeArtifact(root, {
      schemaVersion: '1.0.0',
      requestId: 'consumer-request',
      runId,
      workItemId: consumerWorkItemId,
      attemptId: consumerAttemptId,
      targetId: 'consumer-agent',
      content: JSON.stringify({
        outcome: {
          actionId: 'analyze-trend',
          inputFactRefs: [],
          outputs: [{
            factId: 'analysis-2026-11-01',
            factTypeId: 'trend-analysis',
            value: { summary: 'Analysis' },
            source: { sourceType: 'runtime', sourceId: consumerWorkItemId },
          }],
          expectedRevision: 0,
        },
      }),
      createdAt,
    });

    const run = {
      runId,
      projectId: 'project-1',
      contract: {
        topology: {
          nodes: [],
          edges: [{
            fromNodeId: 'source',
            toNodeId: 'consumer',
            factType: {
              ontologyId: inputFact.ref.ontologyId,
              ontologyVersion: inputFact.ref.ontologyVersion,
              conceptId: inputFact.ref.conceptId,
              factTypeId: inputFact.ref.factTypeId,
            },
          }],
          externalInputs: [],
        },
      },
      workItems: [{
        id: sourceWorkItemId,
        designNodeId: 'source',
        dependsOn: [],
        inputRefs: [],
        attempts: [{
          attemptId: sourceAttemptId,
          workerReceipt: { outputRefs: [sourceArtifactRef] },
        }],
      }, {
        id: consumerWorkItemId,
        designNodeId: 'consumer',
        dependsOn: [sourceWorkItemId],
        inputRefs: [inputFact.ref.factTypeId],
        attempts: [],
      }],
    } as unknown as CollaborationRunSnapshot;
    const workItem = run.workItems[1]!;
    const attempt = {
      attemptId: consumerAttemptId,
      leaseEpoch: 1,
      requestId: 'consumer-request',
      payloadHash: 'sha256:payload',
      status: 'verified' as const,
      createdAt,
      updatedAt: createdAt,
    };
    const workerReceipt = {
      receiptId: 'consumer-worker',
      outputRefs: [consumerArtifactRef],
      outputHash: 'sha256:consumer',
    };
    const input: OutcomeCommitInput = {
      run,
      workItem,
      attempt,
      executionKey: 'consumer-execution',
      idempotencyKey: 'consumer-outcome',
      workerReceipt,
      verifierResult: { status: 'passed' },
    };

    await expect(new ArtifactOutcomeDrafts(root).resolve(input)).resolves.toMatchObject({
      actionId: 'analyze-trend',
      inputFactRefs: [inputFact.ref],
      outputs: [{ factId: 'analysis-2026-11-01' }],
    });
  });
});
