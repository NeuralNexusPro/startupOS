import { createHash, randomUUID } from 'node:crypto';
import { link, mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { StandaloneItemAttempt, StandaloneItemSessionReader } from '@originos/core/modules/collaboration-runtime/facade';
import { afterEach, expect, it } from 'vitest';
import { createCandidatePairReader, matchesCandidatePair } from '../native-candidate-reader';

const sha = (value: string | Buffer) => createHash('sha256').update(value).digest('hex');
const tmp: string[] = [];
afterEach(async () => {
  await Promise.all(tmp.splice(0).map(dir => rm(dir, { recursive: true, force: true })));
});

async function setup() {
  const dataRoot = await realpath(await mkdtemp(path.join(tmpdir(), 'native-pair-')));
  tmp.push(dataRoot);
  const agentId = 'ordinary';
  const agentBaseDir = path.join(dataRoot, 'agents', agentId);
  const sessionId = 'acb-' + randomUUID().replaceAll('-', '');
  const input = { displayName: '图纸.dxf', bytes: 3, digest: sha('abc'), version: sha('original') };
  const toolName = 'test-reader';
  const attempt: StandaloneItemAttempt = {
    definitionId: 'flow', runId: 'run', workItemId: 'run:parent', itemId: 'item-' + sha('id'),
    attemptId: 'attempt', claimOperationId: 'claim', itemRevision: 1, userId: 'default', assignedAgentId: agentId,
    sessionId, toolName, executionMode: 'agent-session-v1', batchId: 'batch', manifestDigest: sha('manifest'),
    input: { kind: 'directory', ref: 'grant' }, sourceKey: sha('key'), inputRef: 'row', digest: input.digest,
  };
  let enabled = true;
  const read: StandaloneItemSessionReader = createCandidatePairReader({
    agentId, definitionId: 'flow', toolName, resultTools: ['export_pair'], current: () => enabled,
  });
  const source = { originalName: input.displayName, sha256: 'sha256:' + input.digest, inputArtifactId: String(randomUUID()) };
  const buildId = 'b'.repeat(32);
  const projectId = 'project-one';
  const viewer = path.join(agentBaseDir, 'viewer', sessionId);
  const registry = path.join(dataRoot, 'agents/engine3d');
  const pointer = path.join(registry, 'current-inputs', sessionId + '.json');
  await Promise.all([viewer, path.dirname(pointer), path.join(registry, 'input-registry')].map(dir => mkdir(dir, { recursive: true })));
  await writeFile(pointer, JSON.stringify({ version: 1, inputArtifactId: source.inputArtifactId }));
  await writeFile(path.join(registry, 'input-registry', source.inputArtifactId + '.json'), JSON.stringify({
    ...source, version: 1, sessionId, entryId: 'engine3d', projectId, byteLength: input.bytes,
  }));
  const bytes = { glb: 'glTF synthetic payload', step: 'ISO-10303-21; synthetic payload' };
  async function publish(kind: 'glb' | 'step') {
    const artifactId = 'candidate-' + buildId + (kind === 'step' ? '-step' : '');
    const fileName = artifactId + '.' + kind;
    const details = {
      kind, projectId, operationId: 'accepted-op', buildId, artifactId, status: 'unverified_candidate',
      byteLength: bytes[kind].length, sha256: 'sha256:' + sha(bytes[kind]),
      downloadUrl: '/api/sandbox/apps/agents/' + agentId + '/viewer/' + sessionId + '/' + fileName,
    };
    const dir = path.join(dataRoot, 'projects', projectId, 'engine3d/candidates', buildId, artifactId);
    await mkdir(dir, { recursive: true });
    const original = path.join(dir, fileName);
    const exported = path.join(viewer, fileName);
    const metadata = path.join(dir, 'artifact.json');
    await writeFile(original, bytes[kind]);
    await link(original, exported);
    await writeFile(metadata, JSON.stringify({ version: 1, entryId: 'engine3d', ...details, sessionId, fileName }));
    return { original, exported, metadata, details };
  }
  const glb = await publish('glb');
  const step = await publish('step');
  const audit = { build_id: buildId, source_sha256: input.digest, glb_sha256: sha(bytes.glb), step_sha256: sha(bytes.step),
    status: 'review_requested', finding: 'as supplied' };
  const result = { build_id: buildId, quality_audit: audit, visual_review: { status: 'pending' } };
  const details = { ok: true, source, operationReceipt: { replayed: false }, workflow: { result },
    evidence: { kind: 'operation-receipt', operationId: glb.details.operationId, buildId, status: glb.details.status },
    deliverables: { glb: glb.details, step: step.details } };
  const call = { toolName: 'export_pair', callId: 'live-call', details, isError: false };
  const request: Parameters<StandaloneItemSessionReader>[0] = {
    attempt, input, calls: [{ ...call, toolName: 'inspect', callId: 'first', details: { ok: true } }, call],
    agentBaseDir, dataRoot, signal: new AbortController().signal,
  };
  return { read, request, details, result, call, bytes, glb, step, pointer, revoke: () => { enabled = false; } };
}

it('C7 maps the real two-link export contract and preserves the supplied audit without grading', async () => {
  const { read, request, bytes, result } = await setup();
  const group = await read(request);
  expect(group).toMatchObject({ attempt: request.attempt, stopped: true, source: {
    toolName: 'export_pair', callId: 'live-call', inputDigest: request.input.digest, buildId: result.build_id,
  } });
  expect(group!.expectedFiles).toEqual(['model.glb', 'model.step', 'quality.json']);
  const contents = await Promise.all(group!.files.map(async file => {
    const value = Buffer.concat(await Array.fromAsync(file.read()));
    expect(file).toMatchObject({ ...group!.source, bytes: value.length, digest: sha(value) });
    return value.toString();
  }));
  expect(contents.slice(0, 2)).toEqual([bytes.glb, bytes.step]);
  expect(JSON.parse(contents[2]!)).toEqual({ ...result.quality_audit, displayName: request.input.displayName,
    digest: request.input.digest, buildId: result.build_id, quality: 'review_requested', glbSha256: sha(bytes.glb),
    stepSha256: sha(bytes.step), visual_review: result.visual_review });
});

it.each(['replay', 'foreign-session', 'source', 'name', 'operation', 'project', 'audit', 'build', 'missing', 'metadata',
  'unapproved', 'failed', 'stale', 'preview', 'bytes', 'sibling', 'external-link', 'symlink', 'revoked'])(
  'C9 rejects %s without returning a partial result', async fault => {
    const { read, request, call, details, result, glb, step, pointer, revoke } = await setup();
    if (fault === 'replay') details.operationReceipt.replayed = true;
    if (fault === 'foreign-session') glb.details.downloadUrl = glb.details.downloadUrl.replace(request.attempt.sessionId, 'previous');
    if (fault === 'source') details.source.sha256 = 'sha256:' + sha('other');
    if (fault === 'name') details.source.originalName = 'other.dxf';
    if (fault === 'operation') glb.details.operationId = 'other';
    if (fault === 'project') step.details.projectId = 'other';
    if (fault === 'audit') result.quality_audit.step_sha256 = sha('other');
    if (fault === 'build') result.build_id = 'c'.repeat(32);
    if (fault === 'missing') await rm(step.exported);
    if (fault === 'metadata') await writeFile(step.metadata, '{}');
    if (fault === 'unapproved') call.toolName = 'preview';
    if (fault === 'failed') call.isError = true;
    if (fault === 'stale') await writeFile(pointer, JSON.stringify({ version: 1, inputArtifactId: 'other' }));
    if (fault === 'preview') Object.assign(call, { details: { ok: true, presentationAction: {} } });
    if (fault === 'bytes') await writeFile(glb.original, 'x'.repeat(glb.details.byteLength));
    if (fault === 'sibling') Object.assign(request, { agentBaseDir: path.join(request.dataRoot, 'agents/other') });
    if (fault === 'external-link') {
      await rm(glb.original);
      await link(glb.exported, path.join(request.dataRoot, 'unrelated'));
    }
    if (fault === 'symlink') { await rm(step.exported); await symlink(step.original, step.exported); }
    if (fault === 'revoked') revoke();
    expect(await read(request)).toBeNull();
  });

it.each(['replace', 'revoke', 'pointer'])('C9 rechecks the pinned group while streaming after %s', async fault => {
  const { read, request, bytes, glb, revoke, pointer } = await setup();
  const group = await read(request);
  expect(group).toBeTruthy();
  if (fault === 'replace') { await rm(glb.exported); await writeFile(glb.exported, bytes.glb); }
  if (fault === 'revoke') revoke();
  if (fault === 'pointer') await writeFile(pointer, '{}');
  await expect(Array.fromAsync(group!.files[0]!.read())).rejects.toThrow();
});

it('C9 does not reuse a previous successful group after a later replay, conflicting evidence or cancellation', async () => {
  const { read, request, call, details } = await setup();
  const calls = [...request.calls, { ...call, callId: 'next', details: { ...details, operationReceipt: { replayed: true } } }];
  expect(await read({ ...request, calls })).toBeNull();
  expect(await read({ ...request, calls: [...request.calls, call] })).toBeNull();
  const wrong = { ...details.evidence, operationId: 'different' };
  expect(await read({ ...request, calls: [{ ...call, details: { ...details, evidence: wrong } }] })).toBeNull();
  await expect(read({ ...request, signal: AbortSignal.abort() })).rejects.toThrow();
});

it('C9 excludes a third link, metadata symlinks and traversal in tool-owned fields', async () => {
  const { read, request, glb, step, details } = await setup();
  const elsewhere = path.join(request.dataRoot, 'extra');
  await link(glb.original, elsewhere);
  expect(await read(request)).toBeNull();
  await rm(elsewhere);
  const id = details.source.inputArtifactId;
  details.source.inputArtifactId = '../' + id;
  expect(await read(request)).toBeNull();
  details.source.inputArtifactId = id;
  await rm(step.metadata);
  await symlink(glb.metadata, step.metadata);
  expect(await read(request)).toBeNull();
});

it('C9 reauthorizes the complete receipt from the actual tool and call on recovery', async () => {
  const { read, request } = await setup();
  const group = (await read(request))!;
  const { callId, toolName, buildId } = group.source;
  const detailsDigest = sha(JSON.stringify(request.calls.at(-1)!.details));
  const file = (displayName: string) => ({ displayName, callId, toolName, detailsDigest });
  const files: [ReturnType<typeof file>, ...ReturnType<typeof file>[]] = [
    file(group.expectedFiles[0]!), ...group.expectedFiles.slice(1).map(file),
  ];
  const scope = { ...request.attempt, toolCallId: callId, sessionResult: { buildId, detailsDigest, toolName, files } };
  expect(matchesCandidatePair(scope, [toolName])).toBe(true);
  expect(matchesCandidatePair(scope, [request.attempt.toolName])).toBe(false);
  expect(matchesCandidatePair({ ...scope, toolCallId: 'replayed' }, [toolName])).toBe(false);
  files.pop();
  expect(matchesCandidatePair(scope, [toolName])).toBe(false);
});

it('C12 selects the declared native export in an isolated workspace, then revalidates the group on reopen', async () => {
  const { createFlowBatchTools } = await import('../flow-batch-tools');
  const { request, call, step } = await setup();
  const { assignedAgentId, toolName } = request.attempt;
  const root = await realpath(await mkdtemp(path.join(tmpdir(), 'registered-pair-')));
  tmp.push(root);
  const installed = path.join(root, 'agents', assignedAgentId);
  await mkdir(path.join(installed, 'runtime'), { recursive: true });
  const native = 'engine3d_execute_quality_chain';
  const tools = '---\nruntimeModule: runtime/bound-session.cjs\nallowedTools: [' + native + ']\n---';
  for (const dir of [installed, request.agentBaseDir]) {
    await writeFile(path.join(dir, 'Agent.md'), assignedAgentId);
    await writeFile(path.join(dir, 'Tool.md'), tools);
  }
  await writeFile(path.join(installed, 'runtime/bound-session.cjs'), 'exports.createTools = async () => []');
  await writeFile(path.join(installed, 'runtime/board.cjs'), 'throw Error("Do not load item board")');
  let fallback = 0;
  const create = () => createFlowBatchTools({
    root, itemTool: toolName, current: () => true, authorizeBatch: async () => null,
    authorizeItem: async scope => ({ scope, inputRoot: root, relativePath: 'drawing.dxf', inputBytes: 3 }),
    readManagedItemSessionResult: async () => { fallback++; return null; },
  }).standaloneItemHost;
  call.toolName = native;
  const group = (await create().readSessionResult(request))!;
  expect(group.expectedFiles).toEqual(['model.glb', 'model.step', 'quality.json']);
  const { buildId, callId } = group.source;
  const detailsDigest = sha(JSON.stringify(call.details));
  const file = (displayName: string) => ({ displayName, callId, toolName: native, detailsDigest });
  const files: [ReturnType<typeof file>, ...ReturnType<typeof file>[]] = [
    file(group.expectedFiles[0]!), ...group.expectedFiles.slice(1).map(file),
  ];
  const scope = { ...request.attempt, toolCallId: callId, sessionResult: { buildId, detailsDigest, toolName: native, files } };
  expect(await create().authorize(scope, 'submit', request.signal)).toBeTruthy();
  expect(await create().authorize(scope, 'read', request.signal)).toBeTruthy();
  files.pop();
  expect(await create().authorize(scope, 'read', request.signal)).toBeNull();
  files.push(file('quality.json'));
  await rm(step.exported);
  expect(await create().readSessionResult(request)).toBeNull();
  await writeFile(path.join(installed, 'Tool.md'), tools.replace(native, 'inspect'));
  expect(await create().authorize(scope, 'read', request.signal)).toBeNull();
  expect(await create().readSessionResult(request)).toBeNull();
  expect(fallback).toBe(0);
});
