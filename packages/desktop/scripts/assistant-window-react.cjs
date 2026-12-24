#!/usr/bin/env node
// After pnpm --filter @originos/web build, from the repository root:
// env -u ELECTRON_RUN_AS_NODE node packages/desktop/scripts/assistant-window-react.cjs
const assert = require('node:assert/strict');
const { once } = require('node:events');
const fs = require('node:fs/promises');
const { createRequire } = require('node:module');
const path = require('node:path');
const electron = require('electron');

const webDir = path.resolve(__dirname, '../../web');
const fromWeb = createRequire(path.join(webDir, 'package.json'));
const { run, provider, listen, scope, report, bounded } = fromWeb('./scripts/assistant-window-fixture.cjs');
const { checkHistory, sessionFile } = fromWeb('./scripts/assistant-window-cases.cjs');
const question = '你好';
const drawer = 'nav[aria-label="会话列表"]';
const rows = `${drawer} li[data-session-id] > button:first-child`;
const current = `${rows}[aria-current="true"]`;
const row = id => `${drawer} li[data-session-id="${id}"] > button:first-child`;
const label = name => `[aria-label="${name}"]`;

async function verifyHistory(id, reply, state) {
  const { data } = JSON.parse(await fs.readFile(sessionFile(id), 'utf8'));
  checkHistory(data.messages, reply, state, question);
  assert.equal(data.messages.at(-1).metadata.assistantTurnState, state);
}

// Chromium runs the Web client without a preload. Observe rendered state and send
// keyboard events through WebContents. The page owns its fetches and SSE subscriptions.
function page(win, model) {
  const contents = win.webContents;
  const evaluate = (fn, ...args) => contents.executeJavaScript(`(${fn})(...${JSON.stringify(args)})`);
  const wait = (description, predicate, ...args) => bounded(contents.executeJavaScript(`
    new Promise(resolve => {
      const check = () => {
        if ((${predicate})(...${JSON.stringify(args)})) resolve(true);
        else requestAnimationFrame(check);
      };
      check();
    })
  `), description);

  function key(keyCode) {
    contents.sendInputEvent({ type: 'keyDown', keyCode });
    if (keyCode === 'Enter') contents.sendInputEvent({ type: 'char', keyCode: '\r' });
    contents.sendInputEvent({ type: 'keyUp', keyCode });
  }
  async function enter(selector) {
    await wait('enabled control', s => document.querySelector(s)?.disabled === false, selector);
    await evaluate(s => document.querySelector(s).focus(), selector);
    key('Enter');
  }
  function focus() {
    win.show();
    win.focus();
    contents.focus();
  }
  const ready = () => wait('empty enabled composer', () => {
    const input = document.querySelector('[aria-label="消息"]');
    return input && !input.disabled && !input.value;
  });
  const visible = text => wait('complete visible reply', value => document.body.innerText.includes(value), text);
  const focused = name => wait('dialog focus', text => document.activeElement?.innerText === text, name);
  const closed = () => wait('assistant window removal', () => !document.querySelector('[aria-label="Close"]'));
  async function open() {
    focus();
    await wait('Home hydration', () => document.body.innerText.includes('我的助手')
      && document.querySelector('[aria-label="Notifications"]'));
    assert.equal(await evaluate(() => typeof window.electron), 'undefined');
    assert.deepEqual(await evaluate(() => [innerWidth, innerHeight]), [400, 300]);
    await evaluate(agentId => window.dispatchEvent(new CustomEvent('dock:action', {
      detail: { action: 'launch-agent', agentId, agentType: 'assistant', agentName: 'Fixture26' },
    })), scope.entryId);
    await enter(label('Maximize'));
    await wait('maximized assistant', () => document.querySelector('[aria-label="Restore"]'));
    await ready();
  }
  async function ask() {
    await ready();
    const arrival = model.expect(question);
    await evaluate(() => document.querySelector('[aria-label="消息"]').focus());
    await contents.insertText(question);
    key('Enter');
    const request = await bounded(arrival, 'provider request');
    await wait('active turn', () => document.querySelector('[aria-label="停止生成"]'));
    return request;
  }
  async function newSession() {
    await enter(label('新建会话'));
    await ready();
  }
  async function showSessions() {
    await enter(label('展开会话列表'));
    await wait('selected session in drawer', s => document.querySelector(s), current);
    return evaluate(s => document.querySelector(s).closest('li').dataset.sessionId, current);
  }
  async function backgroundId() {
    const other = `${rows}:not([aria-current])`;
    await wait('one running background session', s =>
      [...document.querySelectorAll(s)].filter(b => b.innerText.includes('运行中')).length === 1, other);
    return evaluate(s => [...document.querySelectorAll(s)].find(b => b.innerText.includes('运行中'))
      .closest('li').dataset.sessionId, other);
  }
  async function select(id) {
    await enter(row(id));
    await wait('drawer dismissal', s => !document.querySelector(s), drawer);
  }
  return { win, contents, evaluate, wait, key, enter, focus, ready, visible, focused, closed,
    open, ask, newSession, showSessions, backgroundId, select };
}

async function concurrentClose(view, model) {
  await view.open();
  const a = await view.ask();
  await view.newSession();
  const b = await view.ask();
  a.live();
  b.live();
  assert.equal(model.count, 2);
  const bId = await view.showSessions();
  const aId = await view.backgroundId();
  assert.notEqual(aId, bId);
  await view.select(aId);

  // The scheduler renders four characters immediately. Withhold every subsequent
  // event until Chromium has rendered the rest of this single delta on its own.
  const long = '甲会话正在持续生成这一段较长的回复，切换回来后仍然需要完整可见。';
  a.delta(long);
  await view.visible(long);
  a.live();
  b.live();
  report('T01/T02 two identical questions reached the provider before first token, full long delta rendered after switching');

  const close = async () => {
    await view.enter(label('Close'));
    await view.wait('two active sessions', () => {
      const dialog = document.querySelector('[role="alertdialog"]');
      return dialog?.innerText.includes('2 个会话') && dialog.querySelectorAll('li').length === 2;
    });
    await view.focused('取消');
  };
  await close();
  assert(await view.evaluate(() => {
    const buttons = document.querySelectorAll('[role="alertdialog"] button');
    return buttons.length === 2 && [...buttons].every(button => {
      const r = button.getBoundingClientRect();
      return r.width > 0 && r.height > 0 && r.left >= 0 && r.top >= 0 && r.right <= innerWidth && r.bottom <= innerHeight;
    });
  }), 'close controls outside 400x300 viewport');
  view.key('Tab');
  await view.focused('停止并关闭');
  view.key('Tab');
  await view.focused('取消');
  view.key('Escape');
  await view.wait('cancel and return focus', () => !document.querySelector('[role="alertdialog"]')
    && document.activeElement === document.querySelector('[aria-label="Close"]'));
  a.live();
  b.live();
  const tail = '取消后继续。';
  a.delta(tail);
  await view.visible(long + tail);
  report('T09 400x300 controls, Tab cycle, Esc, focus return and ongoing stream verified');

  await close();
  view.key('Tab');
  await view.focused('停止并关闭');
  view.key('Enter');
  await Promise.all([a.stopped(), b.stopped(), view.closed()]);
  await verifyHistory(aId, long + tail, 'stopped');
  await verifyHistory(bId, '', 'stopped');
  assert.equal(model.count, 2);
  report('T10 both streams stopped on confirmation, partial and pre-token histories persisted once');
}

async function reload(first, second, origin, model) {
  await first.open();
  const a = await first.ask();
  await first.newSession();
  const emptyId = await first.showSessions();
  const aId = await first.backgroundId();
  const reply = '甲会话已完整保存';
  a.finish(reply);
  await first.wait('background completion unread', s => document.querySelector(s)?.innerText.includes('未读'), row(aId));
  assert(await first.evaluate(s => document.querySelector(s)?.hasAttribute('aria-current'), row(emptyId)));
  await first.select(aId);
  await first.visible(reply);
  await first.ready();
  assert.equal(await first.showSessions(), aId);
  await first.wait('read after display', s => document.querySelector(s)?.innerText.includes('未读') === false, current);
  await first.select(aId);
  await verifyHistory(aId, reply, 'completed');
  report('T03 background completion marked unread until selected and displayed');

  await second.win.loadURL(origin + '/');
  await second.open();
  const b = await second.ask();
  b.delta('乙会话');
  await second.visible('乙会话');
  const detached = Promise.withResolvers();
  const { webRequest } = first.contents.session;
  webRequest.onCompleted(info => {
    if (info.method === 'DELETE' && info.url === origin + '/api/agent/sessions/window') {
      detached.resolve(info.statusCode);
    }
  });
  try {
    const loaded = once(first.contents, 'did-finish-load');
    first.win.reload();
    await bounded(loaded, 'first document reload');
    assert.equal(await bounded(detached.promise, 'pagehide release'), 204);
  } finally {
    webRequest.onCompleted(null);
  }
  await first.open();
  assert.notEqual(await first.showSessions(), aId);
  await first.select(aId);
  await first.visible(reply);
  await first.ready();
  b.live();
  assert.equal(model.count, 4);
  await first.enter(label('Close'));
  await first.closed();
  second.focus();
  b.finish('独立完成');
  await second.visible('乙会话独立完成');
  await second.ready();
  const bId = await second.showSessions();
  assert.notEqual(bId, aId);
  await verifyHistory(bId, '乙会话独立完成', 'completed');
  await second.select(bId);
  await second.enter(label('Close'));
  await second.closed();
  assert.equal(model.count, 4);
  report('T06/T10 reload DELETE 204, exact A history restored, second document B finished without resubmission');
}

run(__filename, async () => {
  const { app, BrowserWindow, session } = electron;
  const profile = path.join(process.cwd(), 'profile');
  app.setPath('userData', profile);
  app.setPath('sessionData', profile);
  app.setAppLogsPath(path.join(profile, 'logs'));
  await app.whenReady();
  const model = await provider();
  const config = path.join(process.env.DATA_ROOT, 'user-config.json');
  const settings = JSON.parse(await fs.readFile(config, 'utf8'));
  await fs.writeFile(config, JSON.stringify({ ...settings, preferences: { showOnboarding: false } }));
  const web = fromWeb('next')({ dev: false, dir: webDir, hostname: '127.0.0.1' });
  await web.prepare();
  const server = await listen(web.getRequestHandler());
  session.defaultSession.webRequest.onBeforeRequest((request, done) => {
    done({ cancel: new URL(request.url).origin !== server.origin });
  });
  const makePage = () => page(new BrowserWindow({
    width: 400, height: 300, useContentSize: true, frame: false, show: false,
    webPreferences: { contextIsolation: true, nodeIntegration: false, backgroundThrottling: false },
  }), model);
  const first = makePage();
  const second = makePage();
  try {
    await first.win.loadURL(server.origin + '/');
    await concurrentClose(first, model);
    await reload(first, second, server.origin, model);
    model.verify();
  } finally {
    first.win.destroy();
    second.win.destroy();
    server.close();
    model.close();
    await web.close();
  }
  report('PASS');
  app.exit(0);
}, electron);
