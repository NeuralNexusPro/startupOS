// Run the same V1 requests and assertions against the SSE and preload transports.
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const fs = require('node:fs/promises');
const path = require('node:path');
const { scope, bounded, report } = require('./assistant-window-fixture.cjs');

const ref = ({ sessionId, streamId, requestId }) => ({ sessionId, streamId, requestId });
const closeRef = ({ closeId, revision }) => ({ closeId, revision });
const sessionFile = id => path.join(process.env.DATA_ROOT, 'projects', scope.projectId, 'sessions', id + '.json');

function checkHistory(messages, answer, state, question = '你好') {
  const actual = messages.map(m => [m.role, m.content, m.stopped ?? (m.metadata?.assistantTurnState === 'stopped')]);
  const expected = [['user', question, !answer && state === 'stopped']];
  if (answer) expected.push(['assistant', answer, state === 'stopped']);
  assert.deepEqual(actual, expected, 'missing, duplicated or mixed history');
}

async function verifyFile(turn, answer, state) {
  const { data } = JSON.parse(await fs.readFile(sessionFile(turn.target.sessionId), 'utf8'));
  checkHistory(data.messages, answer, state, turn.question);
  assert.equal(data.messages.at(-1).metadata.assistantTurnState, state);
  for (const { metadata } of data.messages) {
    assert.equal(metadata.assistantRequestId, turn.target.requestId);
    assert.equal(metadata.assistantStreamId, turn.target.streamId);
  }
}

function denied(result, ...codes) {
  assert.equal(result.success, false, 'unauthorized request accepted');
  assert(codes.includes(result.error.code), `unexpected denial ${result.error.code}`);
  assert.deepEqual(Object.keys(result).sort(), ['error', 'success', 'timestamp', 'version']);
  assert.deepEqual(Object.keys(result.error).sort(), ['code', 'message', 'retryable']);
  assert.doesNotMatch(JSON.stringify(result), /你好|os26-fixture|fixture-private|local-fixture|windowToken|secret-/);
}

async function client(transport, provider) {
  let identity;
  let selectionSeq = 0;
  const raw = (op, fields) => transport.invoke({
    version: 1, requestId: randomUUID(), op, ...(identity && { window: identity }), ...fields,
  });
  async function call(op, fields) {
    const result = await bounded(raw(op, fields), op);
    assert(result.success, `${op} failed: ${result.error?.code}`);
    assert.equal(result.version, 1);
    assert.equal(result.op, op);
    if (identity) assert.equal(result.windowId, identity.windowId);
    return result.data;
  }
  identity = await call('issue', { scope });
  const select = sessionId => call('select', { sessionId, selectionSeq: ++selectionSeq });
  async function open(sessionId = randomUUID(), restore = false) {
    const display = await (restore ? call('restore', { sessionId })
      : call('create', { sessionId, projectName: scope.entryId }));
    assert.equal(display.sessionId, sessionId);
    assert.equal(display.agentType, 'assistant');
    assert.doesNotMatch(JSON.stringify(display), /fixture-private|local-fixture|windowToken/);
    await call('bind', { sessionId });
    assert.equal((await select(sessionId)).sessionId, sessionId);
    return display;
  }
  async function send(question = '你好') {
    const { sessionId } = await open();
    const target = { sessionId, requestId: randomUUID(), streamId: randomUUID() };
    const arrival = provider.expect(question);
    const stream = await bounded(transport.send({
      version: 1, op: 'send', window: identity, content: question, ...target,
    }), 'send receipt');
    const { receipt } = stream;
    assert(receipt.success, `send rejected: ${receipt.error?.code}`);
    assert.equal(receipt.op, 'send');
    assert.equal(receipt.windowId, identity.windowId);
    assert.equal(receipt.requestId, target.requestId);
    assert.equal(receipt.data.saved, false);
    assert.deepEqual(ref(receipt.data), target);
    const model = await bounded(arrival, 'model request');
    const events = [];
    async function until(type) {
      for (;;) {
        const frame = await bounded(stream.next(), type);
        assert(frame, `stream ended before ${type}`);
        assert.equal(frame.windowId, identity.windowId);
        assert.deepEqual(ref(frame), target);
        assert.equal(frame.version, 1);
        const batch = frame.type === 'batch_events' ? frame.events : [frame];
        for (const event of batch) {
          assert.notEqual(event.type, 'error', `stream error ${event.data?.code}`);
          events.push(event);
        }
        const match = batch.find(event => event.type === type);
        if (match) return match.data;
        assert(!batch.some(event => event.type === 'settled'), `settled before ${type}`);
      }
    }
    async function delta(content) {
      model.delta(content);
      assert.equal((await until('text_delta')).delta, content);
    }
    const status = () => call('status', { target });
    async function settled(state, answer) {
      const saved = await until('settled');
      assert.equal(saved.saved, true);
      assert.equal(saved.state, state);
      assert.deepEqual(ref(saved), target);
      assert.equal(events.filter(event => event.type === 'done').length, 1);
      assert.equal(events.filter(event => event.type === 'text_delta').map(e => e.data.delta).join(''), answer);
      await stream.end?.();
      if (state === 'completed') assert.deepEqual(await status(), saved);
      await verifyFile({ target, question }, answer, state);
    }
    return { target, question, model, status, delta, until, settled, disconnect: stream.disconnect };
  }
  async function confirm(preview) {
    return call('confirm', { ...closeRef(preview), targets: preview.executions.map(ref) });
  }
  return { ...transport, identity, call, raw, open, select, send, confirm };
}

async function overlap(owner, sibling, provider, minimize) {
  for (const first of ['A', 'B']) {
    const count = provider.count;
    const a = await owner.send();
    const b = await owner.send();
    // Both provider HTTP handlers are parked before sending even one text byte.
    assert.equal(provider.count, count + 2);
    a.model.live();
    b.model.live();
    const { sessionId } = a.target;
    if (minimize && first === 'A') await minimize();
    assert.deepEqual(ref((await owner.select(sessionId)).execution), a.target);
    if (first === 'A') {
      denied(await sibling.raw('restore', { sessionId }), 'WINDOW_CONFLICT');
      denied(await sibling.raw('release', { sessionId }), 'OWNERSHIP_MISMATCH');
      denied(await sibling.raw('stop', { target: a.target }), 'OWNERSHIP_MISMATCH');
      denied(await owner.raw('stop', { target: { ...a.target, streamId: randomUUID() } }), 'STALE_EXECUTION');
      denied(await owner.raw('status', { window: { ...owner.identity, entryId: 'other' }, target: a.target }), 'OWNERSHIP_MISMATCH');
      denied(await owner.raw('list', { window: { ...owner.identity, windowToken: sibling.identity.windowToken } }), 'WINDOW_EXPIRED');
      assert(!(await sibling.call('list')).sessions.some(item => item.sessionId === sessionId));
      assert.equal((await a.status()).state, 'running');
      report('T06 rejected foreign restore/release/stop, forged identity, entry and stream');
    }
    await a.delta('甲');
    if (first === 'A') await owner.open();
    else await owner.select(b.target.sessionId);
    if (minimize && first === 'A') await minimize();
    const selected = await owner.select(sessionId);
    assert.deepEqual(ref(selected.execution), a.target);
    assert.equal(selected.execution.state, 'running');
    const finishA = async () => { a.model.finish('完成'); await a.settled('completed', '甲完成'); };
    const finishB = async () => { b.model.finish('乙完成'); await b.settled('completed', '乙完成'); };
    if (first === 'A') {
      await finishA();
      b.model.live();
      await finishB();
    } else {
      await finishB();
      a.model.live();
      await finishA();
    }
    assert.equal(provider.count, count + 2);
    const list = (await owner.call('list')).sessions;
    for (const turn of [a, b]) assert.equal(list.filter(item => item.sessionId === turn.target.sessionId).length, 1);
    report(`T01/T02 A+B arrived before first token, ${first} settled first, 2 requests, 2 verified histories`);
  }
}

async function toolStage(owner, provider, minimize) {
  const count = provider.count;
  const turn = await owner.send();
  const entered = provider.expect(undefined, true);
  turn.model.invokeTool();
  const gate = await bounded(entered, 'tool entry');
  assert.equal((await turn.until('tool_start')).toolName, provider.toolName);
  await owner.open();
  if (minimize) await minimize();
  assert.deepEqual(ref((await owner.select(turn.target.sessionId)).execution), turn.target);
  assert.equal(provider.count, count + 2);
  gate.live();
  const next = provider.expect();
  gate.release();
  assert.equal((await turn.until('tool_end')).isError, false);
  (await bounded(next, 'post-tool model turn')).finish('工具完成');
  await turn.settled('completed', '工具完成');
  assert.equal(provider.count, count + 3);
  report(`T02 ${provider.toolName} entered, selected another session, returned and finished same stream`);
}

// The production service atomically renames a complete temporary JSON file. Hold just
// one matching publication, then forward the original operation unchanged. The disposable
// child never patches Core, its clock, its deadlines or the provider cancellation path.
function holdSave(sessionId, match) {
  const file = sessionFile(sessionId);
  const { rename } = fs;
  const entered = Promise.withResolvers();
  const gate = Promise.withResolvers();
  fs.rename = async (source, destination) => {
    if (destination === file && match(JSON.parse(await fs.readFile(source, 'utf8')).data)) {
      fs.rename = rename;
      entered.resolve();
      await gate.promise;
    }
    return rename(source, destination);
  };
  return {
    entered: () => bounded(entered.promise, 'session publication'),
    release() { fs.rename = rename; gate.resolve(); },
  };
}

async function blockedWork(owner, model) {
  const tool = await owner.send();
  const entered = model.expect(undefined, true);
  tool.model.invokeTool();
  const gate = await bounded(entered, 'blocking tool request');
  assert.equal((await tool.until('tool_start')).toolName, model.toolName);
  const { sessionId } = await owner.open();
  const watch = await owner.watch?.(owner.identity, sessionId);
  const dispatch = model.expect();
  const { execution } = await owner.call('task-create', { sessionId, objective: '验收任务' });
  assert.equal(execution.status, 'running');
  assert(execution.taskId);
  const continuation = await bounded(dispatch, 'task continuation');
  gate.live();
  const count = model.count;
  return {
    tool, sessionId,
    async stopped() {
      await Promise.all([gate.stopped(), continuation.stopped()]);
      if (watch) await watch(execution.taskId);
      const { data } = JSON.parse(await fs.readFile(sessionFile(sessionId), 'utf8'));
      assert.equal(data.taskRuntime.execution.status, 'paused');
      assert.equal(data.taskRuntime.execution.taskId, execution.taskId);
      await verifyFile(tool, '', 'stopped');
    },
    async restore(reopened) {
      checkHistory((await reopened.open(tool.target.sessionId, true)).messages, '', 'stopped');
      await reopened.open(sessionId, true);
      const task = await reopened.call('task-get', { sessionId });
      assert.equal(task.execution.status, 'paused');
      assert.equal(task.execution.taskId, execution.taskId);
      assert.equal(model.count, count, 'unexpected dispatch after stop or restore');
      report('T10 stopped blocked tool and task continuation, reopened paused task with original id');
    },
  };
}

module.exports = { client, denied, closeRef, ref, sessionFile, checkHistory, verifyFile, overlap, toolStage, blockedWork, holdSave };
