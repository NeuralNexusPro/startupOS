// Run separately with node --test on a host with Electron and a display.
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');

async function checkRenderer() {
  const { app, BrowserWindow, protocol, safeStorage } = require('electron');
  await app.whenReady();
  const root = process.env.DATA_ROOT;
  assert.ok(root && path.join(root, 'profile') === app.getPath('userData'), '必须使用测试进程的临时数据根');
  require('tsx/cjs');
  require('tsx/esm/api').register();
  const { ElectronWindowManager } = require('../../window-manager.ts');
  const { CollaborationService } = require('../collaboration-service.ts');
  const { createReport, html } = require('./collaboration-report.ts');
  const run = await createReport(root, '用户');
  const before = await run.disk();
  const rendererUrl = 'http://127.0.0.1:3111/';
  protocol.handle('http', () => new Response('<!doctype html><title>ACB.10</title>', {
    headers: { 'Content-Type': 'text/html' },
  }));
  const manager = new ElectronWindowManager({ rendererUrl });
  const service = new CollaborationService(event => manager.isTaskBoardSender(event), {
    storage: safeStorage,
    currentViewer: target => target.runId === run.query.runId ? { userId: 'default', approverName: '用户' } : undefined,
  });
  const win = new BrowserWindow({
    show: false, webPreferences: {
      preload: path.join(root, 'preload.js'), contextIsolation: true, nodeIntegration: false, sandbox: false,
    },
  });
  manager.setMainWindow(win);
  await win.loadURL(rendererUrl);
  const request = command => win.webContents.executeJavaScript(
    '(async () => { const result = await window.electron.collaboration.readStandaloneDeliverables(' +
    JSON.stringify(command) + '); return result.bytes instanceof Uint8Array ' +
    '? { text: new TextDecoder().decode(result.bytes), state: result.file.state } : result; })()',
  );
  const { query } = run;
  const view = await request({ action: 'list', query });
  assert.equal(view.status, 'available');
  const command = { action: 'file', query: { ...query, ref: view.files[0].ref, purpose: 'preview' } };
  assert.deepEqual(await request(command), { text: html, state: 'pending_hitl' });
  assert.deepEqual(await request({ ...command, path: run.file }), { status: 'unavailable' });
  assert.deepEqual(await run.disk(), before);
  await fs.unlink(path.join(run.folder, 'binding.json'));
  assert.deepEqual(await request(command), { status: 'unavailable' });
  service.dispose();
  win.destroy();
}

if (process.versions.electron) {
  const { app } = require('electron');
  app.dock?.hide();
  checkRenderer().then(() => app.exit(0), error => { console.error(error); app.exit(1); });
} else {
  require('node:test')('ACB.10-C9/C10 Electron 真实隔离主框架经 preload 读取待审文件，撤权后拒绝', async () => {
    const ts = require('typescript');
    const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'acb10-electron-')));
    try {
      for (const name of ['preload', 'ipc-protocol']) {
        const source = await fs.readFile(path.resolve(__dirname, '../../' + name + '.ts'), 'utf8');
        const js = ts.transpileModule(source, { compilerOptions: {
          module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022,
        } });
        await fs.writeFile(path.join(root, name + '.js'), js.outputText);
      }
      const env = { ...process.env, DATA_ROOT: root };
      delete env.ELECTRON_RUN_AS_NODE;
      const result = spawnSync(require('electron'), ['--user-data-dir=' + path.join(root, 'profile'), __filename], {
        env, encoding: 'utf8', timeout: 30000,
      });
      assert.ifError(result.error);
      assert.equal(result.status, 0, result.stdout + result.stderr);
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });
}
