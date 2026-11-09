/**
 * Collaboration message ingress — the Trigger → Decision boundary.
 *
 * A free-form user message is never a task-template selector.  This small,
 * pure classifier selects the *routing* operation only; formal task binding
 * remains a later execution concern.
 */

import type { CollaborationMessageIntent } from '../../../types/collaboration-message';
import type { SessionStatus } from '../session/types';

export type CollaborationIngressDecision =
  | 'accept_initial_goal'
  | 'inspect_terminal_run'
  | 'start_new_objective'
  | 'continue_previous'
  | 'attach_to_active_run'
  | 'resume_hitl'
  | 'forward_to_supervisor';

export interface CollaborationIngressInput {
  readonly status: SessionStatus;
  readonly hasFormalExecution: boolean;
  readonly workerId?: string;
  readonly intent: CollaborationMessageIntent;
  readonly message: string;
}

export interface CollaborationIngressResult {
  readonly decision: CollaborationIngressDecision;
  readonly reason: string;
}

const TERMINAL_STATUSES = new Set<SessionStatus>(['completed', 'aborted', 'terminated']);

/**
 * A deliberately narrow read-only classifier.  It is only used for `auto`
 * terminal-session input, where avoiding accidental execution matters more
 * than guessing a new objective.  All other free-form text remains a valid
 * new objective and proceeds to planning.
 */
function isTerminalStatusQuestion(message: string): boolean {
  const value = message.trim().toLocaleLowerCase('zh-CN');
  return /^(?:完成了吗|完成了[？?]?|进度(?:如何|怎样|怎么样)?[？?]?|状态(?:如何|怎样|怎么样)?[？?]?|查看(?:结果|交付|进度)|结果(?:呢|如何|怎么样)?[？?]?|show (?:the )?(?:result|status)|(?:is|was) (?:it |the task )?(?:done|complete)\??)$/u.test(value);
}

export function decideCollaborationMessageIngress(
  input: CollaborationIngressInput,
): CollaborationIngressResult {
  if (input.intent === 'hitl_response' || input.workerId) {
    return { decision: 'resume_hitl', reason: 'directed HITL response' };
  }
  if (input.status === 'greeting') {
    return { decision: 'accept_initial_goal', reason: 'session is awaiting its initial goal' };
  }
  if (input.intent === 'status_query') {
    return { decision: 'inspect_terminal_run', reason: 'explicit status query' };
  }
  if (input.intent === 'continue_previous') {
    return { decision: 'continue_previous', reason: 'explicit continuation request' };
  }
  if (TERMINAL_STATUSES.has(input.status)) {
    if (input.intent === 'auto' && isTerminalStatusQuestion(input.message)) {
      return { decision: 'inspect_terminal_run', reason: 'terminal-session status question' };
    }
    return { decision: 'start_new_objective', reason: 'terminal session received a new free-form objective' };
  }
  if (input.hasFormalExecution) {
    return { decision: 'attach_to_active_run', reason: 'formal execution is active' };
  }
  return { decision: 'forward_to_supervisor', reason: 'legacy supervisor owns the active session' };
}
