// ACB.5: node scripts/test-task-board-e2e.cjs (Chrome + playwright-core, see Story testing.md).
// Always run a private Next instance: no external server URL, user data or real LLM required.
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const { cp, mkdir, mkdtemp, rm, symlink, writeFile } = require('node:fs/promises');
const { createServer } = require('node:http');
const { tmpdir } = require('node:os');
const { join, resolve } = require('node:path');
const { test } = require('node:test');
const { chromium } = require('playwright-core');

const root = resolve(__dirname, '..');
const message = '描写窗上的雾气和早班电车';
const outline = '提纲：玻璃、晨光、电车。';
const draft = '早班电车驶过，晨光擦亮了起雾的窗。';

async function serve(server) {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return server.address().port;
}

function model(calls) {
  return createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) { body += chunk; }
    const { messages, stream } = JSON.parse(body);
    const prompt = JSON.stringify(messages.at(-1));
    const judge = JSON.stringify(messages).includes('strict task-completion judge');
    const writer = /任务：(d1|按提纲写短文)/.test(prompt);
    if (!judge) { calls.push({ request: prompt.includes(message), upstream: prompt.includes(outline) }); }
    const content = judge ? JSON.stringify({ status: 'complete', reason: 'fixture' }) : writer ? draft : outline;
    const base = { id: `chatcmpl-${Date.now()}`, model: 'test-board', created: Math.floor(Date.now() / 1000) };
    const reply = { role: 'assistant', content };
    if (!stream) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ...base, object: 'chat.completion', choices: [{ index: 0, message: reply, finish_reason: 'stop' }] }));
      return;
    }
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    for (const delta of [reply, {}]) {
      const choices = [{ index: 0, delta, finish_reason: delta.content ? null : 'stop' }];
      res.write(`data: ${JSON.stringify({ ...base, object: 'chat.completion.chunk', choices })}\n\n`);
    }
    res.end('data: [DONE]\n\n');
  });
}

async function startBoard(t, modelPort) {
  const dir = await mkdtemp(join(tmpdir(), 'originos-board-'));
  const data = join(dir, 'data');
  const web = join(dir, 'packages/web');
  let next;
  t.after(async () => {
    if (next?.pid && next.exitCode === null && !next.signalCode) {
      const stopped = once(next, 'exit');
      next.kill('SIGTERM');
      await stopped;
    }
    await rm(dir, { recursive: true, force: true });
  });
  await mkdir(web, { recursive: true });
  for (const path of ['node_modules', 'resources', 'packages/core', 'packages/agent', 'packages/web/node_modules']) {
    await symlink(join(root, path), join(dir, path), 'junction');
  }
  for (const file of ['package.json', 'tsconfig.base.json']) { await cp(join(root, file), join(dir, file)); }
  for (const file of ['src', 'public', 'package.json', 'next.config.mjs', 'postcss.config.mjs', 'tailwind.config.ts', 'tsconfig.json']) {
    await cp(join(root, 'packages/web', file), join(web, file), { recursive: true });
  }
  for (const id of ['planning', 'writing']) {
    const agent = join(data, 'agents', id);
    await mkdir(agent, { recursive: true });
    await writeFile(join(agent, 'Agent.md'), `---\nname: 看板测试-${id}\nagentType: assistant\n---\n只按要求交付，不使用工具。\n`);
  }
  const llm = { enabled: true, provider: 'openai-compatible', apiKey: 'local-fixture', model: 'test-board',
    baseUrl: `http://127.0.0.1:${modelPort}/v1`, thinkingLevel: 'off' };
  await writeFile(join(data, 'user-config.json'), JSON.stringify({ llm, preferences: { showOnboarding: false } }));
  const probe = createServer();
  const port = await serve(probe);
  await new Promise(done => probe.close(done));
  const cli = require.resolve('next/dist/bin/next', { paths: [web] });
  next = spawn(process.execPath, [cli, 'dev', '-H', '127.0.0.1', '-p', String(port)], {
    cwd: web, stdio: ['ignore', 'pipe', 'inherit'],
    env: { ...process.env, DATA_ROOT: data, NEXT_TELEMETRY_DISABLED: '1',
      NODE_OPTIONS: process.allowedNodeEnvironmentFlags.has('--localstorage-file') ? `--localstorage-file="${join(dir, 'storage')}"` : '' },
  });
  await new Promise((ready, fail) => {
    next.on('error', fail);
    next.once('exit', code => fail(new Error(`Next exited during startup: ${code}`)));
    next.stdout.on('data', chunk => { if (chunk.toString().includes('Ready in')) { ready(); } });
  });
  return `http://127.0.0.1:${port}`;
}

async function publish(base) {
  const url = `${base}/api/agent-collaborations`;
  const agents = await (await fetch(`${base}/api/user-agents`)).json();
  assert.match(JSON.stringify(agents), /看板测试-planning/);
  const id = 'morning';
  const deliveries = ['提炼画面', '按提纲写短文'].map((title, i) => ({
    id: `d${i}`, title, agentId: i ? 'writing' : 'planning', artifactName: i ? '短文' : '提纲',
    externalInputs: i ? [] : ['冬天的清晨'], dependsOn: i ? ['d0'] : [],
    criteria: [{ id: `c${i}`, description: '符合主题', check: 'human' }],
    requiresHitl: true, approverName: '主编', notificationConnectorIds: [],
  }));
  for (const body of [
    { id, name: '短文创作', goal: '描绘冬日清晨', finalDeliverable: '一句短文', deliveries },
    { id, action: 'publish' }, { id, action: 'revise' },
  ]) {
    const response = await fetch(url, {
      method: body.action ? 'PATCH' : 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    });
    assert(response.ok, await response.text());
  }
}

test('ACB.5: recover a lost launch receipt, approve both children and reopen the same parent', { timeout: 180000 }, async t => {
  const calls = [];
  const server = model(calls);
  t.after(() => server.close());
  const base = await startBoard(t, await serve(server));
  await publish(base);
  const browser = await chromium.launch({ channel: 'chrome' });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1360, height: 860 } });
  page.setDefaultTimeout(30000);
  const button = name => page.getByRole('button', { name, exact: true }).first();
  const board = page.getByRole('main', { name: '任务看板' });
  const scope = board.getByLabel('筛选范围');
  const review = board.getByLabel('待验收任务', { exact: true });
  const history = board.getByLabel('历史运行', { exact: true });
  async function open() {
    await page.goto(base, { timeout: 60000 });
    await button('任务看板').click();
    await scope.selectOption('collaboration:morning');
  }
  await open();
  assert(await history.isDisabled());
  await button('发起任务').click();
  const box = page.getByLabel('本次任务要求');
  await box.fill(message);
  assert.equal(await page.getByLabel('已发布协作').inputValue(), 'morning:1');
  let submissions = 0;
  let accepted;
  await page.route('**/api/agent-collaborations/runs', async route => {
    if (route.request().method() !== 'POST') { return route.continue(); }
    submissions++;
    const response = await route.fetch();
    accepted = (await response.json()).data;
    await route.abort('connectionreset'); // lose only the response, after persistence
  });
  await box.press('Enter');
  await button('核对发送结果').waitFor();
  assert.equal(accepted.definitionVersion, 1);
  await open();
  await button('发起任务').click();
  await button('核对发送结果').click();
  const query = new URLSearchParams({ definitionId: 'morning', runId: accepted.runId });
  const ledger = async () => (await (await fetch(`${base}/api/agent-collaborations/runs?${query}`)).json()).data;
  const detail = board.getByLabel('任务详情', { exact: true });
  for (const [title, proof, states] of [
    [/提炼画面/, outline, ['waiting_hitl', 'pending']],
    [/按提纲写短文/, draft, ['completed', 'waiting_hitl']],
  ]) {
    await review.getByRole('button', { name: title }).click();
    await detail.getByText(proof, { exact: false }).first().waitFor();
    assert.deepEqual((await ledger()).workItems.map(item => item.status), states);
    assert.equal(calls.length, states.indexOf('waiting_hitl') + 1);
    await button('同意并继续').click();
    await detail.waitFor({ state: 'hidden' });
  }
  await board.getByText('已完成 · 子任务 2/2', { exact: true }).waitFor();
  const done = await ledger();
  assert.equal(done.status, 'completed');
  await button('返回主任务').click();
  await board.locator('article').getByText('子任务 2/2').waitFor();
  assert.equal(await board.locator('article').count(), 1);
  assert.equal(await history.locator('option').count(), 2);
  await history.selectOption(JSON.stringify(['morning', accepted.runId]));
  await board.getByLabel('运行记录').getByText(message, { exact: true }).waitFor();
  assert.equal((await ledger()).revision, done.revision);
  assert.equal(submissions, 1);
  assert.deepEqual(calls, [{ request: true, upstream: false }, { request: true, upstream: true }]);
});
