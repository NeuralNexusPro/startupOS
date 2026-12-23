import { parseChatFiles, parseChatImages, type ChatFileReference, type ChatImageReference } from '../../types/chat-image';
import { withChannelFileWorkingDirectory } from '../../lib/integrations/pi-agent/channel-file-reply';
import { withChannelMessageSource } from '../../lib/integrations/pi-agent/channel-message-source';
import path from 'node:path';
import type { LaunchContext, LaunchResult } from '../../lib/features/services/launcher';
import { getDataRoot } from '../../lib/paths';
import type { AgentMessage, AgentSession } from '../../types/agent';
import type { ChannelSessionMessageStorePort, ChannelSessionResolverPort, ResolvedChannelSession, RuntimeSourceEvent } from './runtime-adapter';
import type { ChannelInvocation, ChannelMessageMetadata } from './types';
import { isImChannel } from './types';
import type { ChannelSessionProvisionerPort } from './binding-ingress';

interface AgentRuntimeLike {
  prompt(message: string, images?: ChatImageReference[]): Promise<void>;
  prepareChatImages?(images: unknown): Promise<ChatImageReference[]>;
  subscribe(listener: (event: unknown) => void): () => void;
  abort(): void;
}

export interface PiAgentChannelGatewayDependencies {
  launch(context: LaunchContext): Promise<LaunchResult>;
  getSession(sessionId: string, projectId?: string): Promise<AgentSession | null>;
  addMessage(
    sessionId: string,
    message: Omit<AgentMessage, 'id' | 'timestamp'>,
    projectId?: string,
  ): Promise<AgentSession | null>;
  getOrRestoreRuntime(session: AgentSession): Promise<AgentRuntimeLike>;
  executeMessage?(
    session: AgentSession,
    content: string,
    promptChat: () => Promise<void>,
    images?: ChatImageReference[],
  ): Promise<void>;
}

export class PiAgentChannelSessionGateway implements ChannelSessionProvisionerPort, ChannelSessionResolverPort, ChannelSessionMessageStorePort {
  private readonly sessionProjects = new Map<string, string>();

  constructor(private readonly dependencies: PiAgentChannelGatewayDependencies) {}

  async provision(input: ChannelInvocation): Promise<string> {
    const context = toAgentLaunchContext(input);
    const result = await this.dependencies.launch(context);
    if (!result.success || !result.sessionId) throw new Error('CHANNEL_SESSION_PROVISION_FAILED');
    this.sessionProjects.set(result.sessionId, projectIdFor(input));
    return result.sessionId;
  }

  async resolve(input: ChannelInvocation): Promise<ResolvedChannelSession> {
    if (input.target.kind === 'project-multi-agent') throw new Error('CHANNEL_AGENT_TARGET_INVALID');
    if (!input.sessionId) throw new Error('CHANNEL_SESSION_ID_REQUIRED');
    const projectId = input.sessionProjectId
      ?? this.sessionProjects.get(input.sessionId)
      ?? projectIdFor(input);
    const session = await this.dependencies.getSession(input.sessionId, projectId);
    if (!session) throw new Error('CHANNEL_SESSION_NOT_FOUND');
    this.sessionProjects.set(input.sessionId, session.projectContext.projectId);
    const runtime = await this.dependencies.getOrRestoreRuntime(session);
    if (input.message.content.images?.length) {
      if (!runtime.prepareChatImages) throw new Error("IMAGE_RUNTIME_UNAVAILABLE");
      await runtime.prepareChatImages(input.message.content.images);
    }
    return {
      sessionId: session.sessionId,
      resultRef: `session://${session.sessionId}`,
      runtime: {
        prompt: (message) => withChannelMessageSource({
          origin: input.message.origin,
          connectorId: input.message.connectorId,
          conversationKind: input.message.conversationKind,
          conversationId: input.message.conversationId,
          actorId: input.message.actorId,
          actorDisplayName: input.message.actorDisplayName,
          sessionId: session.sessionId,
          messageId: input.message.id,
          observedAt: input.message.occurredAt ?? input.message.receivedAt,
        }, () => withChannelFileWorkingDirectory(session.projectContext.currentPath, async () => {
          const promptChat = () => input.message.content.images?.length ? runtime.prompt(message, input.message.content.images) : runtime.prompt(message);
          if (this.dependencies.executeMessage) {
            await this.dependencies.executeMessage(
              session,
              isImChannel(input.message.origin) ? message : input.message.content.text ?? '',
              promptChat,
              ...(input.message.content.images?.length ? [input.message.content.images] : []),
            );
          } else {
            await promptChat();
          }
        })),
        subscribe: (listener) => runtime.subscribe((event) => { void listener(event as RuntimeSourceEvent); }),
        abort: () => runtime.abort(),
      },
    };
  }

  async appendUserMessage(sessionId: string, content: string, attachmentRefs: readonly string[], channel?: ChannelMessageMetadata,
    imageRefs?: ChatImageReference[], fileRefs?: ChatFileReference[]): Promise<void> {
    const projectId = this.requiredProjectId(sessionId);
    const images = parseChatImages(imageRefs);
    const chatFiles = parseChatFiles(fileRefs, content, images);
    const saved = await this.dependencies.addMessage(sessionId, {
      role: 'user',
      content,
      ...(attachmentRefs.length > 0 || channel || images.length || chatFiles ? { metadata: {
        ...(attachmentRefs.length > 0 ? { attachmentRefs: [...attachmentRefs] } : {}),
        ...(images.length ? { images } : {}),
        ...(chatFiles && { chatFiles }),
        ...(channel ? { channel: { ...channel } } : {}),
      } } : {}),
    }, projectId);
    if (!saved) throw new Error('CHANNEL_SESSION_MESSAGE_PERSIST_FAILED');
  }

  async appendAssistantMessage(sessionId: string, content: string, usage?: AgentMessage['usage']): Promise<void> {
    const saved = await this.dependencies.addMessage(
      sessionId,
      { role: 'assistant', content, ...(usage ? { usage } : {}) },
      this.requiredProjectId(sessionId),
    );
    if (!saved) throw new Error('CHANNEL_SESSION_MESSAGE_PERSIST_FAILED');
  }

  private requiredProjectId(sessionId: string): string {
    const projectId = this.sessionProjects.get(sessionId);
    if (!projectId) throw new Error('CHANNEL_SESSION_NOT_RESOLVED');
    return projectId;
  }
}

export function toAgentLaunchContext(input: ChannelInvocation): LaunchContext {
  const target = input.target;
  if (target.kind === 'project-multi-agent') throw new Error('CHANNEL_AGENT_TARGET_INVALID');
  if (target.kind === 'project-agent') {
    return { entryType: 'project', entryId: target.projectId, projectId: target.projectId, restoreSessionId: input.sessionId };
  }
  if (target.kind === 'skill') {
    if (target.ownership.mode === 'ephemeral') {
      return { entryType: 'skill', entryId: target.id, restoreSessionId: input.sessionId };
    }
    const ownerBaseDir = target.ownership.ownerKind === 'project'
      ? path.join(getDataRoot(), 'projects', target.ownership.ownerId)
      : path.join(getDataRoot(), 'agents', target.ownership.ownerId);
    return {
      entryType: 'skill',
      entryId: target.id,
      projectId: target.ownership.ownerId,
      agentBaseDir: ownerBaseDir,
      restoreSessionId: input.sessionId,
    };
  }
  return { entryType: target.kind, entryId: target.id, restoreSessionId: input.sessionId };
}

function projectIdFor(input: ChannelInvocation): string {
  const target = input.target;
  if (target.kind === 'project-multi-agent') return target.projectId;
  if (target.kind === 'project-agent') return target.projectId;
  if (target.kind === 'skill') return target.ownership.mode === 'inherited' ? target.ownership.ownerId : `skill-${target.id}`;
  return target.id;
}
