import {
  createSessionTransitionGuard,
  findReusableEmptySessionId,
  shouldAutoStartSession,
} from '../session-transition-guard';

describe('Agent dialog session transition guard', () => {
  it('rejects init A after restore B becomes the current target', () => {
    const guard = createSessionTransitionGuard();
    const initA = guard.begin('initialize:session-a');
    const restoreB = guard.begin('restore:session-b');

    expect(guard.isCurrent(initA)).toBe(false);
    expect(guard.isCurrent(restoreB)).toBe(true);
  });

  it('invalidates an in-flight initialization before restore starts', () => {
    const guard = createSessionTransitionGuard();
    const initA = guard.begin('initialize:session-a');

    guard.invalidate();

    expect(guard.isCurrent(initA)).toBe(false);
  });

  it.each([
    { isRestoring: true, switchingSessionId: null },
    { isRestoring: false, switchingSessionId: 'session-new' },
  ])('does not consume welcome state during a session transition', (transition) => {
    expect(shouldAutoStartSession({
      isInitialized: true,
      hasAutoStarted: false,
      messageCount: 0,
      isThinking: false,
      ...transition,
    })).toBe(false);
  });

  it('allows welcome after new-session initialization clears the transition', () => {
    expect(shouldAutoStartSession({
      isInitialized: true,
      isRestoring: false,
      switchingSessionId: null,
      hasAutoStarted: false,
      messageCount: 0,
      isThinking: false,
    })).toBe(true);
  });

  it('reuses greeting-only sessions but not sessions with a real user turn', () => {
    expect(findReusableEmptySessionId([
      { sessionId: 'welcome', messageCount: 2, userMessageCount: 0 },
    ])).toBe('welcome');
    expect(findReusableEmptySessionId([
      { sessionId: 'started', messageCount: 3, userMessageCount: 1 },
    ])).toBeNull();
  });

  it('reuses the latest session when it has zero messages', () => {
    expect(findReusableEmptySessionId([
      { sessionId: 'latest-empty', messageCount: 0 },
      { sessionId: 'older-used', messageCount: 5 },
    ])).toBe('latest-empty');
  });

  it('does not reuse an older empty session when the latest session already has messages', () => {
    expect(findReusableEmptySessionId([
      { sessionId: 'latest-used', messageCount: 3 },
      { sessionId: 'older-empty', messageCount: 0 },
    ])).toBeNull();
    expect(findReusableEmptySessionId([])).toBeNull();
  });

  it('skips an excluded session when checking for a reusable empty session', () => {
    expect(findReusableEmptySessionId([
      { sessionId: 'deleted-empty', messageCount: 0 },
      { sessionId: 'next-empty', messageCount: 0 },
    ], 'deleted-empty')).toBe('next-empty');
  });
});
