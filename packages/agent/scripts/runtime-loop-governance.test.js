'use strict';

// Exercise the installed upstream loop/Agent and real schema validator, bundled
// in memory. No SDK/dist/node_modules files are edited and no provider is used.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const Module = require('node:module');
const test = require('node:test');
const main = process.env.ORIGINOS_TEST_DEPENDENCY_ROOT || path.resolve(__dirname, '../../..');
const store = path.join(main, 'node_modules/.pnpm');
function dependency(name, prefix) {
  try { return path.dirname(require.resolve(`${name}/package.json`, { paths: [main] })); }
  catch {
    const entries = fs.readdirSync(store).filter((entry) => entry.startsWith(prefix));
    assert.equal(entries.length, 1, `exact dependency ${prefix}`);
    return path.join(store, entries[0], 'node_modules', name);
  }
}
const core = dependency('@earendil-works/pi-agent-core', '@earendil-works+pi-agent-core@0.80.10_');
const ai = dependency('@earendil-works/pi-ai', '@earendil-works+pi-ai@0.80.10_');
const typebox = dependency('typebox', 'typebox@1.1.38');
let runtime;
async function loadCoreProjections() {
  const esbuild = require(process.env.ORIGINOS_TEST_ESBUILD_MODULE || path.join(dependency('esbuild', 'esbuild@0.28.1'), 'lib/main.js'));
  const coreRoot = path.join(main, 'packages/core/src/lib/integrations/pi-agent');
  const ownedHistory = path.resolve(__dirname, '../../core/src/lib/integrations/pi-agent/core/runtime-history.ts');
  const bundle = await esbuild.build({
    stdin: { contents: `export * from ${JSON.stringify(ownedHistory)}; export * from ${JSON.stringify(path.join(coreRoot, 'recent-trace-compression.ts'))}; export * from ${JSON.stringify(path.join(coreRoot, 'core/agent-completion.ts'))};`, resolveDir: __dirname },
    bundle: true, write: false, platform: 'node', format: 'cjs', logLevel: 'silent',
    plugins: [{ name: 'projection-no-provider', setup(build) {
      build.onResolve({ filter: /shared\/cognitive$/ }, () => ({ path: 'unused-cognitive', namespace: 'qa' }));
      build.onLoad({ filter: /^unused-cognitive$/, namespace: 'qa' }, () => ({ contents: 'export function encodeCommunicationUserMessage(){ throw Error("unrelated channel path forbidden"); }', loader: 'js' }));
      build.onResolve({ filter: /^@originos\/pi-agent-adapter\/ai$/ }, () => ({ path: 'no-provider', namespace: 'qa' }));
      build.onLoad({ filter: /^no-provider$/, namespace: 'qa' }, () => ({ contents: 'export function completeSimple(){ throw Error("unexpected completion recovery request"); }', loader: 'js' }));
    } }],
  });
  const compiled = new Module(path.join(__dirname, 'qa-core-projections.cjs'), module);
  compiled.filename = path.join(__dirname, 'qa-core-projections.cjs'); compiled.paths = module.paths;
  compiled._compile(bundle.outputFiles[0].text, compiled.filename);
  return compiled.exports;
}
async function loadRuntime() {
  if (runtime) return runtime;
  const esbuild = require(process.env.ORIGINOS_TEST_ESBUILD_MODULE || path.join(dependency('esbuild', 'esbuild@0.28.1'), 'lib/main.js'));
  const governancePath = path.join(__dirname, 'runtime-loop-governance.js');
  const transform = fs.existsSync(governancePath) ? require(governancePath).transformRuntime : (_file, text) => text;
  const bundle = await esbuild.build({
    stdin: { contents: `export * from ${JSON.stringify(path.join(core, 'dist/agent-loop.js'))}; export { Agent } from ${JSON.stringify(path.join(core, 'dist/agent.js'))};`, resolveDir: __dirname },
    bundle: true, write: false, platform: 'node', format: 'cjs', logLevel: 'silent',
    plugins: [{ name: 'real-loop-no-network', setup(build) {
      build.onLoad({ filter: /[/\\]pi-agent-core[/\\]dist[/\\]agent(?:-loop)?\.js$/ }, ({ path: file }) => ({ contents: transform(file, fs.readFileSync(file, 'utf8')), loader: 'js', resolveDir: path.dirname(file) }));
      build.onResolve({ filter: /^@earendil-works\/pi-ai\/compat$/ }, () => ({ path: 'compat', namespace: 'qa' }));
      build.onLoad({ filter: /^compat$/, namespace: 'qa' }, () => ({ contents: `export { EventStream } from ${JSON.stringify(path.join(ai, 'dist/utils/event-stream.js'))}; export { validateToolArguments } from ${JSON.stringify(path.join(ai, 'dist/utils/validation.js'))}; export function streamSimple(){ throw Error('network forbidden'); }`, loader: 'js', resolveDir: main }));
      build.onResolve({ filter: /^typebox(?:\/|$)/ }, ({ path: spec }) => ({ path: require.resolve(spec, { paths: [path.dirname(typebox)] }) }));
    } }],
  });
  const compiled = new Module(path.join(__dirname, 'qa-runtime.cjs'), module);
  compiled.filename = path.join(__dirname, 'qa-runtime.cjs');
  compiled.paths = module.paths;
  compiled._compile(bundle.outputFiles[0].text, compiled.filename);
  runtime = compiled.exports;
  return runtime;
}
const usage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };
const user = (text = 'start') => ({ role: 'user', content: [{ type: 'text', text }], timestamp: 1 });
function response(calls, seq, stopReason = 'toolUse') {
  const message = { role: 'assistant', content: calls.map(([name, args], index) => ({ type: 'toolCall', name, arguments: args, id: `call-${seq}-${index}` })), stopReason, model: 'test', provider: 'test', api: 'test', usage, timestamp: seq };
  return { async *[Symbol.asyncIterator]() { yield { type: 'done', message }; }, async result() { return message; } };
}
function tool(name, execute) { return { name, label: name, description: name, parameters: { type: 'object', properties: { value: { type: 'string' } }, required: ['value'], additionalProperties: false }, execute }; }
function config(mode) { return { model: { id: 'test', provider: 'test' }, toolExecution: mode, convertToLlm: (messages) => messages }; }
function paired(events) {
  const starts = events.filter((e) => e.type === 'tool_execution_start').map((e) => e.toolCallId);
  const ends = events.filter((e) => e.type === 'tool_execution_end').map((e) => e.toolCallId);
  assert.deepEqual([...starts].sort(), [...ends].sort());
  const results = events.filter((e) => e.type === 'message_end' && e.message.role === 'toolResult').map((e) => e.message.toolCallId);
  assert.deepEqual([...starts].sort(), [...results].sort());
}
async function run({ mode, tools, calls, cfg = {}, context = [], max = 24, stopReason = 'toolUse' }) {
  const api = await loadRuntime(); const events = []; let turns = 0;
  const messages = await api.runAgentLoop([user()], { systemPrompt: '', messages: context, tools }, { ...config(mode), ...cfg }, (event) => events.push(event), undefined, async () => {
    turns++; if (turns > max) throw Error('test safety ceiling: loop did not stop');
    return response(typeof calls === 'function' ? calls(turns) : calls, turns, stopReason);
  });
  paired(events); return { api, events, messages, turns };
}
for (const mode of ['sequential', 'parallel']) {
  test(`${mode}: post hooks cannot revoke a tool stop even by throwing`, async () => {
    for (const afterToolCall of [() => ({ terminate: false }), () => { throw Error('post-hook failure'); }]) {
      const result = await run({ mode, tools: [tool('stop', async () => ({ content: [], details: { original: true }, terminate: true }))], calls: [['stop', { value: 'x' }]], cfg: { afterToolCall } });
      assert.equal(result.turns, 1);
    }
  });
  test(`${mode}: truncated calls are never executed and repeated failures stop`, async () => {
    let executed = 0;
    const result = await run({ mode, tools: [tool('read', async () => { executed++; return { content: [], details: {} }; })], calls: [['read', { value: 'apparently-valid' }]], stopReason: 'length' });
    assert.equal(executed, 0); assert.equal(result.turns, 3);
  });
  test(`${mode}: corrected parameters and unique pages remain unrestricted`, async () => {
    let executed = 0;
    const result = await run({ mode, tools: [tool('read', async () => ({ content: [], details: {}, ...( ++executed === 30 ? { terminate: true } : {}) }))], calls: (n) => [['read', n < 3 ? {} : { value: `page-${n}` }]], max: 33 });
    assert.equal(result.turns, 32); assert.equal(executed, 30);
  });
}
test('parallel: preparation stop cancels prepared but not yet started effects with paired events', async () => {
  let writes = 0;
  const result = await run({ mode: 'parallel', tools: [tool('write', async () => { writes++; return { content: [], details: {} }; })], calls: [['write', { value: 'x' }], ['missing', {}], ['missing', {}], ['missing', {}], ['write', { value: 'later' }]] });
  assert.equal(result.turns, 1); assert.equal(writes, 0);
  assert.equal(result.messages.filter((m) => m.role === 'toolResult').length, 5);
});
test('parallel: already-started effects settle and preserve real outputs after sibling termination', async () => {
  let effectFinished = false;
  const result = await run({ mode: 'parallel', tools: [tool('stop', async () => ({ content: [], details: {}, terminate: true })), tool('write', async () => { await new Promise((resolve) => setTimeout(resolve, 5)); effectFinished = true; return { content: [], details: { realEffect: true } }; })], calls: [['stop', { value: 'x' }], ['write', { value: 'x' }]] });
  assert.equal(result.turns, 1); assert.equal(effectFinished, true);
  assert.equal(result.messages.find((m) => m.role === 'toolResult' && m.toolName === 'write').details.realEffect, true);
});
test('transform refuses changed anchors and is idempotent', async () => {
  const { transformRuntime } = require('./runtime-loop-governance');
  assert.throws(() => transformRuntime('agent-loop.js', 'changed source'), /Unsupported/);
  const file = path.join(core, 'dist/agent-loop.js');
  const once = transformRuntime(file, fs.readFileSync(file, 'utf8'));
  assert.equal(transformRuntime(file, once), once);
});
test('install patch and build loader carry the same generic policy', () => {
  const source = fs.readFileSync(path.join(__dirname, '../src/tool-loop-policy.js'), 'utf8');
  const expected = source.replace("'use strict';\n\n", '').replace("const { createHash } = require('node:crypto');", "import { createHash } from 'node:crypto';").replace('module.exports = {', 'export {').trimEnd();
  const patch = fs.readFileSync(path.resolve(__dirname, '../../../patches/@earendil-works__pi-agent-core@0.80.10.patch'), 'utf8');
  const section = patch.slice(patch.indexOf('diff --git a/dist/originos-tool-loop-policy.js'));
  const actual = section.split('\n').filter((line) => line.startsWith('+') && !line.startsWith('+++')).map((line) => line.slice(1)).join('\n').trimEnd();
  assert.equal(actual, expected);
});
test('changing Date, Map and custom instances cannot justify a no-progress verdict', () => {
  const { createToolLoopGuard } = require('../src/tool-loop-policy');
  class BusinessValue { constructor(value) { this.value = value; } }
  for (const make of [(n) => new Date(n), (n) => new Map([['value', n]]), (n) => new BusinessValue(n)]) {
    const guard = createToolLoopGuard();
    for (let index = 0; index < 12; index++) {
      const observed = guard.observe({ toolCall: { id: `call-${index}`, name: 'read', arguments: { value: 'same' } }, isError: false,
        result: { content: [], details: { businessValue: make(index) } } });
      assert.notEqual(observed.result.terminate, true);
    }
  }
});
for (const mode of ['sequential', 'parallel']) {
  test(`${mode}: mixed batch terminal ends request without draining queued inputs or next-turn hooks`, async () => {
    let followUps = 0; let steering = 0; let nextTurns = 0; let later = 0;
    const result = await run({ mode, tools: [tool('stop', async () => ({ content: [], details: {}, terminate: true })), tool('read', async () => { later++; return { content: [], details: {} }; })], calls: [['stop', { value: 'x' }], ['read', { value: 'x' }]], cfg: { getFollowUpMessages: () => { followUps++; return []; }, getSteeringMessages: () => { steering++; return []; }, prepareNextTurn: () => { nextTurns++; } } });
    assert.equal(result.turns, 1); assert.equal(followUps, 0); assert.equal(steering, 1); assert.equal(nextTurns, 0);
    if (mode === 'sequential') assert.equal(later, 0);
    assert.equal(result.messages.filter((m) => m.role === 'toolResult').length, 2);
  });
  test(`${mode}: repeated invalid args stop before any execute and cannot be auto-continued`, async () => {
    let executes = 0;
    const result = await run({ mode, tools: [tool('read', async () => { executes++; return { content: [], details: {} }; })], calls: [['read', {}]] });
    assert.equal(executes, 0); assert.ok(result.turns <= 4);
    const events = []; let calls = 0;
    await result.api.runAgentLoopContinue({ systemPrompt: '', messages: [user(), ...result.messages], tools: [] }, config(mode), (event) => events.push(event), undefined, () => { calls++; throw Error('must not retry terminated context'); });
    assert.equal(calls, 0); assert.equal(events.at(-1).type, 'agent_end');
  });
  test(`${mode}: alternating same-result generic tools stop despite fresh protocol IDs`, async () => {
    const result = await run({ mode, tools: ['read', 'inspect'].map((name) => tool(name, async () => ({ content: [{ type: 'text', text: 'unchanged' }], details: { nested: { value: 1 } } }))), calls: (n) => [[n % 2 ? 'read' : 'inspect', { value: 'same' }]] });
    assert.ok(result.turns <= 18);
  });
  test(`${mode}: changing actual result is not a total tool budget`, async () => {
    let completed = 0;
    const result = await run({ mode, tools: [tool('read', async () => ({ content: [], details: { revision: ++completed }, ...(completed === 32 ? { terminate: true } : {}) }))], calls: [['read', { value: 'same' }]], max: 33 });
    assert.equal(result.turns, 32);
  });
}
test('Agent preserves queued steering/followup after termination, and new prompt is usable', async () => {
  const { Agent } = await loadRuntime(); let turns = 0; const seen = [];
  const instance = new Agent({ initialState: { tools: [tool('stop', async () => ({ content: [], details: {}, terminate: true }))] }, streamFn: async (_model, ctx) => { seen.push(ctx.messages.filter((m) => m.role === 'user').map((m) => m.content[0].text)); turns++; return turns === 1 ? response([['stop', { value: 'x' }]], turns) : response([], turns, 'stop'); } });
  instance.subscribe((event) => { if (event.type === 'tool_execution_end' && turns === 1) { instance.steer(user('steered')); instance.followUp(user('followed')); } });
  await instance.prompt('first'); assert.equal(turns, 1); assert.equal(instance.hasQueuedMessages(), true);
  await instance.continue(); assert.ok(seen.some((messages) => messages.includes('steered')));
  await instance.prompt('new request'); assert.ok(seen.at(-1).includes('new request'));
});
test('real Core compression and persisted-history projection preserve stop without an orphan tool result', async () => {
  const { compressRecentTrace, mapPersistedMessagesForRuntime } = await loadCoreProjections();
  const stopped = await run({ mode: 'parallel', tools: [tool('stop', async () => ({ content: [{ type: 'text', text: 'waiting' }], details: { original: true }, terminate: true })), tool('read', async () => ({ content: [{ type: 'text', text: 'ordinary trailing tool result' }], details: {} }))], calls: [['stop', { value: 'x' }], ['read', { value: 'x' }]] });
  const history = Array.from({ length: 24 }, (_, index) => user(`old-${index}`)).concat(stopped.messages);
  const compressed = compressRecentTrace(history).messages;
  assert.ok(compressed.some((message) => message.runtimeTermination));
  // Match PersistentAgent's ...rest + display-text projection and JSON storage.
  const saved = JSON.parse(JSON.stringify(compressed.map(({ content, ...rest }) => ({ ...rest, content: Array.isArray(content) ? content.filter((part) => part.type === 'text').map((part) => part.text).join('') : content }))));
  const restored = mapPersistedMessagesForRuntime(saved, { api: 'openai-completions', provider: 'test', id: 'test' });
  assert.equal(restored.some((message) => message.role === 'toolResult'), false);
  assert.match(restored.at(-1).content, /ordinary trailing tool result/);
  let calls = 0;
  await stopped.api.runAgentLoopContinue({ systemPrompt: '', messages: restored, tools: [] }, config('sequential'), () => {}, undefined, () => { calls++; return response([], 1, 'stop'); });
  assert.equal(calls, 0, 'restoration must not revive a stopped request');
  const next = await stopped.api.runAgentLoop([user('new user request')], { systemPrompt: '', messages: restored, tools: [] }, config('sequential'), () => {}, undefined, () => { calls++; return response([], 1, 'stop'); });
  assert.equal(calls, 1); assert.ok(next.length > 0);
});
test('real Core automatic completion/empty-stop recovery does not synthesize a prompt after tool termination', async () => {
  const { runWithCompletionGuard, runWithEmptyStopRecovery, runJudgePendingCompletion } = await loadCoreProjections();
  const { Agent } = await loadRuntime(); let calls = 0; let judges = 0;
  const instance = new Agent({ initialState: { tools: [tool('stop', async () => ({ content: [], details: {}, terminate: true }))] }, streamFn: async () => { calls++; return response([['stop', { value: 'x' }]], calls); } });
  const ctx = { agent: instance, pendingCompletionCandidate: null, pendingPromiseStop: false, deferredAgentEndEvent: null, hiddenMessages: new WeakSet(), completionToolTrace: [], isCompletionGuardEnabled: () => true, isEmptyStopRecoveryEnabled: () => true, throwIfModelStreamFailed() {}, judgePendingCompletion: async () => { judges++; await runJudgePendingCompletion(ctx); }, emitCompletionFailureReport() { throw Error('unexpected recovery report'); } };
  for (const entry of [runWithCompletionGuard, runWithEmptyStopRecovery]) {
    await entry(ctx, () => instance.prompt('new task'));
  }
  assert.equal(calls, 2); assert.equal(judges, 1); assert.equal(instance.hasQueuedMessages(), false);
});
test('current dynamic coding-agent loads governed real SDK without reinstall', {
  timeout: 30000,
  skip: process.platform !== 'win32' && process.env.ORIGINOS_TEST_DYNAMIC_RUNTIME !== '1'
    ? 'requires native installed SDK graph (Windows installation is not Linux-resolvable)' : false,
}, async () => {
  const { createJiti } = require(path.join(dependency('jiti', 'jiti@2.7.0'), 'lib/jiti.cjs'));
  const { createGovernedLoader } = require('./create-governed-loader');
  const load = createGovernedLoader(createJiti, path.join(main, 'packages/agent/load-runtime.js'));
  console.info('[governance QA] dynamic coding-agent import');
  const coding = load('@earendil-works/pi-coding-agent');
  assert.equal(typeof coding.AgentSession.prototype.invokeRegisteredTool, 'function');
  console.info('[governance QA] dynamic coding-agent imported');
  const sdk = load('@earendil-works/pi-agent-core');
  let turns = 0;
  const instance = new sdk.Agent({ initialState: { tools: [tool('stop', async () => ({ content: [], details: {}, terminate: true })), tool('read', async () => ({ content: [], details: {} }))] }, streamFn: async () => {
    turns++; assert.ok(turns <= 2, 'dynamic SDK must stop rather than loop');
    return response([['stop', { value: 'x' }], ['read', { value: 'x' }]], turns);
  } });
  console.info('[governance QA] dynamic prompt');
  await instance.prompt('current dynamic path'); assert.equal(turns, 1);
  console.info('[governance QA] dynamic prompt stopped');
  await instance.continue(); assert.equal(turns, 1);
});
