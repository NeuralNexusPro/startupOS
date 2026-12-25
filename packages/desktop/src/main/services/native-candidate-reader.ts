import { createHash } from 'node:crypto';
import path from 'node:path';
import { z } from 'zod';
import { collaborationIdPattern } from '@originos/core/lib/features/agent-collaboration/editor';
import type {
  StandaloneItemScope, StandaloneItemSessionCall, StandaloneItemSessionFile, StandaloneItemSessionReader,
} from '@originos/core/modules/collaboration-runtime/facade';
import { candidateFiles } from './native-candidate-files';

// Native record namespace, independent of the installed Agent's ID and tool names.
const namespace = 'engine3d';
// These are the two ordinary export contracts that carry an operation receipt and quality audit.
export const candidatePairTools = Object.freeze([
  'engine3d_execute_staged_quality_chain', 'engine3d_execute_quality_chain',
]);

/** An incomplete export blocks managed-file fallback. Shape alone never authorizes native delivery. */
export function hasCandidateExport({ toolName, details }: StandaloneItemSessionCall): boolean {
  if (candidatePairTools.includes(toolName) || toolName === 'engine3d_build_candidate') return true;
  if (!details || typeof details !== 'object' || !('deliverables' in details)) return false;
  const files = details.deliverables;
  return !!files && typeof files === 'object' && ('glb' in files || 'step' in files);
}
const expectedFiles = Object.freeze(['model.glb', 'model.step', 'quality.json']);
const id = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/).refine(value => !value.includes('..'));
const build = z.string().regex(/^[a-f0-9]{32}$/);
const sha256 = z.string().regex(/^sha256:[a-f0-9]{64}$/);
const auditDigest = z.string().regex(/^(sha256:)?[a-f0-9]{64}$/).transform(value => value.replace(/^sha256:/, ''));
const descriptor = z.object({
  projectId: id, operationId: id, buildId: build, artifactId: id, status: z.literal('unverified_candidate'),
  byteLength: z.number().int().safe().positive(), sha256, downloadUrl: z.string(),
});
const delivery = z.object({
  ok: z.literal(true),
  source: z.object({ inputArtifactId: id, originalName: z.string(), sha256 }),
  operationReceipt: z.object({ replayed: z.literal(false) }),
  evidence: z.object({
    kind: z.literal('operation-receipt'), operationId: id, buildId: build, status: z.literal('unverified_candidate'),
  }).optional(),
  workflow: z.object({ result: z.object({
    build_id: build, visual_review: z.unknown(),
    quality_audit: z.object({
      build_id: build, source_sha256: auditDigest, glb_sha256: auditDigest, step_sha256: auditDigest,
      status: z.string().refine(value => !!value.trim()),
    }).passthrough(),
  }) }),
  deliverables: z.object({
    glb: descriptor.extend({ kind: z.literal('glb') }), step: descriptor.extend({ kind: z.literal('step') }),
  }).strict(),
});

// Reopened receipts contain the real call, not the reader's grant name. Recheck that exact inventory.
export function matchesCandidatePair(scope: StandaloneItemScope, approved: readonly string[]): boolean {
  const result = scope.sessionResult;
  return !!result && approved.includes(result.toolName) && build.safeParse(result.buildId).success
    && result.files.length === expectedFiles.length && result.files.every((file, index) =>
      file.displayName === expectedFiles[index] && file.toolName === result.toolName
      && file.callId === scope.toolCallId && file.detailsDigest === result.detailsDigest);
}

interface ReaderGrant {
  readonly agentId: string;
  readonly definitionId: string;
  readonly toolName: string;
  readonly resultTools: readonly string[];
  current(): boolean;
}

/** Map only the terminal native export receipt. Core owns the confirmed attempt and live call history. */
export function createCandidatePairReader(grant: ReaderGrant): StandaloneItemSessionReader {
  const { agentId, definitionId, toolName, current } = grant;
  const approved = new Set(grant.resultTools);
  return async ({ attempt, calls, input, agentBaseDir, dataRoot, signal }) => {
    try {
      signal.throwIfAborted();
      const { sessionId } = attempt;
      if (!current() || attempt.userId !== 'default' || attempt.executionMode !== 'agent-session-v1'
        || attempt.definitionId !== definitionId || attempt.toolName !== toolName || attempt.assignedAgentId !== agentId
        || !collaborationIdPattern.test(agentId) || !/^acb-[a-f0-9]{32}$/.test(sessionId)
        || agentBaseDir !== path.join(dataRoot, 'agents', agentId) || attempt.digest !== input.digest
        || !/^[a-f0-9]{64}$/.test(input.version)) return null;
      // A failed or replayed later export cannot fall back to an earlier candidate.
      const call = calls.findLast(event => approved.has(event.toolName));
      if (!call || call.isError !== false || !call.callId || calls.filter(event => event.callId === call.callId).length !== 1) {
        return null;
      }
      const { source, evidence, workflow: { result }, deliverables: { glb, step } } = delivery.parse(call.details);
      const { build_id: buildId, quality_audit: audit, visual_review } = result;
      const { projectId, operationId } = glb;
      if (evidence && (evidence.operationId !== operationId || evidence.buildId !== buildId)) return null;
      if (source.originalName !== input.displayName || source.sha256 !== 'sha256:' + input.digest
        || audit.source_sha256 !== input.digest || audit.build_id !== buildId || glb.buildId !== buildId
        || step.buildId !== buildId || step.projectId !== projectId || step.operationId !== operationId
        || glb.sha256 !== 'sha256:' + audit.glb_sha256 || step.sha256 !== 'sha256:' + audit.step_sha256
        || visual_review === undefined) return null;

      const pins = candidateFiles(dataRoot, signal, current);
      const registry = path.join(dataRoot, 'agents', namespace);
      const owner = { version: 1, sessionId, entryId: namespace, projectId };
      await pins.metadata(path.join(registry, 'current-inputs', sessionId + '.json'), {
        version: 1, inputArtifactId: source.inputArtifactId,
      });
      await pins.metadata(path.join(registry, 'input-registry', source.inputArtifactId + '.json'), {
        ...owner, ...source, byteLength: input.bytes,
      });
      const provenance = { toolName: call.toolName, callId: call.callId, inputDigest: input.digest, buildId };
      const files: StandaloneItemSessionFile[] = [];
      for (const file of [glb, step]) {
        const { kind, artifactId, downloadUrl, ...record } = file;
        const fileName = artifactId + '.' + kind;
        if (artifactId !== 'candidate-' + buildId + (kind === 'step' ? '-step' : '')
          || downloadUrl !== ['/api/sandbox/apps/agents', agentId, 'viewer', sessionId, fileName].join('/')) return null;
        const folder = path.join(dataRoot, 'projects', projectId, namespace, 'candidates', buildId, artifactId);
        await pins.metadata(path.join(folder, 'artifact.json'), { ...owner, ...record, kind, artifactId, fileName });
        const content = await pins.exported(path.join(agentBaseDir, 'viewer', sessionId, fileName),
          path.join(folder, fileName), file.byteLength, file.sha256.slice(7));
        files.push({ ...provenance, ...content, displayName: 'model.' + kind });
      }
      // Preserve the Agent's own decision verbatim. The report consumer requires unprefixed digests.
      const quality = Buffer.from(JSON.stringify({
        ...audit, displayName: input.displayName, digest: input.digest, buildId, quality: audit.status,
        glbSha256: audit.glb_sha256, stepSha256: audit.step_sha256, visual_review,
      }));
      if (quality.length > 1024 * 1024) return null;
      files.push({
        ...provenance, displayName: 'quality.json', bytes: quality.length,
        digest: createHash('sha256').update(quality).digest('hex'),
        async *read() { await pins.recheck(); yield Buffer.from(quality); await pins.recheck(); },
      });
      await pins.recheck();
      return { attempt, stopped: true, source: provenance, expectedFiles, files };
    } catch {
      signal.throwIfAborted();
      return null;
    }
  };
}
