import {describe, it, expect} from 'vitest';
import {askUserQuestionTools} from '../ask-user-question-tools';

describe('interactive question turn boundary', () => {
  it('ends the tool batch so the model waits for the next user turn', async () => {
    const result = await askUserQuestionTools[0].execute('q', {question: '请选择"模式"',
      options: [{label: '预览', description: '第一行\n第二行'}], multiSelect: false});
    expect(result.terminate).toBe(true);
    expect(result.details).toMatchObject({questionId: 'q'});
    expect(result.content[0]).toMatchObject({type: 'text', text: expect.stringContaining('\\"模式\\"')});
  });
});
