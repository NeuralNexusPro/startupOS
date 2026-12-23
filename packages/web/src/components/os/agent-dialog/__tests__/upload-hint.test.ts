import { describe, expect, it } from 'vitest';

import { parseAgentDialogPresentation } from '../agent-dialog-presentation';
import {
  buildUploadHint,
  extractAgentWelcomeMessage,
} from '../upload-hint';

describe('Agent.md dialog presentation', () => {
  it.each([
    ['workbench: auto', 'auto'],
    ['workbench: always', 'always'],
    ["workbench: 'off' # chat only", 'off'],
    ['workbench: "always"', 'always'],
    ['workbench: invalid', 'auto'],
    ['workbench: off later', 'auto'],
    ['workbench: off\nworkbench: always', 'auto'],
    ['settings:\n  workbench: always', 'auto'],
    ['description: |\n  workbench: off', 'auto'],
    ['name: 助手', 'auto'],
  ])('reads only the top-level workbench scalar in %s', (header, mode) => {
    expect(parseAgentDialogPresentation(`\uFEFF---\r\n${header}\r\n---\r\nworkbench: off`).workbench).toBe(mode);
  });

  it.each(['workbench: always', '---\nworkbench: always', '# 示例\n---\nworkbench: off\n---'])(
    'ignores workbench outside a complete opening header in %s', (markdown) => {
      expect(parseAgentDialogPresentation(markdown).workbench).toBe('auto');
    },
  );

  it('loads the welcome from the data-owned Agent markdown', () => {
    expect(extractAgentWelcomeMessage([
      '---', 'agentType: assistant', '---', '', '# Agent', '', '## 欢迎语', '',
      '这是 data/agents 中的欢迎语。', '', '## 执行规范', '', '其余提示词。',
    ].join('\n'))).toBe('这是 data/agents 中的欢迎语。');
  });

  it.each(['', '  ', '# 规则', '### 执行规范', '- 规则', '1. 步骤', '---', '> 引用', '```ts'])(
    'stops the first paragraph at %j even without another level-two heading', (boundary) => {
      expect(extractAgentWelcomeMessage([
        '## 欢迎语', '', '你好！', '我可以帮忙。', boundary, '私有规则。',
      ].join('\r\n'))).toBe('你好！\n我可以帮忙。');
    },
  );

  it.each([
    '---\nname: 自定义 Agent\n---\n\n# 标题\n\n数据资产简介。',
    '---\n## 欢迎语\n文件头注释\n---\n# 标题',
    '### 欢迎语\n这是角色说明。',
    '## 欢迎语示例\n不应展示。',
    '## 欢迎语\n\n## 约束\n不能泄露。',
    '```md\n## 欢迎语\n示例\n```',
    '<!--\n## 欢迎语\n注释\n-->',
  ])('never falls back to unrelated text in %s', (markdown) => {
    expect(extractAgentWelcomeMessage(markdown)).toBe('');
  });
});

describe('Agent upload hints', () => {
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
