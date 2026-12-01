import { describe, expect, it } from 'vitest';
import { decideCollaborationMessageIngress } from '../message-ingress';

describe('collaboration message ingress', () => {
  it('treats an initial free-form message as the initial goal', () => {
    expect(decideCollaborationMessageIngress({
      status: 'greeting', hasFormalExecution: false, intent: 'auto', message: '帮我比较两个方案',
    })).toMatchObject({ decision: 'accept_initial_goal' });
  });

  it.each(['完成了？', '查看结果', '进度怎么样？', 'show result'])(
    'reads a terminal delivery for the status query %s instead of binding a template',
    (message) => {
      expect(decideCollaborationMessageIngress({
        status: 'completed', hasFormalExecution: true, intent: 'auto', message,
      })).toMatchObject({ decision: 'inspect_terminal_run' });
    },
  );

  it('keeps arbitrary terminal input valid as a new objective, not a template selection', () => {
    expect(decideCollaborationMessageIngress({
      status: 'completed', hasFormalExecution: true, intent: 'auto', message: '帮我写一份新的产品调研',
    })).toMatchObject({ decision: 'start_new_objective' });
  });

  it('attaches an in-flight free-form message to the active formal run', () => {
    expect(decideCollaborationMessageIngress({
      status: 'running', hasFormalExecution: true, intent: 'auto', message: '补充验收要求',
    })).toMatchObject({ decision: 'attach_to_active_run' });
  });
});
