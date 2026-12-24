#!/usr/bin/env node
// OS.26 T14. Build and stage the same desktop runtime as assistant-window-ipc.cjs.
// env -u ELECTRON_RUN_AS_NODE node packages/desktop/scripts/assistant-window-close-bench.cjs [--baseline]
// Baseline answers analysis immediately and retains all protocol checks. Regression
// holds analysis until 'closed' and checks I/O counts, independent of machine speed.
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const fs = require('node:fs');
const { createRequire } = require('node:module');
const path = require('node:path');
const { app, BrowserWindow } = require('electron');
const { scope, report, bounded, provider, listen } = require('../../web/scripts/assistant-window-fixture.cjs');
const { sessionFile, checkHistory } = require('../../web/scripts/assistant-window-cases.cjs');
const { isEntry, mainDir, runDesktop, closeAndRead } = require('./assistant-window-ipc.cjs');

async function seed(root) {
  const dir = path.join(root, 'agents', scope.entryId);
  const history = path.join(dir, 'memory', 'history');
  const bank = path.join(dir, 'cognition', 'records.json');
  const ids = Array.from({ length: 72 }, () => randomUUID());
  const start = Date.now() - 86400000;
  const date = new Date(start).toISOString();
  await fs.promises.mkdir(history, { recursive: true });
  await fs.promises.mkdir(path.dirname(bank), { recursive: true });
  await fs.promises.mkdir(path.dirname(sessionFile(ids[0])), { recursive: true });
  let bytes = 0;
  let turns = 0;
  // Pad tool parameters, outside model input and the short-result fact extractor.
  for (const [index, sessionId] of ids.entries()) {
    let lines = '';
    for (let i = 1; i <= (index < 45 ? 54 : 53); i++) {
      const timestamp = start + ++turns;
      const observedAt = new Date(timestamp).toISOString();
      const data = {
        turnNumber: i, timestamp, summary: 'fixture', source: { sessionId, observedAt },
        userMessage: 'fixture', assistantMessage: turns > 3861 - 37 ? 'synthetic observation number ' + turns : 'ok',
        toolCalls: [{ name: 'fixture', success: true, params: { input: 'x'.repeat(17750) }, result: 'ok-' + turns }],
      };
      lines += JSON.stringify({ version: 'memory-core/1.0', createdAt: observedAt, updatedAt: observedAt, data }) + '\n';
    }
    bytes += Buffer.byteLength(lines);
    await fs.promises.writeFile(path.join(history, sessionId + '.jsonl'), lines);
  }
  assert.equal(turns, 3861);
  for (const sessionId of ids.slice(0, 3)) {
    const data = {
      sessionId, agentType: 'assistant', status: 'active', createdAt: start, updatedAt: start,
      config: { sessionId }, systemPrompt: '', projectContext: { ...scope, projectName: scope.entryId, currentPath: dir },
      messages: ['user', 'assistant'].map(role => ({ role, id: randomUUID(), timestamp: start, content: role + '-fixture' })),
    };
    await fs.promises.writeFile(sessionFile(sessionId), JSON.stringify({ version: '1.0', createdAt: date, updatedAt: date, data }));
  }
  const owner = { scope: 'agent', ownerId: scope.entryId };
  const records = Array.from({ length: 604 }, (_, i) => ({
    ...owner, id: randomUUID(), createdAt: date, updatedAt: date, kind: 'experience', status: 'candidate',
    content: i + ' ' + 'x'.repeat(1410), confidence: 0.5, tags: [], proofCount: 1,
    evidence: [{ id: randomUUID(), source: 'tool', sourceId: ids[i % ids.length], excerpt: 'x'.repeat(4000), observedAt: date }],
  }));
  const json = JSON.stringify({ version: '1.0', createdAt: date, updatedAt: date, data: { ...owner, records } }, null, 2);
  await fs.promises.writeFile(bank, json);
  report(`T14 files=${ids.length} turns=${turns} historyBytes=${bytes} last50Tools=50 last50Facts=37 records=${records.length} bankBytes=${Buffer.byteLength(json)}`);
  return { ids, history, bank };
}

// createAutoModel uses the compatibility endpoint. Explicit chat and judge requests
// keep the original fixture URL and its strict queue, cancellation and receipt checks.
async function analysisServer(root) {
  let gate;
  let calls = 0;
  let blocked = 0;
  let unavailable = 0;
  const server = await listen(async (request, response) => {
    if (request.url !== '/v1/chat/completions') return response.writeHead(404).end();
    let body = '';
    for await (const chunk of request) body += chunk;
    calls++;
    if (gate) {
      try { await bounded(gate.promise, 'native closed before analysis', 3000); }
      catch { blocked++; }
    }
    if (response.destroyed) return;
    // Exercise an unavailable analyzer without SDK retries on the stopped turn.
    if (body.includes('partial-fixture')) {
      unavailable++;
      return response.writeHead(400, { 'content-type': 'application/json' }).end('{"error":{"message":"unavailable"}}');
    }
    const message = { role: 'assistant', content: '[SKIP]' };
    if (JSON.parse(body).stream) {
      response.writeHead(200, { 'content-type': 'text/event-stream' });
      const chunk = { model: 'gpt-4o', choices: [{ index: 0, delta: message, finish_reason: 'stop' }] };
      response.end(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`);
    } else {
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ choices: [{ message, finish_reason: 'stop' }] }));
    }
  });
  const file = path.join(root, 'user-config.json');
  const config = JSON.parse(await fs.promises.readFile(file, 'utf8'));
  config.llm.anthropicBaseUrl = server.origin + '/v1';
  process.env.OPENAI_API_KEY = config.llm.apiKey;
  await fs.promises.writeFile(file, JSON.stringify(config));
  return {
    hold() { gate = Promise.withResolvers(); },
    release() { gate?.resolve(); gate = undefined; },
    get calls() { return calls; },
    get blocked() { return blocked; },
    get unavailable() { return unavailable; },
    close: server.close,
  };
}

// Instrument the real filesystem in the disposable main process, before loading
// compiled Core. Count atomic publication once, separately from staging and versions.
function observe({ history, bank }) {
  const restore = [];
  const counts = {
    scans: 0, historyReads: 0, syncHistoryReads: 0, bankReads: 0, syncBankReads: 0,
    commits: 0, versions: 0, cognitionWrites: 0, syncCognitionWrites: 0,
  };
  for (const [api, suffix] of [[fs, 'Sync'], [fs, ''], [fs.promises, '']]) {
    for (const method of ['readdir', 'readFile', 'writeFile', 'rename']) {
      const name = method + suffix;
      const original = api[name];
      api[name] = function (...args) {
        const file = args[method === 'rename' ? 1 : 0];
        if (typeof file === 'string') {
          if (method === 'readdir' && file === history) counts.scans++;
          if (method === 'readFile' && path.dirname(file) === history) {
            counts.historyReads++;
            if (suffix) counts.syncHistoryReads++;
          }
          if (method === 'readFile' && file === bank) {
            counts.bankReads++;
            if (suffix) counts.syncBankReads++;
          }
          if ((method === 'rename' || method === 'writeFile') && file === bank) counts.commits++;
          if (method === 'writeFile' && file.includes(path.sep + 'cognition' + path.sep)) {
            counts.cognitionWrites++;
            if (suffix) counts.syncCognitionWrites++;
            if (file.includes(path.sep + 'versions' + path.sep)) counts.versions++;
          }
        }
        return original.apply(this, args);
      };
      restore.push(() => { api[name] = original; });
    }
  }
  return {
    start() {
      const before = { ...counts };
      return () => Object.fromEntries(Object.keys(counts).map(key => [key, counts[key] - before[key]]));
    },
    restore() { for (const reset of restore) reset(); },
  };
}

// Include the last gap even when the entire close blocks the first timer tick.
function measure() {
  const start = performance.now();
  let last = start;
  let gap = 0;
  function tick() {
    const now = performance.now();
    gap = Math.max(gap, now - last);
    last = now;
  }
  const timer = setInterval(tick, 5);
  return () => {
    clearInterval(timer);
    tick();
    return { elapsedMs: +(last - start).toFixed(1), maxGapMs: +gap.toFixed(1) };
  };
}

function benchmark(file, baseline) {
  let fixture, analysis, io;
  async function setup() {
    // The optional tool fixture runs in-process and never starts a shell.
    process.env.OS26_PRIVATE_TOOL = '1';
    const model = await provider();
    const root = process.env.DATA_ROOT;
    fixture = await seed(root);
    analysis = await analysisServer(root);
    io = observe(fixture);
    return model;
  }

  async function exercise(host, model, modal) {
    report(`T14 mode=${baseline ? 'baseline' : 'regression'} tickMs=5`);
    async function close(owner, checks = [], stop = false) {
      const { win, id } = owner;
      const prompts = modal.count;
      const before = analysis.calls;
      await closeAndRead(owner, host.home, async () => {
        if (!baseline && checks.length) analysis.hold();
        const readCounts = io.start();
        const finish = measure();
        win.once('closed', () => {
          const timing = finish();
          analysis.release();
          const row = { id, ...timing, ...readCounts(), analysis: analysis.calls - before };
          report('T14 ' + JSON.stringify(row));
        });
        if (stop) {
          const box = await modal.prompt(() => win.close(), win, 1);
          box.answer(1);
        } else win.close();
      }, checks);
      assert.equal(modal.count, prompts + Number(stop));
    }
    const idle = await host.create('new');
    await idle.open();
    const restored = await host.create('restored');
    const restore = async (owner, id) => {
      checkHistory((await owner.open(id, true)).messages, 'assistant-fixture', 'completed', 'user-fixture');
    };
    await restore(restored, fixture.ids[2]);
    const multi = await host.create('new+2-restored');
    await multi.open();
    for (const id of fixture.ids.slice(0, 2)) await restore(multi, id);
    // Open the whole group first. Its aggregate includes deferred work between
    // windows without charging startup reads to close.
    const idleCounts = io.start();
    const before = analysis.calls;
    for (const owner of [idle, restored, multi]) await close(owner);
    const idleIO = idleCounts();
    const idleAnalysis = analysis.calls - before;

    const live = await host.create('streaming');
    const pending = await live.send();
    const partial = 'partial-fixture';
    await pending.delta(partial);
    const reply = await host.create('answered');
    const done = await reply.send();
    // Two evidence sources in one batch, one real tool receipt and one fact.
    const entered = model.expect(undefined, true);
    done.model.invokeTool();
    const tool = await bounded(entered, 'local tool');
    const next = model.expect();
    tool.release();
    const answer = 'synthetic completed answer for incremental memory';
    (await bounded(next, 'post-tool reply')).finish(answer);
    await done.settled('completed', answer);
    const activeCounts = io.start();
    await close(reply, [[done, answer, 'completed']]);
    pending.model.live();
    await close(live, [[pending, partial, 'stopped']], true);
    await pending.model.stopped();
    assert.equal(model.count, 4);

    const { createAssistantExitHandler } = require(path.join(mainDir, 'services/assistant-window-close.js'));
    const { agentManager } = createRequire(path.join(mainDir, 'main.js'))('@originos/core/lib/features/agent/server');
    const handler = createAssistantExitHandler(() => host.manager.confirmAssistantExit(), async () => {
      host.manager.closeAllWindows();
      await agentManager.shutdown();
    }, () => app.quit());
    app.on('before-quit', handler.beforeQuit);
    const quitCounts = io.start();
    const finish = measure();
    app.once('will-quit', () => {
      const timing = finish();
      io.restore();
      const activeIO = activeCounts();
      const { records } = JSON.parse(fs.readFileSync(fixture.bank, 'utf8')).data;
      const evidence = records.flatMap(record => record.evidence).filter(item => item.sourceId === done.target.sessionId);
      report('T14 ' + JSON.stringify({ id: 'quit', ...timing, ...quitCounts() }));
      report('T14 ' + JSON.stringify({ id: 'answered-through-quit', ...activeIO,
        newEvidence: evidence.length, analysisTotal: analysis.calls, unavailable: analysis.unavailable, blocked: analysis.blocked }));
      assert.equal(BrowserWindow.getAllWindows().length, 0);
      model.verify();
      model.close();
      analysis.close();
      if (!baseline) {
        assert.equal(idleIO.scans + idleIO.historyReads, 0, 'idle close reread history');
        assert.equal(idleIO.commits + idleIO.cognitionWrites + idleAnalysis, 0, 'idle close ran maintenance');
        assert.equal(activeIO.scans, 0, 'active close scanned history');
        assert(activeIO.historyReads <= 2, 'active close reread unrelated history');
        assert.equal(analysis.blocked, 0, 'native close waited for analysis');
        // The short stopped fragment has no fact or tool. Both pieces of new
        // evidence must belong to the completed session and share one version.
        assert.deepEqual(evidence.map(item => item.source).sort(), ['conversation', 'tool'], 'missing or duplicated evidence');
        assert.equal(activeIO.commits, 1, 'expected one cognition commit');
        assert.equal(activeIO.versions, 1, 'expected one cognition version');
      }
      report('PASS');
    });
    app.quit();
    assert(await bounded(handler.requestExit(), 'assistant shutdown'), 'assistant shutdown failed');
  }
  runDesktop(file, exercise, setup);
}

module.exports = { benchmark };
if (isEntry(__filename)) {
  const baseline = process.argv.includes('--baseline');
  benchmark(baseline ? require.resolve('./assistant-window-close-baseline.cjs') : __filename, baseline);
}
