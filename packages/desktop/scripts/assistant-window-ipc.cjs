#!/usr/bin/env node
// Run after desktop build, prepare-core-runtime.js and prepare-core-dev-runtime.js.
// env -u ELECTRON_RUN_AS_NODE node packages/desktop/scripts/assistant-window-ipc.cjs
// Add --private-tool to exercise the Agent Tool.md module in place of execute_command.
const assert = require('node:assert/strict');
const { once } = require('node:events');
const { randomUUID } = require('node:crypto');
const fs = require('node:fs/promises');
const path = require('node:path');
const electron = require('electron');
const { scope, run, bounded, report, listen, provider } = require('../../web/scripts/assistant-window-fixture.cjs');
const { client, denied, overlap, toolStage, blockedWork, holdSave, sessionFile, checkHistory, verifyFile } = require('../../web/scripts/assistant-window-cases.cjs');

const mainDir = path.resolve(__dirname, '../../../dist-electron/desktop/src/main');
const preload = path.join(mainDir, 'preload.js');

// A loopback document lets the production preload cross contextIsolation in every main frame.
// Keep the queues in the renderer, so every assertion observes IPC after delivery.
function renderer() {
  const queues = new Map();
  const readers = new Map();
  window.closedIds = [];
  window.electron.ipcRenderer.on('window:closed', id => {
    window.closedIds.push(id);
    window.dispatchEvent(new Event('windowclosed'));
  });
  window.electron.assistantWindow.onEvent(frame => {
    const id = frame.requestId;
    const resolve = readers.get(id);
    if (resolve) {
      readers.delete(id);
      resolve(frame);
    } else {
      if (!queues.has(id)) queues.set(id, []);
      queues.get(id).push(frame);
    }
  });
  window.nextFrame = id => queues.get(id)?.shift() || new Promise(resolve => readers.set(id, resolve));
  window.waitForClose = (id, index) => new Promise(resolve => {
    const check = () => {
      if (window.closedIds[index] !== id) return;
      window.removeEventListener('windowclosed', check);
      resolve(true);
    };
    window.addEventListener('windowclosed', check);
    check();
  });
}

const evaluate = (win, code) => win.webContents.executeJavaScript(code);
const ipc = (win, channel, arg) => evaluate(win,
  `window.electron.ipcRenderer.invoke(${JSON.stringify(channel)}, ${JSON.stringify(arg)})`);

async function desktop(model) {
  const { app, BrowserWindow, session } = electron;
  const { ElectronWindowManager } = require(path.join(mainDir, 'window-manager.js'));
  const server = await listen((_request, response) => {
    response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    response.end(`<!doctype html><title>OS.26</title><script>(${renderer})();</script>`);
  });
  session.defaultSession.webRequest.onBeforeRequest((request, done) => {
    done({ cancel: new URL(request.url).origin !== server.origin });
  });
  const manager = new ElectronWindowManager({ rendererUrl: server.origin });
  const home = new BrowserWindow({
    show: false, webPreferences: { preload, contextIsolation: true, nodeIntegration: false, sandbox: false },
  });
  manager.setMainWindow(home);
  await home.loadURL(server.origin + '/');
  const config = id => ({
    id, route: '/window', title: 'OS.26', width: 400, height: 300,
    query: { ...scope, windowType: 'agent', agentType: 'assistant', agentId: scope.entryId },
  });
  async function create(id) {
    const loaded = new Promise(resolve => app.once('browser-window-created', (_event, win) => {
      win.webContents.once('did-finish-load', () => resolve(win));
    }));
    assert.equal(await ipc(home, 'window:create', config(id)), id);
    const win = await bounded(loaded, 'registered BrowserWindow');
    assert.deepEqual(win.getSize(), [400, 300]);
    const invoke = body => evaluate(win, `window.electron.assistantWindow.invoke(${JSON.stringify(body)})`);
    const send = async body => ({
      receipt: await invoke(body),
      next: () => evaluate(win, `window.nextFrame(${JSON.stringify(body.requestId)})`),
    });
    async function minimize() {
      const minimized = once(win, 'minimize');
      await ipc(home, 'window:minimize', id);
      await bounded(minimized, 'minimize');
      assert(win.isMinimized());
      const restored = once(win, 'restore');
      await ipc(home, 'window:focus', id);
      await bounded(restored, 'restore');
      assert(!win.isMinimized());
    }
    return client({ win, id, invoke, send, minimize }, model);
  }
  return { home, manager, create, config, close: server.close };
}

// Control only the native button response. All preflight, stop, save and close decisions
// are made by the compiled main process. An unsolicited second modal fails immediately.
function dialogs() {
  let awaiting;
  let count = 0;
  let unexpected = false;
  electron.dialog.showMessageBox = (parent, options) => {
    count++;
    if (!awaiting) {
      unexpected = true;
      return Promise.resolve({ response: 0 });
    }
    const notify = awaiting;
    awaiting = undefined;
    return new Promise(resolve => notify({ parent, options, answer: response => resolve({ response }) }));
  };
  async function prompt(trigger, parent, size, retry = false) {
    const pending = new Promise(resolve => { awaiting = resolve; });
    await trigger();
    const box = await bounded(pending, 'native confirmation');
    assert.equal(box.parent, parent);
    const { message, detail, defaultId, cancelId, buttons } = box.options;
    assert.deepEqual([defaultId, cancelId], [0, 0]);
    assert.deepEqual(buttons, retry ? ['返回窗口', '重试'] : ['取消', '停止并关闭']);
    if (retry) {
      assert.match(message, /窗口已保留/);
    } else {
      assert(message.includes(`${size} 个会话`));
      assert.match(detail, /停止.*保留/);
      const titles = detail.split('\n').slice(2);
      assert.equal(titles.length, size);
      assert.equal(new Set(titles).size, size);
    }
    return box;
  }
  return {
    prompt,
    get count() {
      assert(!unexpected, 'unexpected duplicate dialog');
      return count;
    },
  };
}

async function shortcut(win) {
  win.focus();
  win.webContents.focus();
  const received = once(win.webContents, 'before-input-event');
  const modifiers = [process.platform === 'darwin' ? 'meta' : 'control'];
  for (const type of ['keyDown', 'keyUp']) win.webContents.sendInputEvent({ type, keyCode: 'W', modifiers });
  const [, input] = await bounded(received, 'close accelerator');
  assert.equal(input.key.toLowerCase(), 'w');
  assert(input[modifiers[0]]);
}

async function closeAndRead(owner, home, trigger, checks = []) {
  const { win, id } = owner;
  const closed = once(win, 'closed');
  const index = await evaluate(home, 'window.closedIds.length');
  const notified = evaluate(home, `window.waitForClose(${JSON.stringify(id)}, ${index})`);
  const reads = Promise.withResolvers();
  win.on('close', event => {
    if (event.defaultPrevented) return;
    reads.resolve(Promise.all(checks.map(([turn, answer, state]) => verifyFile(turn, answer, state))));
  });
  await trigger();
  await bounded(Promise.all([closed, notified, reads.promise]), 'approved close, history and Home notification');
  assert.equal(await evaluate(home, 'window.closedIds.length'), index + 1);
  assert(win.isDestroyed());
}

async function exercise(host, model, modal) {
  const { home, create, config } = host;
  const owner = await create('owner');
  const sibling = await create('sibling');
  await assert.rejects(ipc(sibling.win, 'window:create', config('spoof')));
  denied(await sibling.raw('list', { window: owner.identity }), 'OWNERSHIP_MISMATCH');
  await ipc(sibling.win, 'window:close', owner.id);
  assert(!owner.win.isDestroyed());
  await overlap(owner, sibling, model, owner.minimize);
  await toolStage(owner, model, owner.minimize);
  report('T02/T06 400x300 native minimize/restore, main-frame ownership and IPC batch delivery');

  const c = await sibling.send('secret-C');
  const partial = await owner.send();
  const early = await owner.send();
  const idle = await owner.open();
  const cancel = await modal.prompt(() => owner.win.close(), owner.win, 2);
  owner.win.close();
  await ipc(home, 'window:close', owner.id);
  assert.equal(modal.count, 1);
  await partial.delta('保留');
  cancel.answer(cancel.options.cancelId);
  assert.equal((await owner.select(idle.sessionId)).sessionId, idle.sessionId);
  assert.deepEqual(await evaluate(home, 'window.closedIds'), []);
  for (const turn of [partial, early, c]) turn.model.live();
  const keyboard = await modal.prompt(() => shortcut(owner.win), owner.win, 2);
  keyboard.answer(keyboard.options.defaultId);
  assert.equal((await owner.select(idle.sessionId)).sessionId, idle.sessionId);
  assert.equal(modal.count, 2);
  assert.deepEqual(await evaluate(home, 'window.closedIds'), []);
  report('T09 close + duplicate close + Home IPC coalesced, shortcut cancelled, Home retained window');

  const confirm = await modal.prompt(() => ipc(home, 'window:close', owner.id), owner.win, 2);
  const save = holdSave(partial.target.sessionId, data => data.messages.at(-1).metadata.assistantTurnState === 'stopped');
  await closeAndRead(owner, home, async () => {
    confirm.answer(1);
    try {
      await save.entered();
      await Promise.all([partial.model.stopped(), early.model.stopped()]);
      assert.equal((await partial.status()).saved, false);
      assert(!owner.win.isDestroyed());
      assert.deepEqual(await evaluate(home, 'window.closedIds'), []);
    } finally {
      save.release();
    }
  }, [[partial, '保留', 'stopped'], [early, '', 'stopped']]);
  c.model.live();
  assert.deepEqual(await evaluate(home, 'window.closedIds'), ['owner']);
  const count = model.count;
  const reopened = await create(owner.id);
  assert.notEqual(reopened.identity.windowId, owner.identity.windowId);
  denied(await reopened.raw('list', { window: owner.identity }), 'WINDOW_EXPIRED');
  for (const [turn, answer] of [[partial, '保留'], [early, '']]) {
    checkHistory((await reopened.open(turn.target.sessionId, true)).messages, answer, 'stopped');
  }
  assert.equal(model.count, count);
  c.model.finish('独立完成');
  await c.settled('completed', '独立完成');
  report('T10 stopped both upstreams and read histories on approved close, rejected stale window, C completed');
  const work = await blockedWork(reopened, model);
  const stopWork = await modal.prompt(() => reopened.win.close(), reopened.win, 2);
  await closeAndRead(reopened, home, () => stopWork.answer(1), [[work.tool, '', 'stopped']]);
  await work.stopped();
  const paused = await create('paused');
  await work.restore(paused);
  const prompts = modal.count;
  await closeAndRead(paused, home, () => paused.win.close());
  assert.equal(modal.count, prompts);
  report('T09 paused-only native window closed without prompting');

  const retry = await create('retry');
  const id = randomUUID();
  const opening = holdSave(id, () => true);
  const created = retry.open(id);
  try {
    await opening.entered();
    const query = await modal.prompt(() => retry.win.close(), retry.win, 0, true);
    assert.match(query.options.message, /无法确认/);
    assert(!retry.win.isDestroyed());
    query.answer(0);
  } finally {
    opening.release();
  }
  await created;
  report('T11 preflight during create retained native window and allowed later requests');
  const finished = await retry.send();
  const broken = await retry.send();
  await broken.delta('待重试');
  const first = await modal.prompt(() => retry.win.close(), retry.win, 2);
  finished.model.finish('自然完成');
  await finished.settled('completed', '自然完成');
  const file = sessionFile(broken.target.sessionId);
  await fs.rename(file, file + '.held');
  const failure = await modal.prompt(() => first.answer(1), retry.win, 2, true);
  await broken.model.stopped();
  assert.match(failure.options.detail, /已完成/);
  assert.match(failure.options.detail, /保存/);
  assert(!retry.win.isDestroyed());
  assert(!(await evaluate(home, 'window.closedIds')).includes(retry.id));
  assert.equal((await broken.status()).state, 'save_failed');
  await fs.rename(file + '.held', file);
  await closeAndRead(retry, home, () => failure.answer(1), [[finished, '自然完成', 'completed'], [broken, '待重试', 'stopped']]);
  report('T11 natural completion preserved, failed save retained native window, retry saved once');
  await quit(host, model, modal, await create('last'), sibling);
}

async function quit(host, model, modal, owner, sibling) {
  const { app, BrowserWindow } = electron;
  const { createAssistantExitHandler } = require(path.join(mainDir, 'services/assistant-window-close.js'));
  const a = await owner.send();
  const b = await sibling.send();
  const calls = model.count;
  const prompts = modal.count;
  let prepared = 0;
  const prepare = async () => {
    prepared++;
    assert(!owner.win.isDestroyed() && !sibling.win.isDestroyed());
    await Promise.all([a.model.stopped(), b.model.stopped()]);
    await verifyFile(a, '退出前', 'stopped');
    await verifyFile(b, '另一窗', 'stopped');
    host.manager.closeAllWindows();
  };
  const handler = createAssistantExitHandler(() => host.manager.confirmAssistantExit(), prepare, () => app.quit());
  app.on('before-quit', handler.beforeQuit);
  const cancel = await modal.prompt(() => app.quit(), host.home, 2);
  const decision = handler.requestExit();
  app.quit();
  await a.delta('退出前');
  cancel.answer(0);
  assert.equal(await decision, false);
  assert.equal(prepared, 0);
  assert.equal(modal.count, prompts + 1);
  assert(!owner.win.isDestroyed() && !sibling.win.isDestroyed() && !host.home.isDestroyed());
  a.model.live();
  await b.delta('另一窗');
  const confirm = await modal.prompt(() => app.quit(), host.home, 2);
  assert.match(confirm.options.detail, /窗口 1/);
  assert.match(confirm.options.detail, /窗口 2/);
  const closing = handler.requestExit();
  app.once('will-quit', () => {
    assert.equal(prepared, 1);
    assert.equal(BrowserWindow.getAllWindows().length, 0);
    assert.equal(modal.count, prompts + 2);
    assert.equal(model.count, calls);
    report('T12 app.quit cancelled then approved, 2 windows, 1 prompt per decision, saved before cleanup');
    model.verify();
    model.close();
    host.close();
    report('PASS');
  });
  confirm.answer(1);
  assert.equal(await closing, true, 'global stop/save or cleanup failed');
}

function runDesktop(file, suite, setup = provider) {
  run(file, async () => {
    const { app } = electron;
    const profile = path.join(process.cwd(), 'profile');
    app.setPath('userData', profile);
    app.setPath('sessionData', profile);
    app.setAppLogsPath(path.join(profile, 'logs'));
    await app.whenReady();
    assert.equal(app.getPath('userData'), profile);
    const model = await setup();
    const modal = dialogs();
    const host = await desktop(model);
    await suite(host, model, modal);
  }, electron);
}

// Electron's default app imports the entry module, so require.main can refer to its loader.
const isEntry = file => require.main?.filename === file || process.argv.includes(file);
if (isEntry(__filename)) runDesktop(__filename, exercise);
module.exports = { isEntry, runDesktop, closeAndRead, mainDir };
