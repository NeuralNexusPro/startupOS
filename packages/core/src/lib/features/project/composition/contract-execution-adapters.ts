// contract-bound 执行端口适配器——Readiness/Verifier/Outcome/HITL 的 canonical ontology 与 artifact 实现。

import { promises as fs } from 'node:fs';

import {
  extractJsonObject,
  parseArtifactRef,
  resolveTargetDirectory,
  sha256,
} from './contract-artifact-runtime';
import {
  ORIGINOS_ARTIFACT_EVIDENCE_SCHEMA_REF,
  ORIGINOS_ARTIFACT_VERIFIER_REF,
  type ContractArtifactEnvelope,
  type ProjectContractSessionPort,
} from './contract-runtime-types';
import {
  CanonicalOntologyOSDK,
  CanonicalOntologyStore,
  type CanonicalActionOutputDraft,
  type CanonicalFactReference,
} from '../../ontology';

import type {
  HitlOpenInput,
  WorkItemHitlPort,
  WorkItemReadinessInput,
  WorkItemReadinessPort,
  WorkItemReadinessResult,
} from '../../../../modules/collaboration-runtime/facade';
import type {
  ContractVerifierCandidate,
  FrozenOutcomeDraft,
  FrozenOutcomeDraftPort,
  VersionedContractVerifier,
  VersionedEvidenceSchema,
} from '../../../../modules/collaboration-runtime/integrations';
import { parseOntologyFactRef } from '../ontology-fact-reference';

export { parseOntologyFactRef } from '../ontology-fact-reference';

export class CanonicalReadiness implements WorkItemReadinessPort {
  constructor(
    private readonly dataRoot: string,
    private readonly osdk: Pick<CanonicalOntologyOSDK, 'queryFacts'>,
  ) {}

  async check(input: WorkItemReadinessInput): Promise<WorkItemReadinessResult> {
    try {
      const node = input.run.contract.topology.nodes.find(
        ({ id }) => id === input.workItem.designNodeId,
      );
      if (!node) {throw new Error('CONTRACT_NODE_NOT_FOUND');}
      const taskTemplate = input.run.contract.semanticContext.taskTemplates.find(
        ({ designNodeId }) => designNodeId === node.id,
      );
      const target = node.kind === 'agent'
        ? input.run.contract.agents.find(({ agentId }) => agentId === node.contractRef)
        : input.run.contract.skills.find(({ skillId }) => skillId === node.contractRef);
      if (!target) {throw new Error('CONTRACT_TARGET_NOT_FOUND');}
      if (target.permissions.some(
        (permission) => !input.run.contract.permissions.allowed.includes(permission),
      )) {
        throw new Error('TARGET_PERMISSION_NOT_ALLOWED');
      }
      if (node.kind === 'agent') {
        const agent = input.run.contract.agents.find(
          ({ agentId }) => agentId === node.contractRef,
        );
        if (!agent) {throw new Error('CONTRACT_TARGET_NOT_FOUND');}
        await resolveTargetDirectory(this.dataRoot, {
          projectId: input.run.projectId,
          target: { kind: 'agent', targetId: node.contractRef, contract: agent },
          taskTemplate,
        });
      } else {
        const skill = input.run.contract.skills.find(
          ({ skillId }) => skillId === node.contractRef,
        );
        if (!skill) {throw new Error('CONTRACT_TARGET_NOT_FOUND');}
        await resolveTargetDirectory(this.dataRoot, {
          projectId: input.run.projectId,
          target: { kind: 'skill', targetId: node.contractRef, contract: skill },
          taskTemplate,
        });
      }

      const incomingBindings = input.run.contract.topology.edges
        .filter(({ toNodeId }) => toNodeId === node.id)
        .map(({ factType }) => factType);
      const bindings = incomingBindings.length
        ? incomingBindings
        : input.run.contract.topology.externalInputs;
      for (const ref of input.requiredInputRefs) {
        if (ref.startsWith('artifact://')) {
          await fs.access(parseArtifactRef(this.dataRoot, ref));
          continue;
        }
        const exact = parseOntologyFactRef(ref);
        const binding = exact ?? bindings.find(({ factTypeId }) => factTypeId === ref);
        if (!binding) {throw new Error(`INPUT_REFERENCE_UNRESOLVED:${ref}`);}
        const facts = await this.osdk.queryFacts({
          projectId: input.run.projectId,
          ontologyId: binding.ontologyId,
          ontologyVersion: binding.ontologyVersion,
          conceptId: binding.conceptId,
          factTypeId: binding.factTypeId,
          latestOnly: exact === null,
        });
        if (facts.ok === false) {
          throw new Error('INPUT_FACT_QUERY_REJECTED');
        }
        const exists = exact
          ? facts.facts.some(({ ref: stored }) =>
              stored.ontologyId === exact.ontologyId
              && stored.ontologyVersion === exact.ontologyVersion
              && stored.conceptId === exact.conceptId
              && stored.factTypeId === exact.factTypeId
              && stored.factId === exact.factId
              && stored.factVersion === exact.factVersion
            )
          : facts.facts.length > 0;
        if (!exists) {throw new Error(`INPUT_FACT_NOT_FOUND:${ref}`);}
      }
      return {
        status: 'ready',
        receiptId: `${input.attempt.attemptId}:readiness`,
        inputRefs: [...input.requiredInputRefs],
        grantedPermissions: [...input.requiredPermissions],
        targetAvailable: true,
        stateRef: `${input.run.contract.semanticContext.ontology.ontologyId}@${input.run.contract.semanticContext.ontology.ontologyVersion}`,
      };
    } catch (error) {
      return {
        status: 'blocked',
        receiptId: `${input.attempt.attemptId}:readiness`,
        inputRefs: [],
        grantedPermissions: [],
        targetAvailable: false,
        reason: error instanceof Error ? error.message : 'READINESS_FAILED',
      };
    }
  }
}

export class ArtifactVerifier implements VersionedContractVerifier {
  readonly ref = ORIGINOS_ARTIFACT_VERIFIER_REF;

  constructor(private readonly dataRoot: string) {}

  async verify(input: Parameters<VersionedContractVerifier['verify']>[0]): Promise<ContractVerifierCandidate> {
    const refs = input.workerReceipt.outputRefs.filter((ref) => ref.startsWith('artifact://'));
    if (!refs.length) {
      return {
        status: 'failed',
        artifactRefs: [],
        resultRef: `${input.idempotencyKey}:verification`,
        evidence: {},
        reason: 'WORKER_ARTIFACT_MISSING',
      };
    }
    const artifacts = await Promise.all(refs.map(async (ref) => {
      const raw = await fs.readFile(parseArtifactRef(this.dataRoot, ref), 'utf8');
      const envelope = JSON.parse(raw) as ContractArtifactEnvelope;
      if (
        envelope.schemaVersion !== '1.0.0'
        || envelope.runId !== input.run.runId
        || envelope.workItemId !== input.workItem.id
        || envelope.attemptId !== input.attempt.attemptId
      ) {
        throw new Error('ARTIFACT_SCOPE_MISMATCH');
      }
      extractJsonObject(envelope.content);
      return { ref, contentHash: sha256(raw) };
    }));
    return {
      status: 'passed',
      artifactRefs: refs,
      resultRef: `${input.idempotencyKey}:verification`,
      evidence: { artifacts },
    };
  }
}

export const artifactEvidenceSchema: VersionedEvidenceSchema = {
  ref: ORIGINOS_ARTIFACT_EVIDENCE_SCHEMA_REF,
  validate({ candidate }) {
    const artifacts = candidate.evidence['artifacts'];
    return Array.isArray(artifacts) && artifacts.length > 0
      ? { valid: true }
      : { valid: false, reason: 'Artifact evidence is empty' };
  },
};

export function factReference(value: unknown): CanonicalFactReference {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new TypeError('Invalid input fact reference');
  }
  const record = value as Record<string, unknown>;
  const required = [
    'ontologyId',
    'ontologyVersion',
    'conceptId',
    'factTypeId',
    'factId',
    'factVersion',
  ] as const;
  for (const field of required) {
    if (typeof record[field] !== 'string' || !(record[field] as string).trim()) {
      throw new TypeError(`Invalid input fact reference ${field}`);
    }
  }
  return record as unknown as CanonicalFactReference;
}

export function outputDraft(value: unknown): CanonicalActionOutputDraft {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new TypeError('Invalid action output');
  }
  const record = value as Record<string, unknown>;
  if (
    typeof record['factId'] !== 'string'
    || typeof record['factTypeId'] !== 'string'
    || !record['value']
    || typeof record['value'] !== 'object'
    || Array.isArray(record['value'])
    || !record['source']
    || typeof record['source'] !== 'object'
    || Array.isArray(record['source'])
  ) {
    throw new TypeError('Invalid action output');
  }
  const source = record['source'] as Record<string, unknown>;
  if (
    !['interview', 'manual', 'import', 'runtime'].includes(String(source['sourceType']))
    || typeof source['sourceId'] !== 'string'
  ) {
    throw new TypeError('Invalid action output source');
  }
  return record as unknown as CanonicalActionOutputDraft;
}

export class ArtifactOutcomeDrafts implements FrozenOutcomeDraftPort {
  private readonly store: CanonicalOntologyStore;

  constructor(private readonly dataRoot: string) {
    this.store = new CanonicalOntologyStore(dataRoot);
  }

  private async resolvedInputFactRefs(
    input: Parameters<FrozenOutcomeDraftPort['resolve']>[0],
  ): Promise<readonly CanonicalFactReference[]> {
    const selected = new Map<string, { ref: CanonicalFactReference; revision: number }>();
    const remember = (ref: CanonicalFactReference, revision: number): void => {
      const key = [
        ref.ontologyId,
        ref.ontologyVersion,
        ref.conceptId,
        ref.factTypeId,
        ref.factId,
      ].join('\u0000');
      const current = selected.get(key);
      if (!current || revision > current.revision) selected.set(key, { ref, revision });
    };
    for (const raw of input.workItem.inputRefs) {
      const exact = parseOntologyFactRef(raw);
      if (exact) remember(exact, Number.MAX_SAFE_INTEGER);
    }

    const requiredTypeIds = new Set(input.workItem.inputRefs.filter((raw) =>
      !raw.startsWith('artifact://') && parseOntologyFactRef(raw) === null));
    if (requiredTypeIds.size === 0) {
      return [...selected.values()].map(({ ref }) => ref);
    }

    const upstreamFactKeys = new Set<string>();
    const upstreamFactTypeIds = new Set<string>();
    for (const dependencyId of input.workItem.dependsOn) {
      const dependency = input.run.workItems.find(({ id }) => id === dependencyId);
      for (const artifactRef of dependency?.attempts.at(-1)?.workerReceipt?.outputRefs ?? []) {
        if (!artifactRef.startsWith('artifact://')) continue;
        const raw = await fs.readFile(parseArtifactRef(this.dataRoot, artifactRef), 'utf8');
        const envelope = JSON.parse(raw) as ContractArtifactEnvelope;
        const result = extractJsonObject(envelope.content);
        const outcome = result['outcome'];
        if (!outcome || typeof outcome !== 'object' || Array.isArray(outcome)) continue;
        const outputs = (outcome as Record<string, unknown>)['outputs'];
        if (!Array.isArray(outputs)) continue;
        for (const output of outputs) {
          if (!output || typeof output !== 'object' || Array.isArray(output)) continue;
          const record = output as Record<string, unknown>;
          if (typeof record['factTypeId'] !== 'string' || typeof record['factId'] !== 'string') {
            continue;
          }
          upstreamFactTypeIds.add(record['factTypeId']);
          upstreamFactKeys.add(`${record['factTypeId']}\u0000${record['factId']}`);
        }
      }
    }

    const incomingBindings = input.run.contract.topology.edges
      .filter(({ toNodeId }) => toNodeId === input.workItem.designNodeId)
      .map(({ factType }) => factType);
    const externalBindings = input.run.contract.topology.externalInputs;
    for (const fact of await this.store.readFacts(input.run.projectId)) {
      if (!requiredTypeIds.has(fact.ref.factTypeId)) continue;
      const binding = [...incomingBindings, ...externalBindings].find(({ factTypeId }) =>
        factTypeId === fact.ref.factTypeId);
      if (!binding
        || binding.ontologyId !== fact.ref.ontologyId
        || binding.ontologyVersion !== fact.ref.ontologyVersion
        || binding.conceptId !== fact.ref.conceptId) continue;
      if (upstreamFactTypeIds.has(fact.ref.factTypeId)
        && !upstreamFactKeys.has(`${fact.ref.factTypeId}\u0000${fact.ref.factId}`)) continue;
      remember(fact.ref, fact.revision);
    }
    return [...selected.values()]
      .map(({ ref }) => ref)
      .sort((left, right) => left.factTypeId.localeCompare(right.factTypeId)
        || left.factId.localeCompare(right.factId));
  }

  async resolve(input: Parameters<FrozenOutcomeDraftPort['resolve']>[0]): Promise<FrozenOutcomeDraft> {
    const ref = input.workerReceipt.outputRefs.find((candidate) => candidate.startsWith('artifact://'));
    if (!ref) {throw new Error('OUTCOME_ARTIFACT_MISSING');}
    const raw = await fs.readFile(parseArtifactRef(this.dataRoot, ref), 'utf8');
    const envelope = JSON.parse(raw) as ContractArtifactEnvelope;
    const result = extractJsonObject(envelope.content);
    const outcome = result['outcome'];
    if (!outcome || typeof outcome !== 'object' || Array.isArray(outcome)) {
      throw new Error('OUTCOME_DRAFT_MISSING');
    }
    const draft = outcome as Record<string, unknown>;
    if (
      typeof draft['actionId'] !== 'string'
      || !Array.isArray(draft['inputFactRefs'])
      || !Array.isArray(draft['outputs'])
      || !Number.isSafeInteger(draft['expectedRevision'])
      || (draft['expectedRevision'] as number) < 0
      || (draft['currentStateId'] !== undefined
        && draft['currentStateId'] !== null
        && typeof draft['currentStateId'] !== 'string')
    ) {
      throw new Error('OUTCOME_DRAFT_INVALID');
    }
    const rawOutputs = draft['outputs'] as unknown[];
    const directOutputs = rawOutputs.every((output) =>
      Boolean(output && typeof output === 'object' && !Array.isArray(output)
        && typeof (output as Record<string, unknown>)['factId'] === 'string'));
    let outputs: CanonicalActionOutputDraft[];
    let expectedRevision = draft['expectedRevision'] as number;
    if (directOutputs) {
      outputs = rawOutputs.map(outputDraft);
    } else {
      const stored = await this.store.readOntology(input.run.projectId);
      if (!stored) {throw new Error('OUTCOME_ONTOLOGY_MISSING');}
      const facts = await this.store.readFacts(input.run.projectId);
      const revisions = new Set<number>();
      outputs = rawOutputs.flatMap((output) => {
        if (!output || typeof output !== 'object' || Array.isArray(output)) {
          throw new Error('OUTCOME_DRAFT_INVALID');
        }
        const record = output as Record<string, unknown>;
        const factTypeRef = record['factType'];
        const instanceIds = record['instanceIds'];
        if (!factTypeRef || typeof factTypeRef !== 'object' || Array.isArray(factTypeRef)
          || !Array.isArray(instanceIds)) {
          throw new Error('OUTCOME_DRAFT_INVALID');
        }
        const ref = factTypeRef as Record<string, unknown>;
        const factTypeId = typeof ref['factTypeId'] === 'string' ? ref['factTypeId'] : '';
        const factType = stored.data.factTypes.find(({ id }) => id === factTypeId);
        if (!factType
          || ref['ontologyId'] !== stored.data.id
          || ref['ontologyVersion'] !== stored.data.version
          || ref['conceptId'] !== factType.conceptId) {
          throw new Error('OUTCOME_FACT_TYPE_MISMATCH');
        }
        return instanceIds.map((value) => {
          if (typeof value !== 'string' || !value.trim()) {
            throw new Error('OUTCOME_INSTANCE_REFERENCE_INVALID');
          }
          const instance = stored.data.instances.find(({ id }) => id === value);
          if (!instance || instance.conceptId !== factType.conceptId) {
            throw new Error(`OUTCOME_INSTANCE_NOT_FOUND:${value}`);
          }
          const revision = facts.reduce((latest, fact) =>
            fact.ref.factId === instance.id ? Math.max(latest, fact.revision) : latest, 0);
          revisions.add(revision);
          return {
            factId: instance.id,
            factTypeId,
            value: { ...instance.data },
            source: { sourceType: 'runtime' as const, sourceId: input.workItem.id },
          };
        });
      });
      if (revisions.size !== 1) {
        throw new Error('OUTCOME_INSTANCE_REVISION_AMBIGUOUS');
      }
      expectedRevision = revisions.values().next().value ?? 0;
    }
    const declaredInputFactRefs = draft['inputFactRefs'].map(factReference);
    const ledgerInputFactRefs = await this.resolvedInputFactRefs(input);
    return {
      actionId: draft['actionId'],
      ...(typeof draft['currentStateId'] === 'string'
        ? { currentStateId: draft['currentStateId'] }
        : {}),
      inputFactRefs: ledgerInputFactRefs.length > 0
        ? ledgerInputFactRefs
        : declaredInputFactRefs,
      outputs,
      expectedRevision,
    };
  }
}

export class ParentSessionHitl implements WorkItemHitlPort {
  constructor(private readonly sessions: ProjectContractSessionPort) {}

  async open(input: HitlOpenInput): Promise<void> {
    const sessionId = input.request.parentSessionId;
    if (!sessionId) {throw new Error('PARENT_SESSION_REQUIRED');}
    const updated = await this.sessions.addMessage(
      sessionId,
      {
        role: 'assistant',
        content: JSON.stringify({
          type: 'work_item_hitl',
          requestId: input.request.requestId,
          runId: input.run.runId,
          workItemId: input.request.workItemId,
          question: input.request.question,
          options: input.request.options,
        }),
        metadata: {
          collaborationRunId: input.run.runId,
          hitlRequestId: input.request.requestId,
        },
      },
      input.run.projectId,
    );
    if (!updated) {throw new Error('PARENT_SESSION_UNAVAILABLE');}
  }
}
