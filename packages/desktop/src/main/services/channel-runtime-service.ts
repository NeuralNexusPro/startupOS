import {
  BindingChannelMessageIngress,
  ChannelRuntimeRegistry,
  ChannelSessionBindingStore,
  SessionSerializingChannelRuntime,
  registerAgentFamilyRuntimes,
  type ChannelSessionProvisionerPort,
} from '@originos/core/modules/channel-runtime';
import type { ChannelSessionMessageStorePort, ChannelSessionResolverPort } from '@originos/core/modules/channel-runtime/runtime-adapter';
import { CollaborationChannelRuntimeAdapter, type CollaborationChannelBackendPort } from '@originos/core/modules/collaboration-runtime/integrations/channel-runtime-adapter';
import { routeAgentSessionUserMessage, type AgentTaskRuntimeIpcController } from './agent-task-runtime-ipc';

export interface DesktopChannelRuntimeDependencies {
  dataRoot: string;
  agentGateway: ChannelSessionProvisionerPort & ChannelSessionResolverPort & ChannelSessionMessageStorePort;
  collaborationBackend: CollaborationChannelBackendPort;
}

export function composeDesktopChannelRuntime(dependencies: DesktopChannelRuntimeDependencies): {
  ingress: BindingChannelMessageIngress;
  registry: ChannelRuntimeRegistry;
  bindings: ChannelSessionBindingStore;
} {
  const registry = new ChannelRuntimeRegistry();
  registerAgentFamilyRuntimes(registry, dependencies.agentGateway, dependencies.agentGateway);
  registry.register('project-multi-agent', new CollaborationChannelRuntimeAdapter(dependencies.collaborationBackend));
  const bindings = new ChannelSessionBindingStore(dependencies.dataRoot);
  const coordinatedRuntime = new SessionSerializingChannelRuntime(registry);
  return {
    registry,
    bindings,
    ingress: new BindingChannelMessageIngress(bindings, {
      provision: async (input) => input.target.kind === 'project-multi-agent'
        ? dependencies.collaborationBackend.resolveSession(input)
        : dependencies.agentGateway.provision(input),
    }, coordinatedRuntime),
  };
}

export async function createDefaultDesktopChannelRuntime(
  taskRuntimeIpc?: AgentTaskRuntimeIpcController,
): Promise<ReturnType<typeof composeDesktopChannelRuntime>> {
  const [agentFeature, launcher, manager, paths, channelGateway, collaborationBackend] = await Promise.all([
    import('@originos/core/lib/features/agent'),
    import('@originos/core/lib/features/services/launcher'),
    import('@originos/core/lib/features/agent/server'),
    import('@originos/core/lib/paths'),
    import('@originos/core/modules/channel-runtime/pi-agent-session-gateway'),
    import('@originos/core/modules/collaboration-runtime/integrations/facade-channel-backend'),
  ]);
  const agentGateway = new channelGateway.PiAgentChannelSessionGateway({
    launch: launcher.launch,
    getSession: (sessionId, projectId) => agentFeature.agentSessionService.getSession(sessionId, projectId),
    addMessage: (sessionId, message, projectId) => agentFeature.agentSessionService.addMessage(sessionId, message, projectId),
    getOrRestoreRuntime: async (session) => {
      const agent = await manager.agentManager.getOrRestoreAgentRuntime(session);
      return {
        prompt: (message, images) => agent.prompt(message, images),
        prepareChatImages: (images) => agent.prepareChatImages(images),
        subscribe: (listener) => agent.subscribe((event) => listener(event)),
        abort: () => agent.abort(),
      };
    },
    ...(taskRuntimeIpc ? {
      executeMessage: async (session, content, promptChat, images) => {
        await routeAgentSessionUserMessage({
          controller: taskRuntimeIpc,
          session,
          content,
          images,
          promptChat: async () => {
            taskRuntimeIpc.setUserMessagePending(session.sessionId, true);
            try {
              await promptChat();
            } finally {
              taskRuntimeIpc.setUserMessagePending(session.sessionId, false);
            }
          },
        });
      },
    } : {}),
  });
  return composeDesktopChannelRuntime({
    dataRoot: paths.getDataRoot(),
    agentGateway,
    collaborationBackend: collaborationBackend.facadeCollaborationChannelBackend,
  });
}
