import { describe, expect, it } from 'vitest';

import {
  buildSessionPresentationIdempotencyKey,
  createPresentationToolReceipt,
  parseSessionPresentationAction,
  rememberSessionPresentationAction,
  validateSessionPresentationNavigation,
  type SessionPresentationActionInput,
  type SessionPresentationNavigationPolicy,
  type TrustedPresentationContext,
} from '../presentation';

const PROJECT_ID = '0123456789abcdef0123456789abcdef';
const BUILD_ID = 'fedcba9876543210fedcba9876543210';
const ORIGINOS_ORIGIN = 'http://originos.local';
const GENERIC_LOOPBACK_ORIGIN = 'http://127.0.0.1:43127';

const trustedContext: TrustedPresentationContext = {
  sessionId: 'session-a',
  toolCallId: 'call-a',
  toolName: 'build_candidate',
};

const navigationPolicy: SessionPresentationNavigationPolicy = {
  currentOrigin: ORIGINOS_ORIGIN,
  sameOriginRoutes: ['/workspace', '/viewer'],
  loopbackServices: [{
    origin: GENERIC_LOOPBACK_ORIGIN,
    routes: ['/generic-preview'],
  }],
  workspaceEntries: [{
    entryType: 'project',
    entryId: 'project-entry',
    allowedRelativePaths: ['', 'models/candidate.glb'],
  }],
};

function createAction(
  view: SessionPresentationActionInput['view'],
  overrides: Partial<SessionPresentationActionInput> = {},
): SessionPresentationActionInput {
  return {
    version: '1.0',
    target: 'originos-conversation-sidebar',
    actionId: 'action-a',
    action: 'open',
    view,
    source: {
      sessionId: trustedContext.sessionId,
      toolCallId: trustedContext.toolCallId,
      toolName: trustedContext.toolName,
    },
    ...overrides,
  };
}

function parseValid(action: SessionPresentationActionInput = createAction({
  viewId: 'viewer-a',
  kind: 'artifact',
  title: '未确认方案候选',
  url: `${ORIGINOS_ORIGIN}/viewer?project=${PROJECT_ID}&build=${BUILD_ID}&artifact=candidate-a&session=session-a`,
  artifact: {
    artifactId: 'candidate-a',
    mediaType: 'model/gltf-binary',
    projectId: PROJECT_ID,
    buildId: BUILD_ID,
  },
})) {
  const parsed = parseSessionPresentationAction({ presentationAction: action }, trustedContext);
  expect(parsed.status).toBe('valid');
  if (parsed.status !== 'valid') {
    throw new Error(`expected valid action, got ${parsed.status}`);
  }
  return parsed.action;
}

describe('SessionPresentationAction contract', () => {
  it('accepts the structured details envelope emitted by Pi Agent tools', () => {
    const parsed = parseSessionPresentationAction({
      content: [{ type: 'text', text: 'candidate ready' }],
      details: { presentationAction: createAction({
        viewId: 'viewer-details',
        kind: 'artifact',
        title: '未确认方案候选',
        url: `${ORIGINOS_ORIGIN}/viewer?project=${PROJECT_ID}&build=${BUILD_ID}&artifact=candidate-details&session=session-a`,
        artifact: {
          artifactId: 'candidate-details',
          mediaType: 'model/gltf-binary',
          projectId: PROJECT_ID,
          buildId: BUILD_ID,
        },
      }) },
    }, trustedContext);

    expect(parsed).toMatchObject({ status: 'valid', action: { view: { viewId: 'viewer-details' } } });
  });

  it('accepts the JSON text envelope preserved by the desktop Pi Agent event stream', () => {
    const presentationAction = createAction({
      viewId: 'viewer-text-envelope',
      kind: 'artifact',
      title: '未确认方案候选',
      url: `${ORIGINOS_ORIGIN}/viewer?project=${PROJECT_ID}&build=${BUILD_ID}&artifact=candidate-text&session=session-a`,
      artifact: {
        artifactId: 'candidate-text',
        mediaType: 'model/gltf-binary',
        projectId: PROJECT_ID,
        buildId: BUILD_ID,
      },
    });
    const result = {
      content: [{ type: 'text', text: JSON.stringify({ presentationAction }) }],
      details: { transport: 'desktop' },
    };

    expect(parseSessionPresentationAction(result, trustedContext)).toMatchObject({
      status: 'valid', action: { view: { viewId: 'viewer-text-envelope' } },
    });
    expect(createPresentationToolReceipt({
      sessionId: trustedContext.sessionId,
      toolCallId: trustedContext.toolCallId,
      toolName: trustedContext.toolName,
      result,
    })).toMatchObject({
      metadata: { presentationReceipt: true },
      toolResult: { presentationAction: { view: { viewId: 'viewer-text-envelope' } } },
    });
  });

  it('finds a presentation action after an earlier unrelated JSON text block', () => {
    const presentationAction = createAction({
      viewId: 'viewer-second-json',
      kind: 'artifact',
      title: '未确认方案候选',
      url: `${ORIGINOS_ORIGIN}/viewer?project=${PROJECT_ID}&build=${BUILD_ID}&artifact=candidate-second&session=session-a`,
      artifact: {
        artifactId: 'candidate-second', mediaType: 'model/gltf-binary',
        projectId: PROJECT_ID, buildId: BUILD_ID,
      },
    });
    const result = {
      content: [
        { type: 'text', text: JSON.stringify({ status: 'progress' }) },
        { type: 'text', text: JSON.stringify({ presentationAction }) },
      ],
    };

    expect(parseSessionPresentationAction(result, trustedContext)).toMatchObject({
      status: 'valid', action: { view: { viewId: 'viewer-second-json' } },
    });
  });

  it('retains a presentation action from JSON without copying the private tool payload', () => {
    const action = createAction({
      viewId: 'viewer-dwg-receipt',
      kind: 'artifact',
      title: '未确认方案候选',
      url: `${ORIGINOS_ORIGIN}/viewer?project=${PROJECT_ID}&build=${BUILD_ID}&artifact=candidate-dwg&session=session-a`,
      artifact: {
        artifactId: 'candidate-dwg', mediaType: 'model/gltf-binary',
        projectId: PROJECT_ID, buildId: BUILD_ID,
      },
    });
    const domainResult = {
      presentationAction: action,
      source: {
        inputArtifactId: 'input-dwg', originalName: 'drawing.dwg', mediaType: 'image/vnd.dwg',
        sha256: `sha256:${'a'.repeat(64)}`,
      },
    };
    const receipt = createPresentationToolReceipt({
      sessionId: trustedContext.sessionId,
      toolCallId: trustedContext.toolCallId,
      toolName: trustedContext.toolName,
      result: {
        details: { transport: 'desktop' },
        content: [{ type: 'text', text: JSON.stringify(domainResult) }],
      },
    });

    expect(receipt?.toolResult).toEqual({ presentationAction: action });
  });

  it('persists only a presentation action bound to the canonical runtime event', () => {
    const valid = createPresentationToolReceipt({
      sessionId: trustedContext.sessionId,
      toolCallId: trustedContext.toolCallId,
      toolName: trustedContext.toolName,
      result: { presentationAction: parseValid() },
    });
    expect(valid).toMatchObject({
      role: 'toolResult',
      toolCallId: trustedContext.toolCallId,
      toolName: trustedContext.toolName,
      metadata: { presentationReceipt: true },
    });
    expect(createPresentationToolReceipt({
      sessionId: trustedContext.sessionId,
      toolCallId: 'different-call',
      toolName: trustedContext.toolName,
      result: { presentationAction: parseValid() },
    })).toBeNull();
  });

  it('persists presentation receipts without copying private domain payloads', () => {
    const receipt = createPresentationToolReceipt({
      sessionId: trustedContext.sessionId,
      toolCallId: trustedContext.toolCallId,
      toolName: trustedContext.toolName,
      result: {
        presentationAction: parseValid(),
        source: {
          inputArtifactId: 'input-a', originalName: 'drawing.pdf', mediaType: 'application/pdf',
          sha256: `sha256:${'a'.repeat(64)}`, absolutePath: '/private/drawing.pdf',
        },
        evidence: {
          kind: 'quality-audit-receipt', operationId: 'audit-a', buildId: 'build-a',
          operation: 'audit_candidate', status: 'accepted', remoteSummary: 'token=secret',
          candidate: { operationId: 'build-op', artifactId: 'candidate-a', sha256: `sha256:${'b'.repeat(64)}`, remotePath: '/remote/model' },
        },
      },
    });
    expect(receipt?.toolResult).toEqual({ presentationAction: parseValid() });
    const serialized = JSON.stringify(receipt);
    expect(serialized).not.toContain('absolutePath');
    expect(serialized).not.toContain('remoteSummary');
    expect(serialized).not.toContain('remotePath');
    expect(serialized).not.toContain('secret');
  });

  it('ENT1-CON-01 parses typed workspace, page and artifact actions', () => {
    expect(parseSessionPresentationAction({ result: 'ordinary tool result' }, trustedContext)).toEqual({
      status: 'absent',
    });
    const views: SessionPresentationActionInput['view'][] = [
      {
        viewId: 'workspace-a',
        kind: 'workspace',
        title: '项目工作区',
        workspace: {
          entryType: 'project',
          entryId: 'project-entry',
          relativePath: 'models/candidate.glb',
        },
      },
      {
        viewId: 'page-a',
        kind: 'page',
        title: '工作区页面',
        url: 'http://originos.local/workspace',
      },
      {
        viewId: 'artifact-a',
        kind: 'artifact',
        title: '未确认方案候选',
        url: `${ORIGINOS_ORIGIN}/viewer?project=${PROJECT_ID}&build=${BUILD_ID}&artifact=candidate-a&session=session-a`,
        artifact: {
          artifactId: 'candidate-a',
          mediaType: 'model/gltf-binary',
          projectId: PROJECT_ID,
          buildId: BUILD_ID,
        },
      },
    ];

    for (const view of views) {
      const action = parseValid(createAction(view));
      expect(validateSessionPresentationNavigation(action, navigationPolicy)).toEqual({
        ok: true,
        action,
      });
    }
  });

  it('ENT1-CON-02 fails closed with stable codes for unknown or malformed fields', () => {
    const unsupportedVersion = parseSessionPresentationAction({
      presentationAction: { ...createAction({ viewId: 'page-a', kind: 'page', title: 'Page', url: 'http://originos.local/workspace' }), version: '2.0' },
    }, trustedContext);
    const unknownKind = parseSessionPresentationAction({
      presentationAction: createAction({ viewId: 'bad', kind: 'video' as 'page', title: 'Bad', url: 'http://originos.local/workspace' }),
    }, trustedContext);
    const unsupportedTarget = parseSessionPresentationAction({
      presentationAction: { ...createAction({ viewId: 'page-a', kind: 'page', title: 'Page', url: 'http://originos.local/workspace' }), target: 'dsh-right-sidebar' },
    }, trustedContext);
    const unsupportedAction = parseSessionPresentationAction({
      presentationAction: { ...createAction({ viewId: 'page-a', kind: 'page', title: 'Page', url: 'http://originos.local/workspace' }), action: 'navigate' },
    }, trustedContext);
    const tooLongTitle = parseSessionPresentationAction({
      presentationAction: createAction({ viewId: 'page-a', kind: 'page', title: 'x'.repeat(257), url: 'http://originos.local/workspace' }),
    }, trustedContext);
    const missingField = parseSessionPresentationAction({
      presentationAction: { ...createAction({ viewId: 'page-a', kind: 'page', title: 'Page', url: 'http://originos.local/workspace' }), actionId: undefined },
    }, trustedContext);

    expect(unsupportedVersion).toMatchObject({ status: 'invalid', error: { code: 'UNSUPPORTED_VERSION' } });
    expect(unknownKind).toMatchObject({ status: 'invalid', error: { code: 'UNSUPPORTED_VIEW_KIND' } });
    expect(unsupportedTarget).toMatchObject({ status: 'invalid', error: { code: 'UNSUPPORTED_TARGET' } });
    expect(unsupportedAction).toMatchObject({ status: 'invalid', error: { code: 'UNSUPPORTED_ACTION' } });
    expect(tooLongTitle).toMatchObject({ status: 'invalid', error: { code: 'FIELD_TOO_LONG' } });
    expect(missingField).toMatchObject({ status: 'invalid', error: { code: 'MISSING_FIELD' } });
  });

  it('ENT1-CON-03 rejects forged session and tool-call ownership', () => {
    const forgedSession = createAction({ viewId: 'page-a', kind: 'page', title: 'Page', url: 'http://originos.local/workspace' });
    forgedSession.source.sessionId = 'session-b';
    const forgedCall = createAction({ viewId: 'page-a', kind: 'page', title: 'Page', url: 'http://originos.local/workspace' });
    forgedCall.source.toolCallId = 'call-b';

    expect(parseSessionPresentationAction({ presentationAction: forgedSession }, trustedContext)).toMatchObject({
      status: 'invalid',
      error: { code: 'SESSION_CONTEXT_MISMATCH' },
    });
    expect(parseSessionPresentationAction({ presentationAction: forgedCall }, trustedContext)).toMatchObject({
      status: 'invalid',
      error: { code: 'TOOL_CALL_CONTEXT_MISMATCH' },
    });
  });
});

describe('SessionPresentationAction navigation security', () => {
  it('accepts real OriginOS project/build identifiers without relaxing traversal checks', () => {
    const projectId = 'proj_550e8400-e29b-41d4-a716-446655440000';
    const buildId = 'build_candidate-1';
    const action = parseValid(createAction({
      viewId: 'model-real-id', kind: 'artifact', title: '未确认方案候选',
      url: `http://originos.local/viewer?project=${projectId}&build=${buildId}&artifact=model-1&session=session-a`,
      artifact: { artifactId: 'model-1', mediaType: 'model/gltf-binary', projectId, buildId },
    }));
    expect(validateSessionPresentationNavigation(action, navigationPolicy)).toEqual({ ok: true, action });

    const escaped = parseSessionPresentationAction({ presentationAction: createAction({
      viewId: 'model-escaped', kind: 'artifact', title: 'Bad',
      url: 'http://originos.local/viewer?project=proj_..%2Fsecret&build=build-1',
      artifact: { artifactId: 'model-1', mediaType: 'model/gltf-binary', projectId: 'proj_../secret', buildId: 'build-1' },
    }) }, trustedContext);
    expect(escaped).toMatchObject({ status: 'invalid', error: { code: 'INVALID_FIELD' } });
  });
  it('ENT1-SEC-01 rejects unsafe schemes, protocol-relative URLs and credentials', () => {
    const urls = [
      'file:///tmp/candidate.glb',
      'javascript:alert(1)',
      'data:text/html,unsafe',
      '//originos.local/workspace',
      'http://user:secret@originos.local/workspace',
    ];

    for (const url of urls) {
      const action = parseValid(createAction({ viewId: 'page-a', kind: 'page', title: 'Page', url }));
      expect(validateSessionPresentationNavigation(action, navigationPolicy)).toMatchObject({
        ok: false,
        error: { code: expect.stringMatching(/^URL_|^ORIGIN_/) },
      });
    }
  });

  it('ENT1-SEC-02 rejects public, private and unregistered loopback origins', () => {
    const urls = [
      'https://example.com/workspace',
      'http://192.168.1.20/workspace',
      'http://127.0.0.1:43128/viewer',
      'http://localhost:43127/viewer',
    ];

    for (const url of urls) {
      const action = parseValid(createAction({ viewId: 'page-a', kind: 'page', title: 'Page', url }));
      expect(validateSessionPresentationNavigation(action, navigationPolicy)).toMatchObject({
        ok: false,
        error: { code: 'ORIGIN_NOT_ALLOWED' },
      });
    }
  });

  it('ENT1-SEC-03 accepts an OriginOS same-origin viewer route', () => {
    const action = parseValid();
    expect(validateSessionPresentationNavigation(action, navigationPolicy)).toEqual({ ok: true, action });

    const relative = parseValid(createAction({
      viewId: 'relative-viewer', kind: 'artifact', title: '未确认方案候选',
      url: `/viewer?project=${PROJECT_ID}&build=${BUILD_ID}&artifact=candidate-a&session=session-a`,
      artifact: { artifactId: 'candidate-a', mediaType: 'model/gltf-binary', projectId: PROJECT_ID, buildId: BUILD_ID },
    }));
    expect(validateSessionPresentationNavigation(relative, navigationPolicy)).toEqual({ ok: true, action: relative });

    for (const url of ['//evil.example/viewer', '/../viewer', '/%2e%2e/viewer', '/viewer\\..\\secret']) {
      const unsafe = parseValid(createAction({ viewId: 'unsafe-relative', kind: 'page', title: 'Unsafe', url }));
      expect(validateSessionPresentationNavigation(unsafe, navigationPolicy)).toMatchObject({ ok: false });
    }
  });

  it('ENT1-SEC-04 rejects malformed or mismatched project/build identifiers', () => {
    const malformed = parseSessionPresentationAction({ presentationAction: createAction({
      viewId: 'artifact-a',
      kind: 'artifact',
      title: 'Candidate',
      url: `${ORIGINOS_ORIGIN}/viewer?project=..%2Fbad&build=${BUILD_ID}`,
      artifact: { artifactId: 'candidate-a', mediaType: 'model/gltf-binary', projectId: '../bad', buildId: BUILD_ID },
    }) }, trustedContext);
    const mismatched = parseValid(createAction({
      viewId: 'artifact-a',
      kind: 'artifact',
      title: 'Candidate',
      url: `${ORIGINOS_ORIGIN}/viewer?project=${'a'.repeat(32)}&build=${BUILD_ID}&artifact=candidate-a&session=session-a`,
      artifact: { artifactId: 'candidate-a', mediaType: 'model/gltf-binary', projectId: PROJECT_ID, buildId: BUILD_ID },
    }));

    expect(malformed).toMatchObject({ status: 'invalid', error: { code: 'INVALID_FIELD' } });
    expect(validateSessionPresentationNavigation(mismatched, navigationPolicy)).toMatchObject({
      ok: false,
      error: { code: 'BUSINESS_ID_MISMATCH' },
    });

    const forgedSession = parseValid(createAction({
      viewId: 'artifact-session', kind: 'artifact', title: 'Candidate',
      url: `${ORIGINOS_ORIGIN}/viewer?project=${PROJECT_ID}&build=${BUILD_ID}&artifact=candidate-a&session=session-b`,
      artifact: { artifactId: 'candidate-a', mediaType: 'model/gltf-binary', projectId: PROJECT_ID, buildId: BUILD_ID },
    }));
    expect(validateSessionPresentationNavigation(forgedSession, navigationPolicy)).toMatchObject({
      ok: false,
      error: { code: 'BUSINESS_ID_MISMATCH' },
    });
  });

  it('ENT1-SEC-05 rejects absolute, traversal and unregistered symlink-like workspace paths', () => {
    const paths = ['/etc/passwd', '../outside.glb', 'models/../../outside.glb', 'models/link/outside.glb'];
    for (const relativePath of paths) {
      const action = parseValid(createAction({
        viewId: 'workspace-a',
        kind: 'workspace',
        title: 'Workspace',
        workspace: { entryType: 'project', entryId: 'project-entry', relativePath },
      }));
      expect(validateSessionPresentationNavigation(action, navigationPolicy)).toMatchObject({
        ok: false,
        error: { code: expect.stringMatching(/^WORKSPACE_/) },
      });
    }
  });
});

describe('SessionPresentationAction idempotency', () => {
  it('ENT1-IDEM-01 remembers one session/action/tool-call once with a bounded ledger', () => {
    const action = parseValid();
    const key = buildSessionPresentationIdempotencyKey(action);
    const first = rememberSessionPresentationAction([], key, 2);
    const duplicate = rememberSessionPresentationAction(first.keys, key, 2);
    const second = rememberSessionPresentationAction(first.keys, 'session-a\u001fcall-b\u001faction-b', 2);
    const bounded = rememberSessionPresentationAction(second.keys, 'session-a\u001fcall-c\u001faction-c', 2);

    expect(first).toEqual({ duplicate: false, keys: [key] });
    expect(duplicate).toEqual({ duplicate: true, keys: [key] });
    expect(bounded.keys).toEqual(['session-a\u001fcall-b\u001faction-b', 'session-a\u001fcall-c\u001faction-c']);
  });

  it('ENT1-IDEM-02 scopes identical action IDs to trusted sessions', () => {
    const sessionA = parseValid();
    const sessionBResult = parseSessionPresentationAction({
      presentationAction: createAction(sessionA.view, {
        source: { ...sessionA.source, sessionId: 'session-b' },
      }),
    }, { ...trustedContext, sessionId: 'session-b' });
    expect(sessionBResult.status).toBe('valid');
    if (sessionBResult.status !== 'valid') throw new Error('expected session B action');

    expect(buildSessionPresentationIdempotencyKey(sessionA)).not.toBe(
      buildSessionPresentationIdempotencyKey(sessionBResult.action),
    );
  });
});
