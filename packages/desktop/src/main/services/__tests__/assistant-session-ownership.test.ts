import { describe, expect, it } from 'vitest';
import { AssistantSessionOwnership } from '../assistant-session-ownership';

const sessions = [
  { sessionId: 'agent-reader-old', projectId: 'reader' },
  { sessionId: 'agent-reader-current', projectId: 'reader' },
  { sessionId: 'agent-other', projectId: 'other' },
];

describe('assistant window runtime ownership', () => {
  it('selects the active session after switching, rather than the first runtime for the assistant', () => {
    const ownership = new AssistantSessionOwnership();
    ownership.remember('reader', 'agent-reader-old');
    ownership.remember('reader', 'agent-reader-current');
    expect(ownership.resolve(sessions, 'reader', 'reader')).toBe('agent-reader-current');
  });

  it('does not remove an unrelated or arbitrarily chosen runtime when the active session is unknown', () => {
    const ownership = new AssistantSessionOwnership();
    expect(ownership.resolve(sessions, 'reader', 'reader')).toBeUndefined();
    ownership.remember('reader', 'agent-other');
    expect(ownership.resolve(sessions, 'reader', 'reader')).toBeUndefined();
    ownership.forget('reader');
    expect(ownership.resolve(sessions, 'reader', 'reader')).toBeUndefined();
  });
});
