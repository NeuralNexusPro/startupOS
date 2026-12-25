// Run with node --test and playwright-core on NODE_PATH. All requests are intercepted.
// The test assistant generates a complete document. Neither host reads a user profile or Agent asset.
const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const { mkdtemp, readFile, rm, writeFile } = require('node:fs/promises');
const { tmpdir } = require('node:os');
const { join, resolve } = require('node:path');
const { test } = require('node:test');
const { chromium, _electron } = require('playwright-core');
const vite = require.resolve('vite', { paths: [require.resolve('vitest')] });
const { build } = require(require.resolve('esbuild', { paths: [vite] }));
const web = resolve(__dirname, '../../../..');
const origin = 'http://127.0.0.1:31555';
const query = { definitionId: 'fixture', runId: 'run', workItemId: 'run:report' };

function testAssistant(inputs) {
  return `<!doctype html><html><head>
    <style>h1{color:teal} td{padding:4px} body{background:url(/external)}
      @import "https://blocked.invalid/style"; div{background:image-set("/image" 1x)}</style>
    <link rel="stylesheet" href="/external"><link rel="preload" href="/leak" as="image">
    <base href="/escape"><meta http-equiv="refresh" content="0;url=/escape"></head>
    <body onload="window.electron.call()"><h1>已交付 ${inputs.length} 项</h1>
    <table>${inputs.map(name => '<tr><td>' + name + '</td></tr>').join('')}</table>
    <script>parent.postMessage('executed','*'); fetch('/leak'); top.location='/escape'</script>
    <svg><image href="/leak"/></svg><form action="/leak"><button>发送</button></form>
    <a href="/escape" target="_top" ping="/leak">正文</a><picture><img src="/leak"></picture>
    <iframe src="/leak"></iframe><object data="/leak"></object><video poster="/leak"></video>
    <img srcset="/leak 1x" onerror="parent.electron.invoke()"></body></html>`;
}

async function bundle() {
  const { outputFiles } = await build({
    bundle: true, write: false, jsx: 'automatic', platform: 'browser', tsconfig: join(web, 'tsconfig.json'),
    define: { 'process.env.NODE_ENV': '"production"' },
    stdin: { loader: 'tsx', resolveDir: web, contents: `
      import { createRoot } from 'react-dom/client';
      import { DeliverableFiles } from './src/components/workbench/DeliverableFiles';
      window.executed = false;
      addEventListener('message', event => { if (event.data === 'executed') window.executed = true; });
      createRoot(document.querySelector('main')).render(
        <DeliverableFiles query={${JSON.stringify(query)}} revision={3} state="accepted" display="html" />
      );
    ` },
  });
  const content = ['workbench/Deliverable*.tsx', 'workbench/ReadOnlyWorkbenchHeader.tsx', 'ui/button.tsx'].map(file => join(web, 'src/components', file));
  const styles = await require('postcss')([require('tailwindcss')({ content })])
    .process('@tailwind base;@tailwind utilities;', { from: undefined });
  return { script: outputFiles[0].text, css: styles.css };
}

async function desktop(t, file, html) {
  const root = await mkdtemp(join(tmpdir(), 'acb-preview-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const preload = join(root, 'preload.cjs');
  const main = join(root, 'test.cjs');
  await writeFile(preload, `
    const { contextBridge, ipcRenderer } = require('electron');
    contextBridge.exposeInMainWorld('electron', { collaboration: {
      readStandaloneDeliverables: command => ipcRenderer.invoke('fixture:read', command)
    } });
  `);
  await writeFile(main, `
    const { app, BrowserWindow, ipcMain } = require('electron');
    const file = ${JSON.stringify(file)};
    global.calls = [];
    app.whenReady().then(() => {
      const window = new BrowserWindow({ show: false, width: 400, height: 300, useContentSize: true,
        webPreferences: { sandbox: true, contextIsolation: true, preload: ${JSON.stringify(preload)} } });
      ipcMain.handle('fixture:read', (event, command) => {
        if (event.senderFrame !== window.webContents.mainFrame) throw Error('Unexpected subframe');
        global.calls.push(command);
        return command.action === 'list' ? { status: 'available', files: [file] }
          : { status: 'available', file, bytes: new Uint8Array(Buffer.from(${JSON.stringify(html)})) };
      });
      window.loadURL('about:blank');
    });
  `);
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  const app = await _electron.launch({
    env,
    executablePath: require('electron'), args: ['--user-data-dir=' + join(root, 'profile'), main],
  });
  t.after(() => app.close());
  return { page: await app.firstWindow(), calls: () => app.evaluate(() => global.calls) };
}

for (const host of ['Chrome', 'Electron']) {
  test('ACB.10 C9/C11 ' + host + ' static preview, no requests, keyboard return at 400×300', { timeout: 30000 }, async t => {
    const { script, css } = await bundle();
    const html = testAssistant(['第一项', '第二项']);
    const digest = createHash('sha256').update(html).digest('hex');
    const expiresAt = Date.now() + 60000;
    const file = { ref: 'delivery-' + expiresAt + '-' + digest, expiresAt, bytes: Buffer.byteLength(html),
      displayName: 'report.html', revision: 3, state: 'accepted', artifactDisplay: 'html', digest };
    const commands = [];
    const unexpected = [];
    let page;
    let calls = () => commands;
    if (host === 'Chrome') {
      const browser = await chromium.launch({ channel: 'chrome' });
      t.after(() => browser.close());
      page = await browser.newPage({ viewport: { width: 400, height: 300 }, acceptDownloads: true });
    } else { ({ page, calls } = await desktop(t, file, html)); }
    page.setDefaultTimeout(5000);
    page.on('pageerror', error => unexpected.push(error.message));
    page.on('popup', () => unexpected.push('popup'));
    await page.route('**/*', route => {
      const request = route.request();
      if (request.url() === origin + '/') return route.fulfill({ contentType: 'text/html', body: '<main></main>' });
      if (host === 'Chrome' && request.url() === origin + '/api/collaboration/task-board/deliverables'
          && request.method() === 'POST') {
        const command = request.postDataJSON();
        commands.push(command);
        if (command.action === 'list') return route.fulfill({ json: { status: 'available', files: [file] } });
        return route.fulfill({ contentType: 'application/octet-stream', body: Buffer.from(html) });
      }
      unexpected.push(request.url());
      return route.abort();
    });
    await page.goto(origin);
    await page.addStyleTag({ content: css });
    await page.addScriptTag({ content: script });
    const open = page.getByRole('button', { name: '查看页面' });
    await open.waitFor();
    assert.deepEqual(await calls(), [{ action: 'list', query }]);
    await open.focus();
    await page.keyboard.press('Enter');
    const frame = page.frameLocator('iframe');
    await frame.getByText('已交付 2 项').waitFor().catch(async error => {
      t.diagnostic(JSON.stringify({ unexpected, calls: await calls(), text: await page.locator('body').innerText() }));
      throw error;
    });
    assert.equal(await frame.locator('td').count(), 2);
    assert.equal(await frame.locator('h1').evaluate(node => getComputedStyle(node).color), 'rgb(0, 128, 128)');
    assert.equal(await page.locator('iframe').getAttribute('sandbox'), '');
    assert.equal(await frame.locator('script,a,form,iframe,img,svg,link,object,video,base').count(), 0);
    assert.equal(await frame.locator('body').evaluate(() => typeof window.electron), 'undefined');
    assert.equal(await frame.locator('body').evaluate(() => window.origin), 'null');
    assert.equal(await page.evaluate(() => window.executed), false);
    assert.equal(await page.locator('dialog').evaluate(d => d.scrollWidth <= d.clientWidth && d.clientHeight <= innerHeight), true);
    assert.equal(await page.evaluate(() => document.activeElement.textContent), '返回任务详情');
    await frame.getByText('正文').click();
    await page.waitForFunction(() => document.activeElement?.textContent === '返回任务详情');
    await page.keyboard.press('Escape');
    await page.locator('dialog').waitFor({ state: 'detached' });
    assert.equal(await open.evaluate(button => button === document.activeElement), true);
    if (host === 'Chrome') {
      const pending = page.waitForEvent('download');
      await page.getByRole('button', { name: '下载' }).click();
      const download = await pending;
      assert.deepEqual(await readFile(await download.path()), Buffer.from(html));
    }
    const purposes = host === 'Chrome' ? ['preview', 'download'] : ['preview'];
    assert.deepEqual((await calls()).filter(entry => entry.action === 'file'), purposes.map(purpose =>
      ({ action: 'file', query: { ...query, ref: file.ref, purpose } })));
    assert.equal(page.url(), origin + '/');
    assert.deepEqual(unexpected, []);
    t.diagnostic(await page.evaluate(() => navigator.userAgent));
  });
}
