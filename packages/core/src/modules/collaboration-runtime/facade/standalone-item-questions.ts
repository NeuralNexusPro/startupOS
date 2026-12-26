import { z } from 'zod';

import { locatorSchema, toolId, type StandaloneItemAttempt, type StandaloneItemLocator } from './standalone-item-schema';
import type { StandaloneWorkerSessionAccess } from './standalone-worker-session';

const text = z.string().trim().min(1).max(4000).refine(value =>
  !/acb-[a-f0-9]{32}|[\p{Cc}\p{Cf}]/iu.test(value.replace(/[\r\n\t]/g, '')));
const questionSchema = z.object({
  type: z.literal('ask_user_question'), questionId: toolId, question: text,
  options: z.array(z.object({ label: text, description: z.union([text, z.literal('')]) }).strict().readonly()).readonly(),
  multiSelect: z.boolean(),
}).strict().readonly();
const answerSchema = locatorSchema.extend({ questionId: toolId, answer: text });

export type StandaloneItemQuestion = Readonly<Required<z.infer<typeof questionSchema>>>;
export type StandaloneItemAnswer = StandaloneItemLocator & { readonly questionId: string; readonly answer: string };
const unavailable = Object.freeze({ status: 'unavailable' } as const);

export function isStandaloneItemQuestionQuery(input: unknown): input is StandaloneItemLocator {
  return locatorSchema.safeParse(input).success;
}

export function isStandaloneItemAnswer(input: unknown): input is StandaloneItemAnswer {
  return answerSchema.safeParse(input).success;
}

export function nativeQuestion(details: unknown, callId: string): StandaloneItemQuestion {
  const result = questionSchema.safeParse(details);
  if (!result.success || result.data.questionId !== callId) throw new Error('无效的原生会话提问');
  return result.data as StandaloneItemQuestion;
}

function key({ definitionId, runId, workItemId, itemId, attemptId }: StandaloneItemLocator) {
  return JSON.stringify([definitionId, runId, workItemId, itemId, attemptId]);
}

interface Pending {
  userId: string;
  question: StandaloneItemQuestion;
  check(): Promise<void>;
  resolve(answer: string): void;
}

/** Private to one registered service. Neither a history event nor a session ID grants an answer port. */
export class ItemQuestions {
  private readonly pending = new Map<string, Pending>();

  async wait(attempt: StandaloneItemAttempt, question: StandaloneItemQuestion, check: Pending['check'], signal: AbortSignal) {
    signal.throwIfAborted();
    const id = key(attempt);
    if (this.pending.has(id)) throw new Error('子项已有待答问题');
    const reply = Promise.withResolvers<string>();
    const stop = () => reply.reject(signal.reason);
    const entry = { userId: attempt.userId, question, check, resolve: reply.resolve };
    this.pending.set(id, entry);
    signal.addEventListener('abort', stop, { once: true });
    try { return await reply.promise; }
    finally {
      signal.removeEventListener('abort', stop);
      if (this.pending.get(id) === entry) this.pending.delete(id);
    }
  }

  private async authorized(access: StandaloneWorkerSessionAccess, input: StandaloneItemLocator) {
    const entry = this.pending.get(key(input));
    if (!entry || access?.definitionId !== input.definitionId || access.runId !== input.runId
      || access.userId !== entry.userId) return;
    try { await entry.check(); } catch { return; }
    return entry;
  }

  async read(access: StandaloneWorkerSessionAccess, input: StandaloneItemLocator) {
    const query = locatorSchema.safeParse(input);
    if (!query.success) return unavailable;
    const entry = await this.authorized(access, query.data);
    if (!entry || this.pending.get(key(query.data)) !== entry) return unavailable;
    return { status: 'available' as const, ...query.data, ...entry.question };
  }

  async answer(access: StandaloneWorkerSessionAccess, input: StandaloneItemAnswer) {
    const request = answerSchema.safeParse(input);
    if (!request.success) return unavailable;
    const { questionId, answer, ...target } = request.data;
    const entry = await this.authorized(access, target);
    if (!entry || this.pending.get(key(target)) !== entry || entry.question.questionId !== questionId) return unavailable;
    // Consume before resuming the loop. Concurrent or late replies cannot advance a later question.
    this.pending.delete(key(target));
    entry.resolve(answer);
    return { status: 'accepted' as const, ...target, questionId };
  }
}
