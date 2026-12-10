type RuntimeSession = { sessionId: string; projectId: string };

/** The assistant dialog has one active session, though older runtime instances may remain cached. */
export class AssistantSessionOwnership {
  private readonly activeByProject = new Map<string, string>();

  remember(projectId: string, sessionId: string): void {
    this.activeByProject.set(projectId, sessionId);
  }

  resolve(
    sessions: RuntimeSession[],
    projectId: string | undefined,
    requestedSessionId: string | undefined,
  ): string | undefined {
    if (!projectId) return undefined;
    const sessionId = this.activeByProject.get(projectId) ?? requestedSessionId;
    return sessions.find((entry) => entry.sessionId === sessionId && entry.projectId === projectId)?.sessionId;
  }

  forget(projectId: string): void {
    this.activeByProject.delete(projectId);
  }
}
