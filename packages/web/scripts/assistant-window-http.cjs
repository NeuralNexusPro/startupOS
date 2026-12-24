#!/usr/bin/env node
// From the repository root, after the Web production build:
// node packages/web/scripts/assistant-window-http.cjs
// Add --private-tool to also require production Next to load the local Agent Tool.md module.
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const fs = require('node:fs/promises');
const path = require('node:path');
const { run, listen, provider, report, bounded } = require('./assistant-window-fixture.cjs');
const { client, denied, checkHistory, closeRef, ref, sessionFile, overlap, toolStage, blockedWork, holdSave, verifyFile } = require('./assistant-window-cases.cjs');

async function* frames(response) {
  assert.match(response.headers.get('content-type'), /text\/event-stream/);
  const decoder = new TextDecoder();
  let buffer = '';
  for await (const bytes of response.body) {
    buffer += decoder.decode(bytes, { stream: true });
    const parts = buffer.split(/\r?\n\r?\n/);
    buffer = parts.pop();
    for (const part of parts) {
      const data = part.split(/\r?\n/).filter(line => line.startsWith('data:')).map(line => line.slice(5)).join('\n');
      if (data) yield JSON.parse(data);
    }
  }
  assert.equal(buffer.trim(), '');
}

function browser(origin) {
  const cookies = new Map();
  function post(body, signal, cookie = [...cookies.values()].join('; ')) {
    return fetch(origin + '/api/agent/sessions/window', {
      method: 'POST', headers: { origin, cookie, 'content-type': 'application/json' },
      body: JSON.stringify(body), signal, redirect: 'error',
    });
  }
  async function invoke(body) {
    const response = await post(body);
    const result = await response.json();
    assert.equal(response.ok, result.success);
    if (result.op === 'issue') {
      const cookie = response.headers.get('set-cookie');
      assert.match(cookie, /HttpOnly/i);
      assert.match(cookie, /SameSite=strict/i);
      assert(!cookie.includes(result.data.windowToken));
      const pair = cookie.split(';')[0];
      assert(![...cookies.values()].some(item => item.split('=')[0] === pair.split('=')[0]));
      cookies.set(result.windowId, pair);
    }
    if (result.data?.outcome === 'closed') {
      assert.match(response.headers.get('set-cookie'), /Max-Age=0/i);
      cookies.delete(result.windowId);
    }
    return result;
  }
  async function send(body) {
    const controller = new AbortController();
    const source = frames(await post(body, controller.signal));
    const next = async () => (await source.next()).value;
    return {
      receipt: await next(), next,
      end: async () => assert.equal(await next(), undefined, 'extra SSE after settled'),
      async disconnect() {
        controller.abort();
        try { await source.return(); }
        catch (error) { if (error.name !== 'AbortError') throw error; }
      },
    };
  }
  async function watch(window, sessionId) {
    const stream = frames(await post({ version: 1, requestId: randomUUID(), op: 'task-watch', window, sessionId }));
    const { value: receipt } = await bounded(stream.next(), 'task-watch');
    assert.equal(receipt.op, 'task-watch');
    assert.equal(receipt.data.execution.status, 'idle');
    return async taskId => {
      const states = [];
      for await (const frame of stream) {
        assert.equal(frame.type, 'agent_task_runtime_state');
        assert.equal(frame.windowId, window.windowId);
        assert.equal(frame.sessionId, sessionId);
        assert.equal(frame.snapshot.sessionId, sessionId);
        assert.doesNotMatch(JSON.stringify(frame), /branchEntries|windowToken|fixture-private/);
        states.push(frame.snapshot.execution);
      }
      assert(states.some(item => item.status === 'running'));
      assert.equal(states.at(-1).status, 'paused');
      assert.equal(states.at(-1).taskId, taskId);
    };
  }
  return { invoke, send, post, cookies, watch };
}

async function waitForStatus(owner, target, accept) {
  return bounded((async () => {
    for (;;) {
      const status = await owner.call('status', { target });
      if (accept(status)) return status;
      assert(!status.saved && !status.code, `unexpected state ${status.state}`);
    }
  })(), 'turn status');
}

async function saveBoundaries(issue, model) {
  const owner = await issue();
  const sessionId = randomUUID();
  const opening = holdSave(sessionId, () => true);
  const created = owner.open(sessionId);
  try {
    await opening.entered();
    denied(await owner.raw('preflight'), 'SESSION_BUSY');
  } finally {
    opening.release();
  }
  await created;
  const turn = await owner.send();
  await turn.delta('暂存');
  const close = await owner.call('preflight');
  const saving = holdSave(turn.target.sessionId, data => data.messages.at(-1).metadata.assistantTurnState === 'stopped');
  try {
    const confirming = owner.confirm(close);
    await saving.entered();
    await turn.model.stopped();
    const timeout = await confirming; // Production stop deadline, not a test sleep.
    assert.equal(timeout.outcome, 'incomplete');
    assert.equal(timeout.results[0].code, 'STOP_TIMEOUT');
    assert.equal((await turn.status()).saved, false);
  } finally {
    saving.release();
  }
  assert.equal((await owner.call('retry', closeRef(close))).outcome, 'closed');
  await turn.settled('stopped', '暂存');
  report('T11 pending create refused preflight, real stop deadline held window until successful retry');

  for (const phase of ['planning', 'continuation']) {
    const task = await issue();
    const { sessionId } = await task.open();
    const count = model.count;
    const save = holdSave(sessionId, data => {
      const execution = data.taskRuntime?.execution;
      return phase === 'planning' ? execution?.status === 'planning'
        : execution?.status === 'running' && execution.continuationCount === 1;
    });
    const started = task.call('task-create', { sessionId, objective: '验收任务' });
    let closed;
    try {
      await save.entered();
      const plan = await task.call('preflight');
      assert.equal(plan.executions.length, 1);
      const target = ref(plan.executions[0]);
      closed = task.confirm(plan);
      await waitForStatus(task, target, status => status.state === 'stopping');
    } finally {
      save.release();
    }
    await started;
    assert.equal((await closed).outcome, 'closed');
    const reopened = await issue();
    await reopened.open(sessionId, true);
    const { execution } = await reopened.call('task-get', { sessionId });
    assert.equal(execution.status, phase === 'planning' ? 'cancelled' : 'paused');
    assert.equal(model.count, count);
    const idle = await reopened.call('preflight');
    assert.deepEqual(idle.executions, []);
    assert.equal((await reopened.confirm(idle)).outcome, 'closed');
    report(`T10 ${phase} publication held, stop observed before release, restored ${execution.status}, no dispatch`);
  }
}

async function exercise(origin, model) {
  const http = browser(origin);
  const issue = () => client(http, model);
  const [owner, sibling] = await Promise.all([issue(), issue()]);
  assert.equal(http.cookies.size, 2);
  const oldCookie = http.cookies.get(owner.identity.windowId);
  const replay = { version: 1, requestId: randomUUID(), op: 'list', window: owner.identity };
  denied(await (await http.post(replay, undefined, http.cookies.get(sibling.identity.windowId))).json(), 'WINDOW_EXPIRED');
  await overlap(owner, sibling, model);
  await toolStage(owner, model);

  const other = await sibling.send('secret-C');
  const partial = await owner.send();
  const early = await owner.send();
  await owner.open();
  const preview = await owner.call('preflight');
  assert.deepEqual(preview.executions.map(ref), [partial.target, early.target]);
  assert.equal(new Set(preview.executions.map(item => item.title)).size, 2);
  assert.deepEqual(await owner.call('preflight'), preview);
  await partial.delta('保留');
  assert.equal((await owner.call('cancel', closeRef(preview))).outcome, 'cancelled');
  for (const turn of [partial, early, other]) turn.model.live();
  report('T09 idle foreground, two distinct background titles, repeated preflight, cancel preserved both');
  const plan = await owner.call('preflight');
  denied(await owner.raw('confirm', { ...closeRef(preview), targets: preview.executions.map(ref) }), 'CLOSE_CHANGED');
  const changed = [partial.target, { ...early.target, streamId: randomUUID() }];
  assert.equal((await owner.call('confirm', { ...closeRef(plan), targets: changed })).outcome, 'reconfirm');
  early.model.live();
  partial.model.live();
  assert.equal((await owner.confirm(plan)).outcome, 'closed');
  await Promise.all([partial.model.stopped(), early.model.stopped(),
    partial.settled('stopped', '保留'), early.settled('stopped', '')]);
  other.model.live();
  denied(await (await http.post(replay, undefined, oldCookie)).json(), 'WINDOW_EXPIRED');
  const count = model.count;
  const reopened = await issue();
  for (const [turn, answer] of [[partial, '保留'], [early, '']]) {
    checkHistory((await reopened.open(turn.target.sessionId, true)).messages, answer, 'stopped');
  }
  const idle = await reopened.call('preflight');
  assert.deepEqual(idle.executions, []);
  assert.equal((await reopened.confirm(idle)).outcome, 'closed');
  assert.equal(model.count, count);
  other.model.finish('独立完成');
  await other.settled('completed', '独立完成');
  report('T06/T10/T11 rejected replay and changed target, stopped before/mid reply, reopened, C completed');

  const retry = await issue();
  const finished = await retry.send();
  const broken = await retry.send();
  await broken.delta('待重试');
  const close = await retry.call('preflight');
  finished.model.finish('自然完成');
  await finished.settled('completed', '自然完成');
  // Move just this temporary session out of reach until the host reports the failed save.
  const file = sessionFile(broken.target.sessionId);
  await fs.rename(file, file + '.held');
  const incomplete = await retry.confirm(close);
  assert.equal(incomplete.outcome, 'incomplete');
  assert.deepEqual(incomplete.results.map(item => item.state), ['completed', 'save_failed']);
  await broken.model.stopped();
  assert.equal((await broken.status()).saved, false);
  await fs.rename(file + '.held', file);
  assert.equal((await retry.call('retry', closeRef(close))).outcome, 'closed');
  await broken.settled('stopped', '待重试');
  await verifyFile(finished, '自然完成', 'completed');
  report('T11 natural completion preserved, missing file prevented close, one successful retry');

  const taskOwner = await issue();
  const work = await blockedWork(taskOwner, model);
  const planWork = await taskOwner.call('preflight');
  assert.deepEqual(planWork.executions.map(item => item.sessionId), [work.tool.target.sessionId, work.sessionId]);
  assert.equal((await taskOwner.confirm(planWork)).outcome, 'closed');
  await work.tool.settled('stopped', '');
  await work.stopped();
  const restored = await issue();
  await work.restore(restored);
  const paused = await restored.call('preflight');
  assert.deepEqual(paused.executions, []);
  assert.equal((await restored.confirm(paused)).outcome, 'closed');

  const disconnect = await sibling.send();
  await disconnect.delta('断开');
  await disconnect.disconnect();
  await disconnect.model.stopped();
  const saved = await waitForStatus(sibling, disconnect.target, status => status.saved);
  assert.equal(saved.saved, true);
  assert.equal(saved.state, 'stopped');
  await verifyFile(disconnect, '断开', 'stopped');
  assert.equal((await sibling.confirm(await sibling.call('preflight'))).outcome, 'closed');
  report('T10 disconnected SSE stopped upstream, status.saved confirmed before disk read');
  await saveBoundaries(issue, model);
  assert.equal(http.cookies.size, 0);
}

run(__filename, async () => {
  const model = await provider();
  const app = require('next')({ dev: false, dir: path.resolve(__dirname, '..'), hostname: '127.0.0.1' });
  await app.prepare();
  const server = await listen(app.getRequestHandler());
  try {
    await exercise(server.origin, model);
    model.verify();
  } finally {
    server.close();
    model.close();
    await app.close();
  }
  report('PASS');
  process.exit(0);
});
