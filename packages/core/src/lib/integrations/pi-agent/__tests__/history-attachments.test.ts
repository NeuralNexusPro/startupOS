import { describe, expect, it } from 'vitest';
import { CHAT_FILE_LIMITS } from '../../../../types/chat-image';
import { mapSessionDisplayMessages } from '../session-restore';

const image = { name: '图.png', path: '图.png', mimeType: 'image/png' };
const pdf = { name: '图纸.pdf', path: '图纸.pdf', size: 100, mimeType: 'application/pdf' };
const duplicate = { name: '图纸 (1).pdf', path: '图纸 (1).pdf', size: 123 };
const text = '  保留缩进\n\n结尾  \n';
const prefix = '[附件: 图纸.pdf (图纸.pdf)、图纸 (1).pdf (图纸 (1).pdf)]\n';
const chatFiles = [pdf, { ...image, size: 55 }, duplicate];

function user(content: string, metadata?: unknown) {
  return { id: 'user', role: 'user', content, metadata };
}

describe('history attachment projection', () => {
  it('keeps mixed upload order, original images, exact text and existing content projection', () => {
    const message = user(prefix + text, { chatFiles, images: [image] });
    const snapshot = structuredClone(message);
    expect(mapSessionDisplayMessages([message])).toEqual([{
      id: 'user', role: 'user', content: (prefix + text).trim(), images: [image],
      historyDisplay: { text, files: chatFiles },
    }]);
    expect(message).toEqual(snapshot);
  });

  it('infers missing image MIME and preserves names with parentheses and separators in mixed uploads', () => {
    const name = '工程 (A)、乙 (1).dwg';
    const drawing = { name, path: name, size: 123 };
    const photo = { name: '图 (1).JPG', path: '图 (1).JPG', size: 42 };
    const content = `[附件: ${name} (${name})、图纸.pdf (图纸.pdf)]\n${text}`;
    const [message] = mapSessionDisplayMessages([user(content, {
      chatFiles: [drawing, photo, pdf], images: [{ path: photo.path, mimeType: 'image/jpeg' }],
    })]);
    expect(message?.historyDisplay).toEqual({
      text, files: [drawing, { ...photo, mimeType: 'image/jpeg' }, pdf],
    });
  });

  it('bounds legacy documents and images together without accepting a partial prefix', () => {
    const receipt = (count: number) => `[附件: ${Array(count).fill('a.pdf (a.pdf)').join('、')}]\n`;
    const full = receipt(CHAT_FILE_LIMITS.maxCount);
    const [atLimit, tooMany, mixed] = mapSessionDisplayMessages([
      user(full), user(receipt(CHAT_FILE_LIMITS.maxCount + 1)), user(full, { images: [image] }),
    ]);
    expect(atLimit?.historyDisplay?.files).toHaveLength(CHAT_FILE_LIMITS.maxCount);
    expect(tooMany?.historyDisplay).toBeUndefined();
    expect(mixed?.historyDisplay).toEqual({ text: full, files: [image] });
  });

  it('does not remove a hand-written prefix from image-only uploads or take more than one prefix', () => {
    const images = [image];
    const [one, two] = mapSessionDisplayMessages([
      user(prefix, { images, chatFiles: [{ ...image, size: 55 }] }),
      user(prefix + prefix, { images, chatFiles }),
    ]);
    expect(one?.historyDisplay).toEqual({ text: prefix, files: [chatFiles[1]] });
    expect(two?.historyDisplay).toEqual({ text: prefix, files: chatFiles });
  });

  it('handles unnamed historical images and exact legacy document-only messages with no body', () => {
    const images = [{ path: '图.png', mimeType: 'image/png' }];
    const [one, two, three] = mapSessionDisplayMessages([
      user('', { images }),
      user('[附件: 工程 (A) (1).DWG (工程 (A) (1).DWG)]\n'),
      user(prefix + text, { images }),
    ]);
    expect(one).toMatchObject({ content: '', images, historyDisplay: { text: '', files: [image] } });
    expect(two?.historyDisplay).toEqual({
      text: '', files: [{ name: '工程 (A) (1).DWG', path: '工程 (A) (1).DWG' }],
    });
    expect(three?.historyDisplay).toEqual({
      text, files: [image, { name: pdf.name, path: pdf.path }, { name: duplicate.name, path: duplicate.path }],
    });
  });

  it('recovers extensionless clipboard images and typed historical image blocks without guessing documents', () => {
    const clipboard = { name: 'clipboard', path: 'clipboard', size: 42, mimeType: 'image/webp' };
    const images = [{ path: clipboard.path, mimeType: 'image/webp' }];
    const [one, two] = mapSessionDisplayMessages([
      user('', { images, chatFiles: [clipboard] }),
      { ...user('', { images }), content: [{ type: 'text', text: prefix + 'hi' }] },
    ]);
    expect(one?.historyDisplay).toEqual({ text: '', files: [clipboard] });
    expect(two?.historyDisplay).toEqual({
      text: prefix + 'hi', files: [{ ...images[0], name: 'clipboard' }],
    });
  });

  it('refuses unsafe structured records even with a matching document prefix', () => {
    for (const name of ['AGENT.md', 'user-config.json', 'business-model.json', '.env', '../out.pdf', 'sub/file.txt']) {
      const metadata = { chatFiles: [{ name, path: name, size: 1 }] };
      const [message] = mapSessionDisplayMessages([user(`[附件: ${name} (${name})]\n`, metadata)]);
      expect(message?.historyDisplay).toBeUndefined();
    }
  });

  it('never guesses documents when a manifest is invalid, empty or inconsistent', () => {
    const malformed = [
      null, [], {}, [null], [pdf], [pdf, duplicate], chatFiles.slice().reverse(),
      [pdf, { ...image, size: -1 }, duplicate], [pdf, { ...image, size: 1.5 }, duplicate],
      [pdf, { ...image, size: 7, data: 'base64' }, duplicate], [pdf, image, duplicate],
      [pdf, { ...image, size: 55, path: '../图.png' }, duplicate],
    ];
    for (const manifest of malformed) {
      const [message] = mapSessionDisplayMessages([user(prefix, { chatFiles: manifest, images: [image] })]);
      expect(message?.historyDisplay).toBeUndefined();
    }
    for (const images of [[], [{ ...image, mimeType: 'image/jpeg' }], [{ ...image, name: 'other.png' }]]) {
      expect(mapSessionDisplayMessages([user(prefix, { chatFiles, images })])[0]?.historyDisplay).toBeUndefined();
    }
    expect(mapSessionDisplayMessages([user('other', { chatFiles, images: [image] })])[0]?.historyDisplay).toBeUndefined();
  });

  it('ignores unsafe paths, internal files, non-receipts, hidden and non-user messages', () => {
    const untrusted = [
      '图纸.pdf', '[附件: 图纸.pdf]', prefix.trimEnd(), ' ' + prefix, '文字\n' + prefix,
      '[附件: 图纸.pdf (其他.pdf)]\n', '[附件: x.pdf (x.pdf)]\r\n',
      ...['Agent.md', 'AGENTS.md', 'MEMORY.md', 'tool.MD', 'Patterns.md', 'config.json',
        'project.json', 'Session.json', 'x.js', 'x.png', 'report', 'file.exe', 'sub/file.dwg',
        'C:\\x.pdf', '..\\a.pdf', '../a.pdf', '/a.pdf', '.env.txt', 'a\0.dwg', 'a\t.pdf', 'a\u202e.pdf',
      ].map(name => `[附件: ${name} (${name})]\n`),
    ];
    const messages = mapSessionDisplayMessages([
      ...untrusted.map(content => user(content)),
      ...['assistant', 'toolResult', 'tool'].map(role => ({ ...user(prefix, { chatFiles, images: [image] }), role })),
      user(prefix, { internal: true }), user(prefix, { hidden: true }),
      user(prefix, { visibility: 'internal' }), user(prefix, { recoveryOnly: true }),
      user('image', { images: [{ ...image, path: '../图.png' }] }),
    ]);
    expect(messages).toHaveLength(untrusted.length + 4);
    expect(messages.every(message => !message.historyDisplay)).toBe(true);
  });

  it('keeps other messages recoverable after malformed image references', () => {
    const messages = mapSessionDisplayMessages([
      user('坏引用', { images: [{ data: 'blob' }] }), user('正常'), user('', { images: [image] }),
    ]);
    expect(messages.map(message => message.content)).toEqual(['坏引用', '正常', '']);
    expect(messages[2]?.historyDisplay?.files).toEqual([image]);
  });
});
