import { useEffect, useRef, useState } from 'react';

import { boardApi } from '@/services/agent-collaboration/board';

import { Button } from '@/components/ui/button';
import { AskUserQuestionComponent } from '@/components/ui/chat-message';

import type { StandaloneItemLocator, StandaloneItemQuestion } from '@originos/core/modules/collaboration-runtime/facade';

interface Props {
  locator: StandaloneItemLocator;
  ordinal: number;
  name: string;
  pending: Set<string>;
  checking: boolean;
}
type QuestionRead = Awaited<ReturnType<typeof boardApi.itemQuestion>>;
type AnswerStatus = Awaited<ReturnType<typeof boardApi.answerItemQuestion>>['status'] | 'sending';
type Card = Extract<QuestionRead, { status: 'available' }> | AnswerStatus | 'readError';

const notices = {
  sending: '正在提交回答…',
  accepted: '已回答，助手将在本次执行中继续。',
  unavailable: '此问题已失效，请核对当前任务。',
  rejected: '无法提交回答，请刷新状态并核对权限。',
  uncertain: '回答结果未确认，请刷新状态核对。系统不会自动重发。',
  readError: '无法核对当前提问，请刷新状态。',
};

export const BatchItemQuestion = ({ locator, ordinal, name, pending, checking }: Props): React.ReactElement | null => {
  const { definitionId, runId, workItemId, itemId, attemptId } = locator;
  const key = JSON.stringify([definitionId, runId, workItemId, itemId, attemptId]);
  const [card, setCard] = useState<Card>();
  const [answered, setAnswered] = useState<string>();
  const panel = useRef<HTMLDivElement>(null);
  const paused = checking || card === 'sending' || card === 'uncertain' || card === 'rejected';

  // A question can open or disappear without a ledger write. Only poll the expanded, confirmed attempt.
  useEffect(() => {
    if (paused) { return; }
    let reading: AbortController | undefined;
    let timer: ReturnType<typeof setTimeout>;
    let disposed = false;
    async function poll(): Promise<void> {
      if (reading || pending.has(key) || document.hidden) { return; }
      const controller = new AbortController();
      reading = controller;
      timer = setTimeout(() => controller.abort(), 15000);
      const next = await boardApi.itemQuestion({ definitionId, runId, workItemId, itemId, attemptId }, controller.signal);
      clearTimeout(timer);
      reading = undefined;
      if (disposed || pending.has(key)) { return; }
      if (controller.signal.aborted || next.status === 'rejected' || next.status === 'uncertain') {
        setCard('readError');
      } else if (next.status === 'available' && next.questionId !== answered) {
        setCard(next);
      } else {
        setCard(previous => previous === 'accepted' || previous === 'unavailable' ? previous : undefined);
      }
    }
    void poll();
    const interval = window.setInterval(() => { void poll(); }, 3000);
    return (): void => { disposed = true; clearTimeout(timer); reading?.abort(); window.clearInterval(interval); };
  }, [definitionId, runId, workItemId, itemId, attemptId, key, pending, answered, paused]);

  async function answer(questionId: string, value: string): Promise<void> {
    if (paused || pending.has(key)) { return; }
    pending.add(key);
    panel.current?.focus({ preventScroll: true });
    setCard('sending');
    setAnswered(questionId);
    const result = await boardApi.answerItemQuestion({ ...locator, questionId, answer: value });
    pending.delete(key);
    setCard(result.status);
  }

  if (!card) { return null; }
  const label = `第 ${ordinal} 项 · ${name}`;
  return <div role="group" aria-label={label} tabIndex={-1} ref={panel} hidden={checking}
    className="min-w-0 space-y-2 rounded-lg border bg-muted/50 p-3 [overflow-wrap:anywhere] focus-visible:ring-2 focus-visible:ring-ring">
    {typeof card === 'string'
      ? <p role={card === 'readError' ? 'alert' : 'status'}>{notices[card]}</p>
      : <QuestionForm key={card.questionId} question={card} label={label} ordinal={ordinal}
        submit={value => { void answer(card.questionId, value); }} />}
  </div>;
};

const QuestionForm = ({ question, label, ordinal, submit }: {
  question: StandaloneItemQuestion; label: string; ordinal: number; submit: (value: string) => void;
}): React.ReactElement => {
  const [draft, setDraft] = useState('');
  const [tooLong, setTooLong] = useState(false);
  return <>
    <p role="status" className="font-medium">{label} · 等待回答</p>
    <AskUserQuestionComponent disabled={false}
      parsedQuestion={{ question: question.question, options: [...question.options], multiSelect: question.multiSelect }}
      onAnswer={labels => {
        const value = labels.join('、');
        if (value.length > 4000) { setTooLong(true); return; }
        submit(value);
      }} />
    {tooLong && <p role="alert">回答不能超过 4000 个字符，请减少选择或自定义回答。</p>}
    <label className="block">自定义回答
      <textarea aria-label={`第 ${ordinal} 项自定义回答`} value={draft} maxLength={4000}
        className="mt-1 block min-h-16 w-full resize-y rounded-md border border-input bg-background p-2"
        onChange={event => setDraft(event.target.value)} />
    </label>
    <Button type="button" size="sm" disabled={!draft.trim()} onClick={() => submit(draft.trim())}>提交回答</Button>
  </>;
};
