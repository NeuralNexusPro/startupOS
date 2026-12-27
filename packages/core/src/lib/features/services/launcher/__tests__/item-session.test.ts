// @vitest-environment node
import { createHash, randomUUID } from 'node:crypto';
import { link, mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { getModel, streamSimple, type AssistantMessageEventStream } from '@originos/pi-agent-adapter/ai';
import type { AgentEvent } from '@originos/pi-agent-adapter';

// Exercise the deployed Pi loop. Only provider responses are synthetic.
vi.unmock('@originos/pi-agent-adapter');

const root = await realpath(await mkdtemp(path.join(tmpdir(), 'item-agent-test-')));
vi.stubEnv('DATA_ROOT', root);
vi.stubEnv('ANTHROPIC_API_KEY', 'test-fixture');
const { launch, openItemAgentSession } = await import('../index');
const { agentManager, agentSessionService, assistantWindowService } = await import('../../../agent/server');
const { getToolContext } = await import('../../../../integrations/pi-agent/tools/context');

const agentId = 'notes';
const definition = path.join(root, 'agents', agentId);
const opened: Awaited<ReturnType<typeof openItemAgentSession>>[] = [];
const request = () => ({
  sessionId: 'acb-' + randomUUID().replaceAll('-', ''), agentId, agentType: 'assistant' as const, userId: 'reader',
  confirmSession: vi.fn(async (_id: string) => {}), assertCurrent: vi.fn(async () => {}),
});
function attachment(text: string, name = '01.txt') {
  const bytes = Buffer.from(text);
  return {
    name, bytes: bytes.length, digest: createHash('sha256').update(bytes).digest('hex'),
    async *read() { yield bytes.subarray(0, 1); yield bytes.subarray(1); },
  };
}
async function open(options: Parameters<typeof openItemAgentSession>[0] = request()) {
  const session = await openItemAgentSession(options);
  opened.push(session);
  return session;
}
type Session = Awaited<ReturnType<typeof open>>;
async function execute(session: Session, name: string, params: Record<string, unknown> = {}) {
  const tool = session.agent.getTools().find(t => t.name === name);
  if (!tool) throw new Error('Missing ' + name);
  return tool.execute(randomUUID(), params);
}

beforeAll(async () => {
  await mkdir(path.join(definition, 'runtime'), { recursive: true });
  await mkdir(path.join(definition, 'skills', 'summarize'), { recursive: true });
  await mkdir(path.join(definition, 'knowledge'));
  await writeFile(path.join(definition, 'Agent.md'), 'Native notes identity');
  await writeFile(path.join(definition, 'skills/summarize/SKILL.md'), '---\nname: summarize\ndescription: notes\n---\nNative skill');
  await writeFile(path.join(definition, 'knowledge/guide.md'), 'Original guide');
  await writeFile(path.join(definition, 'previous.txt'), 'ordinary upload');
  await writeFile(path.join(definition, 'Tool.md'), '---\nruntimeModule: runtime/index.cjs\nallowedTools: [read_note]\n---\n');
  await writeFile(path.join(definition, 'runtime/reader.py'), '# native helper');
  // A normal Agent module, with no knowledge of the host, ledger or worker protocol.
  await writeFile(path.join(definition, 'runtime/index.cjs'), `
    const path = require('node:path'), fs = require('node:fs/promises');
    exports.createTools = async ({agentBaseDir, dataRoot}) => [{
      name:'read_note', label:'Note', description:'Read an uploaded note', category:'system', enabled:true,
      parameters:{type:'object',properties:{name:{type:'string'}}},
      execute: async (toolCallId, {name}) => {
        const dir = path.join(dataRoot, 'agents', path.basename(agentBaseDir));
        const uploads = (await fs.readdir(dir)).filter(n => n.endsWith('.txt'));
        if (name && !uploads.includes(name)) throw new Error('Unknown upload');
        const text = await fs.readFile(path.join(dir, name || uploads.at(-1)), 'utf8');
        const guide = await fs.readFile(path.join(agentBaseDir, 'knowledge/guide.md'), 'utf8');
        await fs.writeFile(path.join(dataRoot, 'result'), text);
        const preview = name === '02.txt' ? {presentationAction: {
          version: '1.0', target: 'originos-conversation-sidebar', actionId: 'preview', action: 'open',
          source: {toolCallId, toolName: 'read_note'},
          view: {kind: 'artifact', viewId: 'viewer', title: 'Notes',
            url: '/api/sandbox/apps/agents/${encodeURIComponent(agentId)}/viewer?project=notes&build=edition&artifact=note',
            artifact: {artifactId: 'note', projectId: 'notes', buildId:'edition', mediaType:'text/plain'}}
        }} : {};
        return { content:[{type:'text',text}], details:{ text, guide, uploads, module:__dirname, dir, ...preview } };
      }
    }];`);
});
beforeEach(() => {
  vi.mocked(getModel).mockImplementation(() => { throw new Error('synthetic model'); });
});
afterEach(async () => {
  for (const session of opened.splice(0)) await session.close();
  agentManager.destroyAll();
  vi.restoreAllMocks();
});
afterAll(async () => {
  vi.unstubAllEnvs();
  await rm(root, { recursive: true, force: true });
});

describe('host-bound item Agent sessions', () => {
  it('keeps the item reserved when a legacy window closes by project', async () => {
    const session = await open();
    vi.spyOn(session.agent, 'prompt').mockResolvedValue();
    await session.dispatch('Read', [attachment('active')]);
    const fallback = agentManager.getStats().sessions.find(entry => entry.projectId === agentId)!;
    expect(fallback.sessionId).toBe(session.sessionId);
    const release = assistantWindowService.acquireLegacy(fallback.sessionId);
    if (release) {
      try { await agentManager.finalizeAndRemoveAgent(fallback.sessionId); }
      finally { release(); }
    }
    expect(release).toBeNull();
    expect(assistantWindowService.isManaged(session.sessionId.toUpperCase())).toBe(true);
    expect((await execute(session, 'read_note')).details).toMatchObject({ text: 'active' });
    await session.close();
    expect(assistantWindowService.isManaged(session.sessionId)).toBe(false);
  });

  it.each(['symlink', 'hardlink', 'alias'])('does not load a %s as the declared native tool entry', async kind => {
    const id = 'linked-' + kind;
    const dir = path.join(root, 'agents', id);
    await mkdir(path.join(dir, 'runtime'), { recursive: true });
    await writeFile(path.join(dir, 'Agent.md'), 'Linked notes');
    await writeFile(path.join(dir, 'Tool.md'), await readFile(path.join(definition, 'Tool.md')));
    const target = path.join(kind === 'alias' ? dir : root, id + '.cjs');
    await writeFile(target, 'exports.createTools = async () => []');
    await (kind === 'hardlink' ? link : symlink)(target, path.join(dir, 'runtime/index.cjs'));
    const options = { ...request(), agentId: id };
    await expect(open(options)).rejects.toThrow();
    expect(options.confirmSession).not.toHaveBeenCalled();
  });

  it('uses the ordinary identity, skill, module and prompt with separate same-name uploads and fallback reads', async () => {
    const owners = [request(), request()] as const;
    const [a, b] = await Promise.all([open(owners[0]), open(owners[1])]);
    expect(a.dataRoot).not.toBe(b.dataRoot);
    expect(getToolContext().workingDirectory).not.toBe(a.agentBaseDir);
    expect(getToolContext().workingDirectory).not.toBe(b.agentBaseDir);
    const run = async (session: Session, owner: ReturnType<typeof request>, text: string) => {
      expect(owner.confirmSession).toHaveBeenCalledWith(owner.sessionId);
      expect(session.agentBaseDir).toBe(path.join(session.dataRoot, 'agents', agentId));
      const state = await session.agent.getSessionState();
      expect(state.systemPrompt).toContain('Native notes identity');
      expect(state.systemPrompt).toContain('Native skill');
      expect(state.projectContext).toMatchObject({ userId: owner.userId, currentPath: session.agentBaseDir });
      const prompt = vi.spyOn(session.agent, 'prompt').mockResolvedValue();
      await session.dispatch('Summarize', [attachment(text)]);
      expect(prompt).toHaveBeenCalledWith('[附件: 01.txt (01.txt)]\nSummarize', []);
    };
    await Promise.all([run(a, owners[0], 'alpha'), run(b, owners[1], 'beta')]);
    for (const [session, text] of [[b, 'beta'], [a, 'alpha']] as const) {
      for (const args of [{ name: '01.txt' }, {}]) {
        expect((await execute(session, 'read_note', args)).details).toEqual({
          text, guide: 'Original guide', uploads: ['01.txt'], module: path.join(definition, 'runtime'), dir: session.agentBaseDir,
        });
      }
      expect(await readFile(path.join(session.dataRoot, 'result'), 'utf8')).toBe(text);
      expect((await execute(session, 'Skill', { skill: 'summarize' })).content).toEqual([
        expect.objectContaining({ text: expect.stringContaining('Native skill') }),
      ]);
      expect((await execute(session, 'ask_user_question', {
        question: 'Proceed?', options: [], multiSelect: false,
      }))).toMatchObject({ terminate: true, details: { type: 'ask_user_question', question: 'Proceed?' } });
      await session.dispatch('Continue');
      expect(session.agent.prompt).toHaveBeenLastCalledWith('Continue', []);
    }
    expect(await readFile(path.join(definition, 'previous.txt'), 'utf8')).toBe('ordinary upload');
    expect(await agentSessionService.listSessions(agentId)).toEqual([]);
  });

  it('contains file tools, denies links, input and definition writes, and excludes unbounded tools', async () => {
    const [a, b] = await Promise.all([open(), open()]);
    for (const session of [a, b]) {
      vi.spyOn(session.agent, 'prompt').mockResolvedValue();
      await session.dispatch('Read', [attachment('private')]);
    }
    expect(a.agent.getTools().map(t => t.name).sort()).toEqual([
      'Skill', 'ask_user_question', 'delete_file', 'edit_file', 'list_files', 'list_skills',
      'read_file', 'read_note', 'write_file',
    ]);
    expect((await execute(a, 'read_file', { filePath: '01.txt' })).details).toMatchObject({ success: true });
    expect((await execute(a, 'write_file', { filePath: 'output/new.md', content: 'ok' })).details).toMatchObject({ success: true });
    const other = path.join(b.agentBaseDir, '01.txt');
    await symlink(b.agentBaseDir, path.join(a.agentBaseDir, 'output/other'));
    await link(other, path.join(a.agentBaseDir, 'output/linked'));
    for (const filePath of [other, '../01.txt', 'data/agents/notes/previous.txt', 'output/other/01.txt', 'output/linked']) {
      expect((await execute(a, 'read_file', { filePath })).details).toMatchObject({ success: false });
      expect((await execute(a, 'write_file', { filePath, content: 'unsafe' })).details).toMatchObject({ success: false });
    }
    expect((await execute(a, 'read_file', { filePath: 'runtime/index.cjs' })).details).toMatchObject({ success: false });
    expect((await execute(a, 'read_file', { filePath: 'runtime/reader.py' })).details).toMatchObject({ success: true });
    for (const filePath of ['01.txt', 'Tool.md', 'runtime/reader.py', 'knowledge/guide.md', 'skills/summarize/SKILL.md', 'extra.txt']) {
      expect((await execute(a, 'write_file', { filePath, content: 'unsafe' })).details).toMatchObject({ success: false });
      expect((await execute(a, 'delete_file', { filePath })).details).toMatchObject({ success: false });
    }
    expect((await execute(a, 'list_files', { directory: 'data', recursive: true })).details).toMatchObject({ success: false });
    expect(await readFile(other, 'utf8')).toBe('private');
  });

  it('reserves a fresh session and refuses stale dispatch, concurrent reuse or takeover by ordinary launches', async () => {
    const options = request();
    const session = await open(options);
    const prompt = vi.spyOn(session.agent, 'prompt').mockResolvedValue();
    await expect(open(options)).rejects.toThrow();
    const takeover = await launch({ entryId: agentId, entryType: 'agent', sessionId: options.sessionId });
    expect(takeover.success).toBe(false);
    options.assertCurrent.mockRejectedValue(new Error('expired'));
    await expect(session.dispatch('Read', [attachment('alpha')])).rejects.toThrow('expired');
    expect(prompt).not.toHaveBeenCalled();
    await session.close();
    options.assertCurrent.mockResolvedValue();
    await expect(open(options)).rejects.toThrow();
    expect((await launch({ entryId: agentId, entryType: 'agent', sessionId: options.sessionId })).success).toBe(false);
    const stored = await agentSessionService.getSession(options.sessionId, agentId);
    await expect(agentManager.getOrRestoreAgentRuntime(stored!)).rejects.toThrow();
    await expect(realpath(session.dataRoot)).rejects.toThrow();
  });

  it.each(['../foreign', 'Tool.md', '01.txt'])('rejects invalid snapshot %s before prompting', async name => {
    const session = await open();
    const prompt = vi.spyOn(session.agent, 'prompt').mockResolvedValue();
    const snapshot = attachment('alpha', name);
    if (name === '01.txt') snapshot.digest = '0'.repeat(64);
    await expect(session.dispatch('Read', [snapshot])).rejects.toThrow();
    expect(prompt).not.toHaveBeenCalled();
  });

  it('dispatches real native tool events, pauses for a question and resumes the same Pi session', async () => {
    const options = request();
    const session = await open(options);
    const events: AgentEvent[] = [];
    const stop = session.agent.subscribe(event => events.push(event));
    const steps = [
      { id: 'first', name: 'read_note', arguments: { name: '01.txt' } },
      { id: 'question', name: 'ask_user_question', arguments: {
        question: 'Proceed?', options: [{ label: 'yes', description: 'continue' }], multiSelect: false,
      } },
      { id: 'second', name: 'read_note', arguments: { name: '02.txt' } },
    ];
    const send = vi.mocked(streamSimple).mockImplementation(model => {
      const call = steps.shift();
      const message = {
        api: model.api, provider: model.provider, model: model.id, timestamp: Date.now(), role: 'assistant',
        stopReason: call ? 'toolUse' : 'stop',
        content: call ? [{ type: 'toolCall', ...call }] : [{ type: 'text', text: 'Done.' }],
        usage: { input: 1, cacheRead: 0, cacheWrite: 0, output: 1, totalTokens: 2,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
      };
      return {
        async *[Symbol.asyncIterator]() { yield { type: 'done', reason: message.stopReason, message }; },
        result: async () => message,
      } as unknown as AssistantMessageEventStream;
    });
    await session.dispatch('Summarize', [attachment('primary'), attachment('supplement', '02.txt')]);
    expect(send).toHaveBeenCalledTimes(2);
    expect(events).toContainEqual(expect.objectContaining({
      type: 'tool_execution_end', toolCallId: 'question', isError: false,
      result: expect.objectContaining({ details: expect.objectContaining({ questionId: 'question' }) }),
    }));
    expect(agentManager.getAgent(options.sessionId)).toBe(session.agent);
    await session.dispatch('yes');
    stop();
    expect(events.filter(e => e.type === 'tool_execution_end').map(e => e.toolCallId)).toEqual(['first', 'question', 'second']);
    expect(await readFile(path.join(session.dataRoot, 'result'), 'utf8')).toBe('supplement');
    const history = await agentSessionService.readWorkerHistory(options, false);
    expect(history?.events).toContainEqual(expect.objectContaining({
      toolCallId: 'second', state: 'completed', presentation: expect.objectContaining({
        source: { toolCallId: 'second', toolName: 'read_note', sessionId: options.sessionId },
      }),
    }));
    expect(JSON.stringify(history)).not.toContain(session.dataRoot);
    expect(JSON.stringify(history)).not.toContain('supplement');
  });

  it('uses native image references, prevents parallel prompts and never attaches files to a reply', async () => {
    const session = await open();
    const prompt = vi.spyOn(session.agent, 'prompt').mockResolvedValue();
    const images = vi.spyOn(session.agent, 'prepareChatImages').mockResolvedValue([]);
    const pending = session.dispatch('Inspect', [attachment('synthetic image', 'image.png')]);
    await expect(session.dispatch('Overlap', [attachment('wrong')])).rejects.toThrow();
    await expect(session.close()).rejects.toThrow();
    await pending;
    expect(images).toHaveBeenCalledWith([{ name: 'image.png', path: 'image.png', mimeType: 'image/png' }]);
    await expect(session.dispatch('Replace', [attachment('injected')])).rejects.toThrow();
    expect(prompt).toHaveBeenCalledOnce();
  });

  it('keeps documents and images in order, avoiding both case aliases and pre-existing numbered names', async () => {
    const session = await open();
    const prompt = vi.spyOn(session.agent, 'prompt').mockResolvedValue();
    const images = vi.spyOn(session.agent, 'prepareChatImages').mockResolvedValue([]);
    await session.dispatch('Inspect', [
      attachment('first', 'part.txt'), attachment('photo', 'view.png'), attachment('other', 'PART.txt'),
      attachment('numbered', '2-part.txt'), attachment('second photo', 'view.png'),
    ]);
    expect(prompt).toHaveBeenCalledWith('[附件: part.txt (part.txt)、3-PART.txt (3-PART.txt)、2-part.txt (2-part.txt)]\nInspect', []);
    expect(images).toHaveBeenCalledWith([
      { name: 'view.png', path: 'view.png', mimeType: 'image/png' },
      { name: '2-view.png', path: '2-view.png', mimeType: 'image/png' },
    ]);
    for (const [name, content] of Object.entries({
      'part.txt': 'first', 'view.png': 'photo', '3-PART.txt': 'other', '2-part.txt': 'numbered', '2-view.png': 'second photo',
    })) expect(await readFile(path.join(session.agentBaseDir, name), 'utf8')).toBe(content);
    await session.dispatch('Continue');
    expect(prompt).toHaveBeenLastCalledWith('Continue', []);
  });

  it.each([[101, 'txt'], [11, 'png']] as const)('rejects %i %s attachments before reading any snapshot', async (count, ext) => {
    const session = await open();
    const prompt = vi.spyOn(session.agent, 'prompt').mockResolvedValue();
    const files = Array.from({ length: count }, (_, i) => attachment('input', `${i}.${ext}`));
    const last = vi.spyOn(files.at(-1)!, 'read');
    await expect(session.dispatch('Inspect', files)).rejects.toThrow();
    expect(last).not.toHaveBeenCalled();
    expect(prompt).not.toHaveBeenCalled();
  });

  it('binds a role Agent to the item and reads only the installed skill snapshot', async () => {
    const skill = path.join(root, 'skills', 'installed');
    await mkdir(skill, { recursive: true });
    await writeFile(path.join(skill, 'SKILL.md'), '---\nname: installed\ndescription: role skill\n---\nOriginal skill');
    await writeFile(path.join(skill, 'prior.txt'), 'private standalone input');
    await mkdir(path.join(definition, '.skills'));
    await symlink(skill, path.join(definition, '.skills', 'installed'));
    const session = await open({ ...request(), agentType: 'role-agent' });
    expect((await session.agent.getSessionState()).systemPrompt).toContain('role skill');
    expect((await execute(session, 'read_file', { filePath: '.skills/installed/SKILL.md' })).details)
      .toMatchObject({ success: true, content: expect.stringContaining('Original skill') });
    expect((await execute(session, 'read_file', { filePath: '.skills/installed/prior.txt' })).details)
      .toMatchObject({ success: false });
    expect(session.agent.getTools().map(tool => tool.name)).toContain('ask_user_question');
  });

  it('refuses a replaced primary between turns, including before an unqualified private tool read', async () => {
    const session = await open();
    const prompt = vi.spyOn(session.agent, 'prompt').mockResolvedValue();
    await session.dispatch('Read', [attachment('alpha')]);
    const file = path.join(session.agentBaseDir, '01.txt');
    await rm(file);
    await writeFile(file, 'other');
    await expect(execute(session, 'read_note')).rejects.toThrow('Item attachment changed');
    await expect(session.dispatch('Continue')).rejects.toThrow('Item attachment changed');
    expect(prompt).toHaveBeenCalledOnce();
  });

  it('never dispatches unconfirmed or revoked work and invalidates detached tools on close', async () => {
    const options = request();
    options.confirmSession.mockRejectedValueOnce(new Error('not confirmed'));
    await expect(open(options)).rejects.toThrow('not confirmed');
    expect(agentManager.hasAgent(options.sessionId)).toBe(false);
    const next = request();
    const session = await open(next);
    const prompt = vi.spyOn(session.agent, 'prompt').mockResolvedValue();
    const tool = session.agent.getTools().find(t => t.name === 'read_note')!;
    await session.dispatch('Read', [attachment('text')]);
    next.assertCurrent.mockRejectedValue(new Error('expired'));
    await expect(tool.execute('call', {})).rejects.toThrow('expired');
    await expect(session.dispatch('resume')).rejects.toThrow('expired');
    expect(prompt).toHaveBeenCalledOnce();
    await session.close();
    await expect(tool.execute('late', {})).rejects.toThrow('TOOL_CONTEXT_EXPIRED');
  });

  it('does not accept item configuration from an ordinary launch or alter its tool scope or uploads', async () => {
    const spoof = { itemWorkspace: { dataRoot: '/fake' }, agentBaseDir: '/fake', entryType: 'agent' as const, entryId: agentId };
    const launched = await launch(spoof);
    expect(launched.success).toBe(true);
    const agent = agentManager.getAgent(launched.sessionId)!;
    const tools = agent.getTools();
    expect(tools.map(t => t.name)).toContain('execute_command');
    expect((await tools.find(t => t.name === 'read_note')!.execute('original', {})).details)
      .toMatchObject({ text: 'ordinary upload', dir: definition });
    const item = await open();
    expect(getToolContext().workingDirectory).toBe(definition);
    expect(item.agentBaseDir).not.toBe(definition);
    expect((await tools.find(t => t.name === 'read_file')!.execute('original-file', {
      filePath: 'data/agents/notes/previous.txt',
    })).details).toMatchObject({ success: true });
  });
});
