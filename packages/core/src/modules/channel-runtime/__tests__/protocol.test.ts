import { describe, expect, it } from 'vitest';
import {
  DefaultChannelMessageIngress,
  validateChannelInboundMessage,
  validateChannelRuntimeTarget,
  type AgentOutputEvent,
  type ChannelInboundMessage,
  type ChannelRuntimePort,
  type ChannelFlowRuntimePort,
} from '..';

function message(overrides: Partial<ChannelInboundMessage> = {}): ChannelInboundMessage {
  return {
    protocolVersion: '1.0', id: 'message-1', origin: 'wecom', connectorId: 'wecom-main',
    conversationId: 'conversation-1', actorId: 'user-1', content: { text: 'hello' },
    replyHandle: 'reply-1', receivedAt: '2026-09-04T10:00:00.000Z', ...overrides,
  };
}

describe('channel protocol', () => {
  it('accepts a structured inbound message and all supported runtime targets', () => {
    expect(validateChannelInboundMessage(message())).toEqual(message());
    for (const target of [
      { kind: 'agent', id: 'agent-1' }, { kind: 'role-agent', id: 'role-1' },
      { kind: 'project-agent', id: 'project-agent-1', projectId: 'project-1' },
      { kind: 'skill', id: 'skill-1', ownership: { mode: 'ephemeral' } },
      { kind: 'project-multi-agent', projectId: 'project-1', runtime: 'collaboration' },
    ] as const) expect(validateChannelRuntimeTarget(target)).toEqual(target);
  });

  it('accepts opaque DingTalk actor and conversation identifiers without loosening internal IDs', () => {
    expect(validateChannelInboundMessage(message({
      origin: 'dingtalk',
      actorId: '$:LWCP_v1:$encodedSender',
      conversationId: 'cid+opaque==',
    }))).toMatchObject({ actorId: '$:LWCP_v1:$encodedSender', conversationId: 'cid+opaque==' });
    expect(() => validateChannelInboundMessage(message({ connectorId: 'connector+unsafe' }))).toThrow('CHANNEL_CONNECTOR_ID_INVALID');
  });

  it('rejects empty content, unsupported origins, unsafe reply handles and invalid targets', () => {
    expect(() => validateChannelInboundMessage(message({ content: {} }))).toThrow('CHANNEL_CONTENT_EMPTY');
    expect(() => validateChannelInboundMessage(message({ origin: 'unknown' as 'wecom' }))).toThrow('CHANNEL_ORIGIN_UNSUPPORTED');
    expect(() => validateChannelInboundMessage(message({ replyHandle: '../secret' }))).toThrow('CHANNEL_REPLY_HANDLE_INVALID');
    expect(() => validateChannelRuntimeTarget({ kind: 'agent', id: '../escape' })).toThrow('CHANNEL_TARGET_ID_INVALID');
  });

  it('accepts only UI upload receipts that reproduce the document prefix and ordered images', () => {
    const document = { name: 'a、b (1).txt', path: 'a、b (1).txt', size: 0 };
    const images = [
      { path: 'p.png', mimeType: 'image/png' as const },
      { path: 'q.jpg', mimeType: 'image/jpeg' as const },
    ];
    const photos = images.map(({ path }) => ({ name: path, path, size: 5 }));
    const text = '[附件: a、b (1).txt (a、b (1).txt)]\n  read';
    const content = { text, images, chatFiles: [document, ...photos] };
    const ui = message({ origin: 'originos-ui', content });
    expect(validateChannelInboundMessage(ui)).toEqual(ui);
    expect(() => validateChannelInboundMessage(message({ content }))).toThrow('CHANNEL_ATTACHMENTS_INVALID');
    for (const invalid of [
      { images: [...images].reverse() }, { images: [] }, { text: text.replace('\n', ' ') },
      { images: images.map(image => ({ ...image, name: 'other' })) },
      { images: images.map(image => ({ ...image, mimeType: 'image/gif' as const })) },
    ]) {
      expect(() => validateChannelInboundMessage({ ...ui, content: { ...content, ...invalid } })).toThrow('不匹配');
    }
  });

  it('rejects unsafe basenames, additional payload fields, invalid sizes, MIME and oversized lists', () => {
    const file = { name: 'a.txt', path: 'a.txt', size: 1 };
    const check = (chatFiles: typeof file[]) => validateChannelInboundMessage(message({
      origin: 'originos-ui',
      content: { text: `[附件: ${chatFiles.map(f => `${f.name} (${f.path})`).join('、')}]\n`, chatFiles },
    }));
    for (const name of ['', '.', '..', '../a', 'a/b', 'C:txt', 'a\\b', 'a\nb', 'a\0b', 'NUL.txt', 'a'.repeat(256)]) {
      expect(() => check([{ ...file, name, path: name }])).toThrow('无效');
    }
    for (const extra of [
      { name: 'b.txt' }, { size: -1 }, { size: 1.5 }, { size: NaN }, { size: 500 * 1024 * 1024 + 1 },
      { mimeType: 'data:base64' }, { mimeType: 'text/plain\nheader' }, { mimeType: 'image/svg+xml' },
      { source: new File(['secret'], 'a.txt') }, { data: 'aW5saW5l' }, { base64: 'aW5saW5l' },
    ]) {
      expect(() => check([{ ...file, ...extra }])).toThrow();
    }
    expect(() => check(Array.from({ length: 101 }, () => file))).toThrow('无效');
  });

  it('passes validated messages to an injected runtime and preserves event order', async () => {
    const expected: AgentOutputEvent[] = [
      { type: 'accepted', sessionId: 'session-1' },
      { type: 'assistant_message', content: 'done' },
      { type: 'completed', resultRef: 'session://session-1' },
    ];
    const runtime: ChannelRuntimePort = { invoke: async function* () { yield* expected; } };
    const events: AgentOutputEvent[] = [];
    for await (const event of new DefaultChannelMessageIngress(runtime).send({ message: message(), target: { kind: 'agent', id: 'agent-1' } })) events.push(event);
    expect(events).toEqual(expected);
  });

  it('exposes the same validated invocation as an FBP packet stream', async () => {
    const runtime: ChannelFlowRuntimePort = {
      invoke: async function* () { yield { type: 'completed', resultRef: 'legacy' }; },
      invokePackets: async function* () {
        yield {
          protocolVersion: '1.0', flowId: 'flow-1', packetId: 'packet-0', sequence: 0,
          port: 'runtime.output', kind: 'complete', emittedAt: '2026-09-04T10:00:00.000Z',
          payload: { type: 'completed', resultRef: 'session://session-1' },
        };
      },
    };
    const ingress = new DefaultChannelMessageIngress(runtime);
    const packets = [];
    for await (const packet of ingress.sendPackets({ message: message(), target: { kind: 'agent', id: 'agent-1' } })) packets.push(packet);
    expect(packets).toHaveLength(1);
    expect(packets[0]).toMatchObject({ kind: 'complete', sequence: 0, payload: { type: 'completed' } });
  });
});

// Directory names may be Unicode; transport and project identifiers stay strict.
it('rejects unsafe entry directory names without loosening project or transport IDs', () => {
  for (const id of ['', '   ', '.', '..', '../escape', 'a/b', 'a\\b', 'a\0b', 'a\nb', 'a\u007fb', 'a'.repeat(257)]) {
    expect(() => validateChannelRuntimeTarget({ kind: 'role-agent', id })).toThrow('CHANNEL_TARGET_ID_INVALID');
    expect(() => validateChannelRuntimeTarget({ kind: 'skill', id: 'safe', ownership: { mode: 'inherited', ownerKind: 'role-agent', ownerId: id } })).toThrow('CHANNEL_SKILL_OWNER_INVALID');
  }
  expect(() => validateChannelRuntimeTarget({ kind: 'project-agent', id: 'project-1', projectId: '中文项目' })).toThrow('CHANNEL_PROJECT_ID_INVALID');
  expect(() => validateChannelRuntimeTarget({ kind: 'skill', id: 'safe', ownership: { mode: 'inherited', ownerKind: 'project', ownerId: '中文项目' } })).toThrow('CHANNEL_SKILL_OWNER_INVALID');
  expect(() => validateChannelInboundMessage(message({ actorId: '中文用户' }))).toThrow('CHANNEL_ACTOR_ID_INVALID');
  expect(() => validateChannelInboundMessage(message({ replyHandle: '中文句柄' }))).toThrow('CHANNEL_REPLY_HANDLE_INVALID');
});
