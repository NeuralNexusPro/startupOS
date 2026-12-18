import { describe, expect, it } from 'vitest';

import {
  buildUploadHint,
  extractAgentWelcomeMessage,
} from '../upload-hint';

describe('Agent upload hints', () => {
  it('loads the welcome from the data-owned Agent markdown', () => {
    expect(extractAgentWelcomeMessage([
      '---', 'agentType: assistant', '---', '', '# Agent', '', '## 欢迎语', '',
      '这是 data/agents 中的欢迎语。', '', '## 执行规范', '', '其余提示词。',
    ].join('\n'))).toBe('这是 data/agents 中的欢迎语。');
  });

  it('falls back to the first body paragraph for assets without a welcome section', () => {
    expect(extractAgentWelcomeMessage('---\nname: 自定义 Agent\n---\n\n# 标题\n\n数据资产简介。'))
      .toBe('数据资产简介。');
  });

  it('never exposes a controlled upload path in the chat hint', () => {
    const hint = buildUploadHint([{
      name: 'drawing.pdf',
      path: '/private/data/projects/sample-agent/drawing.pdf',
      inputArtifactId: 'opaque-123',
    }]);
    expect(hint).toContain('drawing.pdf');
    expect(hint).toContain('opaque-123');
    expect(hint).not.toContain('/private/');
  });

  it('keeps ordinary upload path hints compatible', () => {
    expect(buildUploadHint([{ name: 'notes.txt', path: 'notes.txt' }]))
      .toBe('文件名: notes.txt, 路径: notes.txt');
  });
});
