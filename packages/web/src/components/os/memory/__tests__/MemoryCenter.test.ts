import { describe, expect, it } from 'vitest';

import { structureMemoryMarkdown } from '../structure-memory-markdown';

describe('structureMemoryMarkdown', () => {
  it('projects markdown headings, lists, and paragraphs into display sections', () => {
    expect(structureMemoryMarkdown([
      '# 工作偏好',
      '- 偏好短而明确的进度同步',
      '- 需要在执行前确认高风险动作',
      '',
      '## 沟通方式',
      '遇到不确定性时先说明假设，再给出建议。',
    ].join('\n'), '个人档案')).toEqual([
      {
        title: '工作偏好',
        entries: ['偏好短而明确的进度同步', '需要在执行前确认高风险动作'],
      },
      {
        title: '沟通方式',
        entries: ['遇到不确定性时先说明假设，再给出建议。'],
      },
    ]);
  });

  it('uses the fallback title for plain snapshot entries and removes markdown syntax', () => {
    expect(structureMemoryMarkdown('- 偏好 **中文** 输出，参考 [设计规范](https://example.test)', '个人档案')).toEqual([
      {
        title: '个人档案',
        entries: ['偏好 中文 输出，参考 设计规范'],
      },
    ]);
  });
});
