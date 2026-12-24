// Run with node --test and playwright-core on NODE_PATH, as for scripts/test-task-board-e2e.cjs.
// All routes are intercepted. Real Chrome downloads, fixture page and host. No server or Agent assets.
const assert = require('node:assert/strict');
const { readFile } = require('node:fs/promises');
const { resolve } = require('node:path');
const { test } = require('node:test');

const { chromium } = require('playwright-core');

const vite = require.resolve('vite', { paths: [require.resolve('vitest')] });
const { build } = require(require.resolve('esbuild', { paths: [vite] }));
const web = resolve(__dirname, '../../../..');
const origin = 'http://127.0.0.1:31555';
const query = { definitionId: 'flow', runId: 'r1', workItemId: 'parent', observerWorkItemId: 'observer' };
const itemId = 'item-' + 'a'.repeat(64);
const canceled = { itemId: 'item-' + 'b'.repeat(64), ordinal: 2, status: 'canceled' };
const batchKey = 'b'.repeat(64);
const files = ['a', 'b', 'c', 'd'].map(id => ({
  displayName: id + '.bin', ref: 'file-' + id.repeat(64), bytes: 4, digest: id.repeat(64),
}));
const snapshot = {
  status: 'available', mode: 'full', ...query, agentId: 'test', batchKey, pageId: 'test-page', revision: 4,
  counts: { total: 2, pending: 0, running: 0, submitted: 1, needs_input: 0, failed: 0, unknown: 0, canceled: 1 },
  stage: { roundId: 'e'.repeat(64), stopped: true, issues: [canceled] },
  items: [
    { itemId, attemptId: 'attempt', ordinal: 1, revision: 2, displayName: 'sample', status: 'submitted',
      reviewState: 'candidate', artifactRefs: files.map(file => file.ref), artifacts: files },
    { ...canceled, attemptId: 'stopped', revision: 2, displayName: 'stopped',
      reviewState: 'not_ready', artifactRefs: [], artifacts: [] },
  ],
};
const initial = {
  ...snapshot, revision: 3, stage: undefined, counts: { ...snapshot.counts, running: 1, canceled: 0 },
  items: [snapshot.items[0], { ...snapshot.items[1], revision: 1, status: 'running' }],
};
const delta = { ...snapshot, mode: 'delta', baseRevision: 3, items: [snapshot.items[1]] };

const fixture = `<!DOCTYPE html><title>Observer</title>
  <button id="read">Read</button><button id="save">Save</button>
  <output id="statusText"></output><output id="preview"></output><output id="results"></output>
  <script>
    let scope, files;
    function send(type, fields) { parent.postMessage({ type, scope, ...fields }, location.origin); }
    addEventListener('message', event => {
      if (event.source !== parent || event.origin !== location.origin) return;
      const msg = event.data;
      if (JSON.stringify(msg).includes('private-')) throw new Error('Ticket leak');
      if (msg.type === 'batch:ready') {
        scope = msg.scope;
        send('batch:subscribe');
      }
      if (msg.type === 'batch:progress') {
        statusText.dataset[msg.progress.mode] = JSON.stringify(msg.progress);
        if (msg.progress.mode === 'delta') return send('batch:subscribe');
        const { itemId, revision, attemptId, artifactRefs } = msg.progress.items[0];
        files = artifactRefs.map(ref => ({ itemId, itemRevision: revision, attemptId, ref }));
        statusText.textContent = 'Subscribed ' + msg.progress.revision;
      }
      if (msg.type === 'batch:file') preview.textContent = msg.bytes.join(',');
      if (msg.type === 'batch:result') results.textContent = msg.results.join(',');
    });
    read.onclick = () => send('batch:read', { requestId: 'one', file: files[0] });
    save.onclick = () => send('batch:save', { requestId: 'many', files });
  </script>`;

test('ACB.10-C3/C4/C6 Chrome receives stage on delta and resubscription, saves only confirmed candidates', { timeout: 30000 }, async t => {
  const { outputFiles } = await build({
    bundle: true, write: false, jsx: 'automatic', platform: 'browser', tsconfig: resolve(web, 'tsconfig.json'),
    define: { 'process.env.NODE_ENV': '"production"' },
    stdin: { loader: 'tsx', resolveDir: web, contents: `
      import { createRoot } from 'react-dom/client';
      import { BatchWorkbench } from './src/components/workbench/BatchWorkbench';
      const batch = ${JSON.stringify({ query, agentId: 'test' })};
      createRoot(document.querySelector('main')).render(<BatchWorkbench batch={batch} title="Test" onBack={() => {}} />);
    ` },
  });
  const browser = await chromium.launch({ channel: 'chrome' });
  t.after(() => browser.close());
  const page = await browser.newPage({ acceptDownloads: true });
  page.setDefaultTimeout(6000);
  const errors = [];
  const downloads = [];
  const commands = [];
  const tickets = new Map();
  page.on('pageerror', error => errors.push(error.message));
  page.on('download', file => downloads.push(file));
  const bytes = index => Buffer.from([0, 128, index, 255]);
  await page.route('**/*', async route => {
    const request = route.request();
    const url = request.url();
    if (url === origin + '/') return route.fulfill({ contentType: 'text/html', body: '<main></main>' });
    if (url === origin + '/api/sandbox/apps/agents/test/viewer') return route.fulfill({ contentType: 'text/html', body: fixture });
    if (url !== origin + '/api/collaboration/task-board/batch-progress' || request.method() !== 'POST') {
      errors.push('Unexpected URL ' + url);
      return route.abort();
    }
    const command = request.postDataJSON();
    commands.push(command);
    if (command.action === 'progress') {
      if (!command.query.cursor) return route.fulfill({ json: initial });
      if (command.query.cursor.revision === 3) return route.fulfill({ json: delta });
      return route.fulfill({ json: { ...delta, baseRevision: 4, items: [] } });
    }
    if (command.action === 'grant') {
      const index = files.findIndex(file => file.ref === command.query.ref);
      const ticket = 'private-' + commands.length;
      tickets.set(ticket, index);
      return route.fulfill({ json: { status: 'available', ticket, expiresAt: Date.now() + (index === 1 ? -1 : 10000) } });
    }
    const index = tickets.get(command.ticket);
    if (command.action !== 'file' || !tickets.delete(command.ticket) || index === 1) errors.push('Invalid or reused ticket');
    if (index === 2) return route.fulfill({ status: 403, json: { status: 'unavailable' } });
    return route.fulfill({ contentType: 'application/octet-stream', body: bytes(index) });
  });
  await page.goto(origin);
  await page.addScriptTag({ content: outputFiles[0].text });
  const frame = page.frameLocator('iframe');
  await frame.getByText('Subscribed 4').waitFor().catch(async error => { t.diagnostic(JSON.stringify({ errors, commands, body: await page.locator('body').innerText() })); throw error; });
  const status = frame.locator('#statusText');
  assert.deepEqual(JSON.parse(await status.getAttribute('data-delta')), delta);
  assert.deepEqual(JSON.parse(await status.getAttribute('data-full')), snapshot);
  assert.equal(await page.locator('iframe').getAttribute('sandbox'), 'allow-scripts allow-same-origin');
  assert.deepEqual(commands[0], { action: 'progress', query });
  assert.deepEqual(commands[1], { action: 'progress', query: { ...query, cursor: { batchKey, revision: 3 } } });
  await frame.locator('#read').click();
  await frame.getByText('0,128,0,255').waitFor();
  await frame.locator('#save').click();
  const confirm = page.getByRole('button', { name: '确认下载' });
  await confirm.waitFor();
  await confirm.evaluate(button => button.click());
  await page.getByRole('button', { name: '取消' }).click();
  await frame.getByText('cancelled,cancelled,cancelled,cancelled').waitFor();
  assert.equal(downloads.length, 0);
  assert.equal(commands.filter(command => command.action === 'grant').length, 1);
  await frame.locator('#save').click();
  await confirm.click();
  await frame.getByText('requested,unavailable,unavailable,requested').waitFor();
  await page.getByText('第 2 项文件已失效，第 3 项文件已失效').waitFor();
  await Promise.all([0, 3].map(async index => {
    const name = files[index].displayName;
    const file = downloads.find(entry => entry.suggestedFilename() === name)
      ?? await page.waitForEvent('download', entry => entry.suggestedFilename() === name);
    assert.deepEqual(await readFile(await file.path()), bytes(index));
  }));
  assert.equal(downloads.length, 2);
  assert.equal(commands.filter(command => command.action === 'grant').length, 5);
  assert.deepEqual(errors, []);
  t.diagnostic(browser.version() + ' · a.bin and d.bin matched byte for byte');
});
