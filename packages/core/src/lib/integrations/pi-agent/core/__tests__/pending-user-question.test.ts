import { describe, expect, it } from 'vitest';
import { hasPendingUserQuestion } from '../pending-user-question';

describe('pending user questions', () => {
  it('suspends recovery for a successful question, including an empty final reply', () => {
    expect(hasPendingUserQuestion(['ask_user_question: succeeded'], '')).toBe(true);
    expect(hasPendingUserQuestion(['ask_user_question: succeeded', 'read_file: succeeded'], '请选择模式')).toBe(true);
  });
  it('does not suspend for failed questions or arbitrary phase markers', () => {
    expect(hasPendingUserQuestion(['ask_user_question: failed'], '[PHASE:等待模式选择]')).toBe(false);
  });
  it('recognizes Creator cards and clears after a new user turn', () => {
    const card = '```yaml\nquestion: "选择方式"\noptions:\n  - label: "方案预览"\n    description: "生成预览"\n```';
    expect(hasPendingUserQuestion([], card)).toBe(true);
    expect(hasPendingUserQuestion([], '已收到选择，继续执行')).toBe(false);
  });
});
