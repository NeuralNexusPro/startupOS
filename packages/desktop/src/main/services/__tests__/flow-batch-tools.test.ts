import { createHash } from 'node:crypto';
import { link, mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type {
  StandaloneBatchCandidate, StandaloneBatchHost, StandaloneBatchScope, StandaloneBatchToolParameters,
  StandaloneBatchUpstream, StandaloneItemAccess, StandaloneItemScope, StandaloneItemSessionReader,
  StandaloneRunExecutionPorts, StandaloneWorkerPort, StandaloneWorkerRequest,
} from '@originos/core/modules/collaboration-runtime/facade';
import { afterEach, expect, it, vi } from 'vitest';
import { createFlowBatchTools } from '../flow-batch-tools';

const execute = vi.hoisted(() => vi.fn<Parameters<StandaloneWorkerPort['execute']>, ReturnType<StandaloneWorkerPort['execute']>>());
type Resolve = StandaloneRunExecutionPorts['resolveIdentity'];
const resolveStandaloneWorkerIdentity = vi.hoisted(() => vi.fn<Parameters<Resolve>, ReturnType<Resolve>>());
vi.mock('@originos/core/modules/collaboration-runtime/facade', () => ({
  originOSStandaloneWorker: { execute }, resolveStandaloneWorkerIdentity,
}));

const folders: string[] = [];
const digest = (text: string) => createHash('sha256').update(text).digest('hex');
const itemTool = 'flow_item_v1';
const sessionId = 'acb-' + 'a'.repeat(32);
const dispatch = 'submit_drawing_manifest';
const native = 'engine3d_execute_staged_quality_chain';
const signal = new AbortController().signal;

afterEach(async () => {
  await Promise.all(folders.splice(0).map(folder => rm(folder, { force: true, recursive: true })));
});

function declaration(tool: string, board = 'runtime/board.cjs') {
  return ['---', 'runtimeModule: runtime/entry.cjs', ...(board ? ['boardRuntimeModule: ' + board] : []),
    'allowedTools: [' + tool + ']', '---'].join('\n');
}

async function fixture() {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), 'flow-batch-tools-')));
  folders.push(root);
  const id = '独立助手.v2';
  const base = path.join(root, 'agents', id);
  const board = path.join(base, 'runtime/board.cjs');
  const tools = path.join(base, 'Tool.md');
  const entry = path.join(base, 'runtime/entry.cjs');
  await mkdir(path.dirname(board), { recursive: true });
  await writeFile(path.join(base, 'Agent.md'), id);
  await writeFile(entry, 'throw Error("Do not load the ordinary runtime from the adapter")');
  await writeFile(board, 'throw Error("Never load a leftover board module")');
  let current = true;
  const candidates: StandaloneBatchCandidate[] = [
    { displayName: 'notes.md', inputRef: 'first', digest: digest('same') },
    { displayName: 'notes.md', inputRef: 'second', digest: digest('same') },
    { displayName: 'unavailable.pdf', inputRef: 'invalid' },
  ];
  const authorizeBatch = vi.fn<Parameters<StandaloneBatchHost['authorize']>, ReturnType<StandaloneBatchHost['authorize']>>(async scope => ({
    scope, input: { kind: 'directory', ref: 'grant' }, batchId: 'batch', listInputs: async () => candidates,
  }));
  const authorizeItem = vi.fn<Parameters<StandaloneItemAccess['authorize']>, ReturnType<StandaloneItemAccess['authorize']>>(async scope => ({
    scope, inputRoot: root, relativePath: 'first', inputBytes: 4,
  }));
  const managed = vi.fn<Parameters<StandaloneItemSessionReader>, ReturnType<StandaloneItemSessionReader>>(async () => null);
  const create = () => createFlowBatchTools({
    root, itemTool, readManagedItemSessionResult: managed, current: () => current, authorizeBatch, authorizeItem,
  });
  const { standaloneBatchHost: batch, standaloneItemHost: item, worker } = create();
  const scope: StandaloneBatchScope = {
    userId: 'default', assignedAgentId: id, runId: 'run', workItemId: 'run:start', sessionId,
    attemptId: 'claim', claimOperationId: 'claim', toolName: batch.toolName, toolCallId: 'call',
  };
  const invocation = async (): Promise<StandaloneBatchToolParameters> => {
    const grant = await batch.authorize(scope, signal);
    if (!grant) throw Error('Missing authorization');
    const rows = await grant.listInputs(signal);
    return { mode: 'manifest-only', source: { ...scope, input: grant.input }, batchId: grant.batchId,
      inputs: rows.map(row => ({ ...row, sourceKey: digest(JSON.stringify(['directory', 'grant', row.inputRef])) })) };
  };
  const collection: StandaloneBatchUpstream = {
    manifest: { schemaVersion: 1, definitionId: 'flow', definitionVersion: 1, runId: 'run', workItemId: 'run:parent',
      roundId: 'round', items: [] },
    recheck: vi.fn(async () => {}), readFile: async () => { throw Error('unused'); },
  };
  const request: StandaloneWorkerRequest = {
    runId: 'run', operationId: 'work', goal: 'goal', finalDeliverable: 'report', artifactRoot: path.join(root, 'artifacts'),
    identity: { entryId: id, entryType: 'agent', agentBaseDir: base },
    item: { assignedAgentId: id, id: 'run:end', deliveryId: 'end', agentType: 'assistant', status: 'running',
      revision: 1, dependsOn: ['run:parent'], outputArtifactRef: 'report', externalInputs: [], inputArtifactRefs: [],
      criteria: [], requiresHitl: false, claimOperationId: 'work' },
    batchUserId: 'default', upstreamArtifacts: [{ name: 'docs', collection }],
  };
  execute.mockResolvedValue({ sessionId, evidenceText: 'done' });
  return { base, board, tools, entry, batch, item, worker, scope, request, invocation, collection, managed,
    authorizeBatch, authorizeItem, create, revoke: () => { current = false; } };
}

it('C12 checks the actual definition before launch without loading item board scripts', async () => {
  const { create, tools, request, revoke } = await fixture();
  const { resolveIdentity } = create();
  const row = { ...request.item, execution: { mode: 'forEach' as const, maxConcurrency: 2 } };
  resolveStandaloneWorkerIdentity.mockResolvedValue(request.identity);
  await writeFile(tools, declaration('old_item_board'));
  expect(await resolveIdentity(row)).toBe(request.identity);
  await writeFile(tools, declaration('old_item_board', '').replace('entry.cjs', 'board.cjs'));
  await expect(resolveIdentity(row)).rejects.toThrow();
  await rm(tools);
  resolveStandaloneWorkerIdentity.mockResolvedValueOnce({ ...request.identity, agentBaseDir: '/other' });
  await expect(resolveIdentity(row)).rejects.toThrow();
  revoke();
  await expect(resolveIdentity(row)).rejects.toThrow();
});

it('C11 issues a stable tool for a plain assistant, retaining distinct authorized refs and explicit exclusions', async () => {
  const { batch, create, invocation } = await fixture();
  expect(batch.toolName).toBe(create().standaloneBatchHost.toolName);
  const params = await invocation();
  const result = await batch.executionTool!.execute('call', params, signal);
  expect(result.details).toEqual({ source: params.source, manifest: {
    schemaVersion: 1, batchId: 'batch', entries: params.inputs.slice(0, 2),
    exclusions: [{ sourceKey: params.inputs[2]!.sourceKey, displayName: 'unavailable.pdf', reason: expect.any(String) }],
  } });
  await expect(batch.executionTool!.execute('call', params, signal)).rejects.toThrow();
});

it.each(['forged', 'scope', 'path', 'input', 'call', 'revoked', 'aborted'])('C11 denies %s manifest arguments', async fault => {
  const { batch, invocation, revoke, create } = await fixture();
  const params = await invocation();
  const tool = (fault === 'forged' ? create().standaloneBatchHost : batch).executionTool!;
  if (fault === 'scope') Object.assign(params.source, { assignedAgentId: '../other' });
  if (fault === 'path') Object.assign(params, { path: '/tmp/private', boardRuntimeModule: 'runtime/entry.cjs' });
  if (fault === 'input') Object.assign(params.inputs[0]!, { inputRef: 'other' });
  if (fault === 'revoked') revoke();
  await expect(tool.execute(fault === 'call' ? 'other' : 'call', params,
    fault === 'aborted' ? AbortSignal.abort() : signal)).rejects.toThrow();
});

it('C11 checks principal, tool and host grant before creating a manifest capability', async () => {
  const { batch, scope, authorizeBatch } = await fixture();
  for (const patch of [{ userId: 'other' }, { toolName: 'old' }, { assignedAgentId: '../other' }]) {
    expect(await batch.authorize({ ...scope, ...patch }, signal)).toBeNull();
  }
  expect(authorizeBatch).not.toHaveBeenCalled();
  authorizeBatch.mockResolvedValue(null);
  expect(await batch.authorize(scope, signal)).toBeNull();
});

it('ACB8-T5 replays a sealed path grant without loading or arming the old dispatch tool', async () => {
  const { batch, scope, invocation, authorizeBatch, tools } = await fixture();
  await writeFile(tools, declaration(dispatch, 'invalid/board.cjs'));
  const listInputs = vi.fn(async () => [{ displayName: '1.bin', inputRef: 'paths-item', digest: digest('one') }]);
  authorizeBatch.mockImplementation(async owner => ({
    scope: owner, input: { kind: 'directory', ref: 'paths-grant' }, batchId: 'paths-grant', listInputs,
  }));
  Object.assign(scope, { toolCallId: `paths-${scope.sessionId}` });
  const params = await invocation();
  expect(params.inputs[0]?.displayName).toBe('1.bin');
  await expect(batch.executionTool!.execute(scope.toolCallId, params, signal)).rejects.toThrow();
  expect(listInputs).toHaveBeenCalledOnce();
});

it('C12 runs the declared manifest-only filter without exposing paths or executing the ordinary module', async () => {
  const { batch, board, tools, invocation } = await fixture();
  await writeFile(tools, declaration(dispatch));
  await writeFile(board, `exports.createBoardTool = async () => ({
    name: '${dispatch}', async execute(call, {mode, source, inputs, batchId}, signal) {
      signal.throwIfAborted();
      if (mode !== 'manifest-only' || call !== source.toolCallId) throw Error();
      return {content: [], details: { source, manifest: {schemaVersion:1, batchId, entries: inputs.slice(0,1),
        exclusions: inputs.slice(1).map(({sourceKey, displayName}) => ({sourceKey, displayName, reason: 'filtered'}))} }};
    }
  })`);
  const params = await invocation();
  const result = await batch.executionTool!.execute('call', params, signal);
  expect(result.details).toMatchObject({ source: params.source, manifest: { entries: [params.inputs[0]],
    exclusions: [{ reason: 'filtered' }, { reason: 'filtered' }] } });
});

it('C11 delegates both ordinary and collection workers directly, even with an undeclared board file', async () => {
  const { worker, request, tools } = await fixture();
  await worker.execute(request);
  expect(execute).toHaveBeenCalledWith(request);
  await writeFile(tools, declaration('convert_invoice'));
  const ordinary = { ...request, batchUserId: undefined, upstreamArtifacts: [] };
  await worker.execute(ordinary);
  expect(execute).toHaveBeenLastCalledWith(ordinary);
});

it('uses ordinary execution for every collection consumer even when the Agent has a board adapter', async () => {
  const { worker, request, tools, revoke } = await fixture();
  await writeFile(tools, declaration('convert_invoice'));
  await worker.execute(request);
  expect(execute).toHaveBeenCalledWith(request);
  revoke();
  await expect(worker.execute(request)).rejects.toThrow();
  expect(execute).toHaveBeenCalledOnce();
});

it.each(['owner', 'directory', 'run', 'user', 'parent', 'item'])('C12 refuses mismatched %s before worker launch', async fault => {
  const { worker, request, collection } = await fixture();
  if (fault === 'owner') Object.assign(request.identity, { entryId: 'elsewhere' });
  if (fault === 'directory') Object.assign(request.identity, { agentBaseDir: '/tmp' });
  if (fault === 'run') collection.manifest.runId = 'different';
  if (fault === 'parent') collection.manifest.workItemId = 'run:other';
  if (fault === 'user') Object.assign(request, { batchUserId: 'other' });
  if (fault === 'item') Object.assign(request.item, { execution: { mode: 'forEach', maxConcurrency: 1 } });
  await expect(worker.execute(request)).rejects.toThrow();
  expect(execute).not.toHaveBeenCalled();
});

it.each(['not-allowed', 'disabled', 'wrong-name', 'missing', 'syntax', 'arbitrary', 'traversal', 'symlink', 'hardlink',
  'linked-tool', 'linked-entry', 'revoked'])('C12 rejects %s adapters without falling back to a generic manifest', async fault => {
  const { board, tools, entry, base, batch, invocation } = await fixture();
  const source = `exports.createBoardTool = async () => ({name: '${fault === 'wrong-name' ? 'other' : dispatch}',
    execute: async () => ({content: [], details: {}})})`;
  await writeFile(tools, declaration(fault === 'not-allowed' ? 'other' : dispatch,
    fault === 'traversal' ? '../board.cjs' : fault === 'arbitrary' ? 'runtime/other.cjs' : undefined));
  if (fault === 'disabled') await writeFile(tools, declaration(dispatch).replace('allowedTools:',
    'disabledTools: [' + dispatch + ']\nallowedTools:'));
  await writeFile(board, fault === 'syntax' ? 'broken syntax' : source);
  if (fault === 'missing') await rm(board);
  const target = path.join(base, '../outside.cjs');
  await writeFile(target, source);
  if (fault === 'arbitrary') await writeFile(path.join(base, 'runtime/other.cjs'), source);
  if (fault === 'symlink' || fault === 'hardlink') {
    await rm(board);
    await (fault === 'symlink' ? symlink : link)(target, board);
  }
  if (fault === 'linked-tool' || fault === 'linked-entry') {
    const file = fault === 'linked-tool' ? tools : entry;
    await rm(file);
    await symlink(target, file);
  }
  const run = async () => {
    const params = await invocation();
    if (fault === 'revoked') await writeFile(tools, declaration('other'));
    return batch.executionTool!.execute('call', params, signal);
  };
  await expect(run()).rejects.toThrow();
});

async function sessionFixture() {
  const state = await fixture();
  const { scope, base, item, managed } = state;
  const dataRoot = path.join(base, '../../isolated');
  const agentBaseDir = path.join(dataRoot, 'agents', scope.assignedAgentId);
  await mkdir(agentBaseDir, { recursive: true });
  await writeFile(path.join(agentBaseDir, 'Agent.md'), scope.assignedAgentId);
  const input = { digest: digest('same'), displayName: 'notes.md', bytes: 4, version: digest('version') };
  const attempt = {
    definitionId: 'flow', runId: 'run', workItemId: 'run:parent', itemId: 'item-' + digest('item'),
    attemptId: 'attempt', claimOperationId: 'claim', itemRevision: 1, userId: 'default',
    assignedAgentId: scope.assignedAgentId, sessionId, toolName: itemTool, executionMode: 'agent-session-v1' as const,
    batchId: 'batch', manifestDigest: digest('manifest'), input: { kind: 'directory' as const, ref: 'grant' },
    sourceKey: digest('source'), inputRef: 'first', digest: input.digest,
  };
  const call = { toolName: 'write_file', callId: 'write', isError: false, details: { ok: true } };
  const request = { dataRoot, agentBaseDir, attempt, input,
    calls: [call] as Parameters<StandaloneItemSessionReader>[0]['calls'][number][], signal };
  const source = { toolName: call.toolName, callId: call.callId, inputDigest: input.digest, buildId: digest('managed') };
  managed.mockResolvedValue({ attempt, source, expectedFiles: ['out.md'], stopped: true, files: [
    { ...source, displayName: 'out.md', bytes: 2, digest: digest('ok'), async *read() { yield Buffer.from('ok'); } },
  ] });
  const detailsDigest = digest('details');
  const receipt: StandaloneItemScope = { ...attempt, toolCallId: call.callId, sessionResult: {
    detailsDigest, toolName: call.toolName, buildId: source.buildId,
    files: [{ toolName: call.toolName, callId: call.callId, displayName: 'out.md', detailsDigest }],
  } };
  return { ...state, read: item.readSessionResult, session: request, receipt };
}

it('C11 routes a clean session to the managed reader, including read, edit, and input-only rechecks', async () => {
  const { item, managed, read, session, receipt, revoke } = await sessionFixture();
  const { attempt } = session;
  expect(item.isSessionReader(read)).toBe(true);
  expect(item.isSessionReader(managed)).toBe(false);
  const result = await read(session);
  expect(result?.expectedFiles).toEqual(['out.md']);
  expect(managed.mock.calls[0]?.[0]).toBe(session);
  expect(await item.authorize({ ...attempt, toolCallId: 'session-input' }, 'execute', signal)).toBeTruthy();
  expect(await item.authorize({ ...attempt, toolCallId: 'resume-input' }, 'read', signal)).toBeTruthy();
  expect(await item.authorize(receipt, 'submit', signal)).toBeTruthy();
  const edited = { toolName: 'edit_file', callId: 'edit', displayName: 'out.md', detailsDigest: digest('edit') };
  expect(await item.authorize({ ...receipt, toolCallId: 'edit', sessionResult: {
    ...receipt.sessionResult!, toolName: edited.toolName, detailsDigest: edited.detailsDigest, files: [edited],
  } }, 'read', signal)).toBeTruthy();
  revoke();
  expect(item.isSessionReader(read)).toBe(false);
  await expect(Array.fromAsync(result!.files[0]!.read())).rejects.toThrow();
  expect(await item.authorize(receipt, 'read', signal)).toBeNull();
  expect(await read(session)).toBeNull();
});

it('ACB8-T5 refuses multi-file grants for a dedicated single-drawing reader before dispatch or promotion', async () => {
  const { item, tools, session, authorizeItem, read, managed } = await sessionFixture();
  const { attempt } = session;
  const scope = { ...attempt, toolCallId: 'session-input' };
  authorizeItem.mockImplementation(async current => ({
    scope: current, inputRoot: session.dataRoot, relativePath: 'first', inputBytes: 4, primaryName: 'first',
    additionalFiles: [{ relativePath: 'second', displayName: 'second', bytes: 4, digest: digest('more') }],
  }));
  expect((await item.authorize(scope, 'execute', signal))?.additionalFiles).toHaveLength(1);
  await writeFile(tools, declaration(native, ''));
  expect(await item.authorize(scope, 'execute', signal)).toBeNull();
  expect(await read(session)).toBeNull();
  expect(managed).not.toHaveBeenCalled();
});

it.each(['user', 'tool', 'mode', 'call', 'file', 'receipt', 'grant', 'late-revocation', 'disabled', 'build', 'extra'])(
  'C11 denies %s on submit and reopen', async fault => {
    const { item, receipt, authorizeItem, revoke, tools } = await sessionFixture();
    if (fault === 'disabled') await writeFile(tools, '---\ndisabledTools: [write_file]\n---');
    if (fault === 'user') Object.assign(receipt, { userId: 'other' });
    if (fault === 'tool') Object.assign(receipt, { toolName: 'legacy' });
    if (fault === 'mode') Object.assign(receipt, { executionMode: undefined });
    if (fault === 'call') Object.assign(receipt, { toolCallId: 'different' });
    if (fault === 'file') Object.assign(receipt.sessionResult!.files[0], { toolName: 'preview' });
    if (fault === 'build') Object.assign(receipt.sessionResult!, { buildId: 'another-format' });
    if (fault === 'extra') {
      const [file] = receipt.sessionResult!.files;
      Object.assign(receipt.sessionResult!, { files: [file, { ...file, displayName: 'draft.md' }] });
    }
    if (fault === 'receipt') Object.assign(receipt, { sessionResult: undefined });
    if (fault === 'grant') authorizeItem.mockResolvedValue(null);
    if (fault === 'late-revocation') authorizeItem.mockImplementation(async scope => {
      revoke();
      return { scope, inputRoot: '/', relativePath: 'other', inputBytes: 4 };
    });
    expect(await item.authorize(receipt, 'submit', signal)).toBeNull();
    expect(await item.authorize(receipt, 'read', signal)).toBeNull();
  });

it.each(['declared', 'failed', 'undeclared', 'revoked', 'wrong-root', 'wrong-owner', 'no-grant', 'incomplete', 'bytes'])(
  'C12 never promotes intermediate writes for %s sessions', async fault => {
    const { read, session, managed, tools, item, receipt, authorizeItem } = await sessionFixture();
    if (fault === 'incomplete') session.calls.unshift({
      toolName: 'other_export', callId: 'pair', isError: false, details: { ok: true, deliverables: { glb: {} } },
    });
    if (fault === 'wrong-root') session.agentBaseDir = path.dirname(session.agentBaseDir);
    if (fault === 'bytes') session.input.bytes++;
    if (fault === 'wrong-owner') session.attempt.userId = 'other';
    if (fault === 'no-grant') authorizeItem.mockResolvedValue(null);
    if (['declared', 'failed', 'revoked'].includes(fault)) {
      await writeFile(tools, declaration(native, ''));
      await writeFile(path.join(session.agentBaseDir, 'Tool.md'), declaration(native, ''));
      expect(await item.authorize(receipt, 'submit', signal)).toBeNull();
      if (fault === 'revoked') await rm(tools);
    }
    if (['failed', 'undeclared'].includes(fault)) {
      session.calls.unshift({ toolName: native, callId: 'export', isError: true, details: { ok: false } });
    }
    expect(await read(session)).toBeNull();
    expect(managed).not.toHaveBeenCalled();
  });

it('C11 captures a real Pi manifest receipt with only the host tool installed and no model-supplied paths', async () => {
  const { request, batch, authorizeBatch } = await fixture();
  const root = path.dirname(request.artifactRoot);
  vi.stubEnv('DATA_ROOT', root);
  try {
    const { Agent } = await import('@originos/pi-agent-adapter');
    const { createStandaloneBatchWorker, isCapturedStandaloneBatchReceipt } = await vi.importActual<
      typeof import('@originos/core/modules/collaboration-runtime/facade')
    >('@originos/core/modules/collaboration-runtime/facade');
    const { agentManager } = await import('@originos/core/lib/features/agent/server');
    const { runId, item, operationId } = request;
    const expectedSessionId = 'acb-' + digest([runId, item.id, operationId].join('\0')).slice(0, 32);
    const seen: string[][] = [];
    const pi = new Agent({
      sessionId: expectedSessionId, initialState: { tools: [] },
      streamFn: (_model, context) => {
        seen.push(context.tools?.map(tool => tool.name) ?? []);
        const call = { type: 'toolCall', id: 'call', name: batch.toolName, arguments: {} };
        const response = seen.length === 1 ? { role: 'assistant', stopReason: 'toolUse', content: [call] }
          : { role: 'assistant', stopReason: 'stop', content: [{ type: 'text', text: 'done' }] };
        return {
          async *[Symbol.asyncIterator]() { yield { type: 'done' }; }, result: async () => response,
        } as unknown as import('@originos/pi-agent-adapter/ai').AssistantMessageEventStream;
      },
    });
    const session = {
      getSessionState: async () => ({ sessionId: expectedSessionId, messages: pi.state.messages }),
      isBusy: () => pi.state.isStreaming, getTools: () => pi.state.tools,
      setTools: (tools: typeof pi.state.tools) => { pi.state.tools = tools; },
      subscribe: pi.subscribe.bind(pi), prompt: (prompt: string) => pi.prompt(prompt),
    } as unknown as NonNullable<ReturnType<typeof agentManager.getAgent>>;
    vi.spyOn(agentManager, 'getOrCreateAgent').mockResolvedValue(session);
    vi.spyOn(agentManager, 'getAgent').mockReturnValue(session);
    const result = await createStandaloneBatchWorker(batch).execute({
      ...request, upstreamArtifacts: [], batchUserId: undefined, onSessionStarted: async () => {},
      shutdown: new AbortController().signal, boardRequest: { requestId: 'request', message: 'path=untrusted' },
      item: { ...item, dependsOn: [], workerAttempts: [{ expectedSessionId, assignedAgentId: item.assignedAgentId,
        attemptId: operationId, claimOperationId: operationId }] },
    });
    expect(seen).toEqual([[batch.toolName]]);
    expect(authorizeBatch).toHaveBeenCalledTimes(1);
    expect(isCapturedStandaloneBatchReceipt(result.batchReceipt)).toBe(true);
    expect(result.batchReceipt?.manifest.entries.map(row => row.inputRef)).toEqual(['first', 'second']);
    expect(result.batchReceipt?.manifest.exclusions).toHaveLength(1);
  } finally { vi.unstubAllEnvs(); }
}, 15000);
