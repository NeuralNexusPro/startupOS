// OS.26. Both runners use a fresh child process. No inherited credentials, profile or fixed ports.
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const fs = require('node:fs/promises');
const http = require('node:http');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { createInterface } = require('node:readline');

const scope = { entryType: 'agent', entryId: 'os26-fixture', projectId: 'os26-fixture' };
const report = line => console.log(`[OS.26] ${line}`);
const root = process.env.DATA_ROOT;
const localPorts = new Set();

async function bounded(promise, label, ms = 20000) {
  let timer;
  try {
    return await Promise.race([promise, new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(`timeout waiting for ${label}`)), ms);
    })]);
  } finally {
    clearTimeout(timer);
  }
}

async function launch(file, electron) {
  const dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'assistant-window-')));
  const profile = path.join(dir, 'profile');
  const env = {
    HOME: dir, USERPROFILE: dir, TMPDIR: dir, TMP: dir, TEMP: dir,
    DATA_ROOT: path.join(dir, 'data'), MONOREPO_ROOT: path.resolve(__dirname, '../../..'),
    OS26_PRIVATE_TOOL: process.argv.includes('--private-tool') ? '1' : '0',
    NODE_ENV: 'production', NEXT_TELEMETRY_DISABLED: '1', __NEXT_PROCESSED_ENV: 'true',
  };
  for (const key of ['PATH', 'SystemRoot', 'LANG', 'DISPLAY', 'WAYLAND_DISPLAY', 'XDG_RUNTIME_DIR']) {
    if (process.env[key]) env[key] = process.env[key];
  }
  try {
    await fs.mkdir(profile);
    const args = electron ? [`--user-data-dir=${profile}`, '--disable-background-networking'] : [];
    const child = spawn(electron || process.execPath, [...args, file, '--isolated'], {
      env, cwd: dir, stdio: ['ignore', 'pipe', 'pipe'],
    });
    // The application logs may include paths and runtime configuration. Only emit test evidence.
    let passed = false;
    for (const stream of [child.stdout, child.stderr]) {
      createInterface({ input: stream }).on('line', line => {
        if (line.startsWith('[OS.26] ')) {
          console.log(line);
          if (line === '[OS.26] PASS') passed = true;
        }
      });
    }
    const stop = () => child.kill('SIGKILL');
    process.once('SIGINT', stop);
    process.once('SIGTERM', stop);
    const watchdog = setTimeout(stop, 120000);
    try {
      const [code, signal] = await once(child, 'close');
      assert(code === 0 && passed, `acceptance failed (${signal || code})`);
    } finally {
      clearTimeout(watchdog);
      process.off('SIGINT', stop);
      process.off('SIGTERM', stop);
    }
  } finally {
    await fs.rm(dir, { recursive: true, force: true, maxRetries: 4 });
  }
}

async function listen(handler) {
  const server = http.createServer(handler);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address();
  localPorts.add(port);
  return {
    origin: `http://127.0.0.1:${port}`,
    close() {
      server.close();
      server.closeAllConnections();
      localPorts.delete(port);
    },
  };
}

// Restrict Node HTTP clients (including fetch) in the disposable child, before loading either host.
function restrictNetwork() {
  const connect = net.Socket.prototype.connect;
  net.Socket.prototype.connect = function (...args) {
    const [first, second] = Array.isArray(args[0]) ? args[0] : args;
    const host = typeof first === 'object' ? first.host : second;
    const port = typeof first === 'object' ? first.port : first;
    assert(host === '127.0.0.1' && localPorts.has(Number(port)), 'non-fixture socket blocked');
    return connect.apply(this, args);
  };
}

async function provider() {
  assert.equal(root, path.join(process.cwd(), 'data'));
  restrictNetwork();
  const pending = [];
  const calls = [];
  let judges = 0;
  const model = 'gpt-4o';
  const privateTool = process.env.OS26_PRIVATE_TOOL === '1';
  const toolName = privateTool ? 'fixture_gate' : 'execute_command';
  const args = privateTool ? {} : { command: 'node assistant-window-gate.cjs' };
  const server = await listen(async (request, response) => {
    if (request.url === '/v1/models') {
      response.writeHead(200, { 'content-type': 'application/json' });
      return response.end(JSON.stringify({ data: [{ id: model, context_window: 128000 }] }));
    }
    const tool = request.url === '/tool';
    if (!tool && request.url !== '/v1/chat/completions') return response.writeHead(404).end();
    let body = '';
    for await (const chunk of request) body += chunk;
    const input = tool ? {} : JSON.parse(body);
    const judge = input.messages?.some(message =>
      ['system', 'developer'].includes(message.role) && JSON.stringify(message.content).includes('strict task-completion judge'));
    const payload = '{"status":"complete","reason":"ok"}';
    if (judge) {
      judges++;
      if (!input.stream) {
        response.writeHead(200, { 'content-type': 'application/json' });
        return response.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: payload }, finish_reason: 'stop' }] }));
      }
    }
    response.writeHead(200, { 'content-type': tool ? 'text/plain' : 'text/event-stream' });
    response.flushHeaders();
    const closed = once(response, 'close');
    function chunk(delta, finish_reason = null) {
      assert(!response.destroyed && !response.writableEnded, 'provider stream already closed');
      const data = { model, choices: [{ index: 0, delta, finish_reason }] };
      response.write(`data: ${JSON.stringify(data)}\n\n`);
      if (finish_reason) response.end('data: [DONE]\n\n');
    }
    if (judge) return chunk({ role: 'assistant', content: payload }, 'stop');
    const expected = pending.shift();
    assert(expected, 'unexpected model or tool request');
    assert.equal(tool, expected.tool, 'unexpected request type');
    if (!tool) {
      assert.equal(input.stream, true);
      if (expected.question) {
        const last = input.messages.findLast(message => message.role === 'user');
        assert(JSON.stringify(last?.content).includes(expected.question), 'wrong model input');
      }
    }
    calls.push(response);
    expected.resolve({
      live() { assert(!response.destroyed && !response.writableEnded, 'premature stop'); },
      delta(content) { chunk({ role: 'assistant', content }); },
      finish(content) { chunk({ content }, 'stop'); },
      invokeTool() {
        assert(input.tools?.some(item => item.function.name === toolName), 'fixture tool not registered');
        chunk({ role: 'assistant', tool_calls: [{
          index: 0, id: 'gate_1', type: 'function', function: { name: toolName, arguments: JSON.stringify(args) },
        }] }, 'tool_calls');
      },
      release() { assert(tool); response.end('ok'); },
      async stopped() {
        await bounded(closed, 'upstream cancellation');
        assert.equal(response.writableEnded, false, 'expected an aborted provider request');
      },
    });
  });
  // Refuse to reuse a data tree even if the internal child flag is supplied by hand.
  await fs.mkdir(root);
  const dir = path.join(root, 'agents', scope.entryId);
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(path.join(dir, 'Agent.md'), '---\nagentType: assistant\n---\nfixture-private-policy');
  // --private-tool exercises Tool.md loading separately from managed shell execution.
  if (!privateTool) {
    await fs.writeFile(path.join(dir, 'assistant-window-gate.cjs'),
      `fetch('${server.origin}/tool').then(r => r.text()).then(text => console.log(text));`);
  } else {
    await fs.writeFile(path.join(dir, 'Tool.md'), '---\nruntimeModule: gate.cjs\nallowedTools: [fixture_gate]\n---\n');
    await fs.writeFile(path.join(dir, 'gate.cjs'), `exports.createTools = async () => [{
    name: 'fixture_gate', label: 'gate', description: 'Local fixture', enabled: true, category: 'system',
    parameters: { type: 'object', properties: {} },
    async execute(_id, _args, signal) {
      const result = await fetch('${server.origin}/tool', { signal });
      return { content: [{ type: 'text', text: await result.text() }] };
    }
  }];`);
  }
  await fs.writeFile(path.join(root, 'user-config.json'), JSON.stringify({
    llm: { provider: 'openai-compatible', model, baseUrl: server.origin + '/v1', apiKey: 'local-fixture-only' },
  }));
  return {
    toolName,
    get count() { return calls.length; },
    expect(question, tool = false) {
      return new Promise(resolve => pending.push({ resolve, question, tool }));
    },
    verify() {
      assert.equal(pending.length, 0);
      assert(calls.every(response => response.writableEnded || response.destroyed), 'live upstream after close');
      const tools = calls.filter(response => response.req.url === '/tool').length;
      report(`provider model=${calls.length - tools} tool=${tools} judge=${judges} outstanding=0`);
    },
    close: server.close,
  };
}

function run(file, main, electron) {
  if (!process.argv.includes('--isolated')) {
    launch(file, electron).catch(error => { console.error(error.message); process.exitCode = 1; });
    return;
  }
  assert(process.cwd() === process.env.HOME && path.basename(process.cwd()).startsWith('assistant-window-'),
    'run the script through its isolated launcher');
  const fail = error => {
    const where = error?.stack?.match(/assistant-window-[\w-]+\.cjs:\d+:\d+/)?.[0] ?? '';
    const reason = error?.code === 'ERR_ASSERTION' || error?.message?.startsWith('timeout waiting for')
      ? error.message.split('\n')[0] : error?.code ?? 'runtime error';
    report(`FAIL ${error?.name} ${reason} ${where}`);
    if (electron) require('electron').app.exit(1);
    else process.exit(1);
  };
  process.on('uncaughtException', fail);
  process.on('unhandledRejection', fail);
  report(`${process.platform} ${process.arch} Node ${process.versions.node} ${process.versions.electron ? 'Electron ' + process.versions.electron : 'Next ' + require('next/package.json').version}`);
  bounded(main(), 'suite', 110000).catch(fail);
}

module.exports = { scope, bounded, report, run, listen, provider };
