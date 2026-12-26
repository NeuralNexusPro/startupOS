import { agentManager, agentSessionService, validWorkerOwner, type WorkerHistoryOwner } from '../../agent/server';
import { removeToolContext } from '../../../integrations/pi-agent/tools/context';
import { launch } from './registry';
import { createItemWorkspace, stageItemAttachments, type ItemSessionAttachment } from './item-workspace';

export interface ItemAgentSessionRequest extends WorkerHistoryOwner {
  /** Bind the newly created session to the claimed attempt, or reject. No input is read before confirmation. */
  confirmSession(sessionId: string): Promise<void>;
  /** Revalidate the host grant and the confirmed attempt before each dispatch and tool invocation. */
  assertCurrent(): Promise<void>;
}

/** Server-only. The host retains this live handle across questions and closes it after checking delivery and exit. */
export async function openItemAgentSession(request: ItemAgentSessionRequest) {
  const { sessionId, agentId, agentType, userId } = request;
  const owner = { sessionId, runId: request.runId, agentId, agentType, userId };
  if (!validWorkerOwner(owner) || !userId.trim() || !['assistant', 'role-agent'].includes(agentType)
    || typeof request.confirmSession !== 'function' || typeof request.assertCurrent !== 'function') {
    throw new Error('Invalid item session owner');
  }
  const workspace = await createItemWorkspace(agentId);
  const { agentBaseDir, dataRoot } = workspace;
  const confirm = request.confirmSession.bind(request);
  const revalidate = request.assertCurrent.bind(request);
  let confirmed = false;
  let staged: Awaited<ReturnType<typeof stageItemAttachments>> | undefined;
  const assertCurrent = async () => {
    if (!confirmed) throw new Error('Item session not confirmed');
    await revalidate();
    await staged?.verify();
  };
  const reservation = agentManager.reserveItemRuntime(sessionId, {
    agentBaseDir, dataRoot, definitionDir: workspace.definitionDir, userId, assertCurrent,
  });
  if (!reservation) {
    await workspace.remove();
    throw new Error('Item session already reserved');
  }
  const release = async () => {
    confirmed = false;
    if (!agentManager.removeAgent(sessionId)) removeToolContext(sessionId);
    reservation.release();
    await workspace.remove();
  };
  try {
    const launched = await reservation.initialize(() => launch({
      sessionId, entryId: agentId, entryType: agentType === 'assistant' ? 'agent' : 'role-agent',
      userId, isWindowBound: true,
    }));
    const agent = agentManager.getAgent(sessionId);
    if (!launched.success || launched.sessionId !== sessionId || launched.agentType !== agentType
      || launched.baseDir !== agentBaseDir || !agent || agent.isBusy()) throw new Error('Item Agent launch failed');
    const state = await agent.getSessionState();
    if (state.sessionId !== sessionId || state.messages.length || state.projectContext?.projectId !== agentId
      || state.projectContext.userId !== userId || state.projectContext.currentPath !== agentBaseDir) {
      throw new Error('Item session identity mismatch');
    }
    const recorder = await agentSessionService.beginWorkerHistory(owner);
    await confirm(sessionId);
    confirmed = true;
    await assertCurrent();
    const unsubscribe = agent.subscribe(recorder.observe);
    let phase: 'new' | 'dispatching' | 'ready' | 'failed' | 'closed' = 'new';
    const checkBinding = () => {
      if (agent.isBusy() || agentManager.getAgent(sessionId) !== agent) {
        throw new Error('Item session unavailable');
      }
    };
    checkBinding();
    return Object.freeze({
      sessionId, agent, dataRoot, agentBaseDir,
      /** First turn takes exactly the primary snapshot and optional supplement. Later authorized replies are text-only. */
      async dispatch(text: string, attachments?: readonly ItemSessionAttachment[]) {
        if (phase !== 'new' && phase !== 'ready') throw new Error('Item session unavailable');
        if (phase === 'new' ? !attachments : attachments || !text.trim()) throw new Error('Invalid item turn');
        checkBinding();
        phase = 'dispatching';
        try {
          await assertCurrent();
          checkBinding();
          if (attachments) staged = await stageItemAttachments(agentBaseDir, attachments, text);
          const message = attachments && staged ? staged : { content: text, images: [] };
          const images = await agent.prepareChatImages(message.images);
          await assertCurrent();
          checkBinding();
          try {
            await agent.prompt(message.content, images);
          } finally {
            await recorder.flush([]);
          }
          await assertCurrent();
          checkBinding();
          phase = 'ready';
        } catch (error) {
          confirmed = false;
          phase = 'failed';
          throw error;
        }
      },
      async close() {
        if (phase === 'closed') return;
        if (phase === 'dispatching' || agent.isBusy()) throw new Error('Item session still active');
        phase = 'closed';
        unsubscribe();
        await release();
      },
    });
  } catch (error) {
    await release();
    throw error;
  }
}

export type ItemAgentSession = Awaited<ReturnType<typeof openItemAgentSession>>;
