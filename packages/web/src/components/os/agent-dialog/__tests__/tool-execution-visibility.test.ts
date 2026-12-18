import type { ToolExecution } from '@/components/ui/chat/ToolExecutionFrame';
import {
  beginVisibleToolExecution,
  clearActiveToolExecution,
  finishVisibleToolExecution,
  selectVisibleToolExecutions,
} from '../tool-execution-visibility';

function execution(
  id: string,
  name: string,
  status: ToolExecution['status'] = 'running',
  canOpenInWorkbench = false,
): ToolExecution {
  return { id, name, status, timestamp: 1, canOpenInWorkbench };
}

describe('AgentDialog tool execution visibility', () => {
  it('shows only the latest tool while retaining overlapping calls internally', () => {
    const first = beginVisibleToolExecution([], execution('first', 'sample-agent_review_cad'));

    const second = beginVisibleToolExecution(first, execution('second', 'sample-agent_review_cad_region'));

    expect(second).toEqual([
      execution('first', 'sample-agent_review_cad'),
      execution('second', 'sample-agent_review_cad_region'),
    ]);
    expect(selectVisibleToolExecutions(second)).toEqual([
      execution('second', 'sample-agent_review_cad_region'),
    ]);

    const secondFinished = finishVisibleToolExecution(second, {
      toolCallId: 'second', toolName: 'sample-agent_review_cad_region', result: { ok: true },
    });
    expect(selectVisibleToolExecutions(secondFinished)).toEqual([
      execution('first', 'sample-agent_review_cad'),
    ]);
  });

  it('removes an ordinary tool when it ends instead of retaining execution history', () => {
    const running = [execution('current', 'sample-agent_review_cad')];

    const finished = finishVisibleToolExecution(running, {
      toolCallId: 'current',
      toolName: 'sample-agent_review_cad',
      result: { ok: true },
      isError: false,
    });

    expect(finished).toEqual([]);
  });

  it('preserves ask_user_question but removes completed presentation tool history', () => {
    const question = execution('question', 'ask_user_question');
    const replayable = execution('presentation', 'sample-agent_build_candidate', 'completed', true);
    const current = execution('current', 'sample-agent_review_cad');
    const visible = [question, replayable, current];

    const next = beginVisibleToolExecution(visible, execution('next', 'sample-agent_review_cad_region'));
    const questionFinished = finishVisibleToolExecution(next, {
      toolCallId: 'question',
      toolName: 'ask_user_question',
      result: { content: [{ type: 'text', text: 'question' }] },
      isError: false,
    });
    const turnEnded = clearActiveToolExecution(questionFinished);

    expect(turnEnded).toEqual([
      { ...question, status: 'completed', result: { content: [{ type: 'text', text: 'question' }] } },
    ]);
  });
});
