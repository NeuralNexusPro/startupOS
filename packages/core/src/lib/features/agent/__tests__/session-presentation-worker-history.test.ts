// @vitest-environment node
import { describe, expect, it } from 'vitest';

import { createPresentationToolReceipt, type SessionPresentationAction } from '../presentation';
import { createWorkerHistoryRecorder, projectWorkerHistory, type WorkerHistory } from '../worker-history';

const sessionId = `acb-${'a'.repeat(32)}`;
const owner = { sessionId, agentId: 'artist', agentType: 'assistant', userId: 'default' } as const;
const tool = { toolCallId: 'call-2', toolName: 'build_model' };
const route = '/api/sandbox/apps/agents/artist/viewer';
const url = `${route}?project=diagram&build=build-2&artifact=model&session=${sessionId}`;
const glb = {
  version: '1.0', target: 'originos-conversation-sidebar', actionId: 'open-output', action: 'open',
  source: { ...tool, sessionId },
  view: {
    kind: 'artifact', viewId: 'viewer', title: '模型', url,
    artifact: { artifactId: 'model', projectId: 'diagram', buildId: 'build-2', mediaType: 'model/gltf-binary' },
  },
} as const;
const mixed = { ...glb, view: { ...glb.view, url: `${url}&step=sample-step` } };
const completed = { type: 'tool', ...tool, state: 'completed', sequence: 1, timestamp: 1 } as const;

function history(presentation: SessionPresentationAction): WorkerHistory {
  return { sessionId, events: [{ ...completed, presentation }], truncated: false };
}

describe('ACB.6 Worker GLB previews with a companion STEP', () => {
  it('records only the bound GLB and leaves the completed tool result intact', async () => {
    const saved: WorkerHistory[] = [];
    const recorder = createWorkerHistoryRecorder(owner, async value => { saved.push(value); });
    const result = { details: { presentationAction: mixed, step: { artifactId: 'sample-step' } } };
    const before = structuredClone(result);
    recorder.observe({ type: 'tool_execution_end', ...tool, isError: false, result });
    await recorder.flush([]);
    expect(result).toEqual(before);
    expect(saved).toEqual([{ sessionId, truncated: false, events: [
      { ...completed, timestamp: expect.any(Number), presentation: glb },
    ] }]);
    expect(projectWorkerHistory(owner, saved[0])).toEqual(saved[0]);
  });

  it('projects stored and legacy receipts without rewriting them or granting STEP access', () => {
    const stored = history(mixed);
    const receipt = createPresentationToolReceipt({ ...tool, sessionId, result: { presentationAction: mixed } })!;
    const messages = [{ ...receipt, id: 'receipt', timestamp: 1 }];
    const before = structuredClone({ stored, messages });
    expect(projectWorkerHistory(owner, stored)).toEqual(history(glb));
    expect(projectWorkerHistory(owner, undefined, messages)).toEqual(history(glb));
    expect({ stored, messages }).toEqual(before);
    expect(JSON.stringify(receipt)).toContain('&step=sample-step');
    expect(projectWorkerHistory(owner, undefined, [{ ...messages[0]!, metadata: {} }])?.events).toEqual([]);
  });

  it('preserves previously valid compact viewer URLs without a STEP parameter', () => {
    const old = history({ ...glb, view: { ...glb.view, url: `${route}?project=diagram&build=build-2` } });
    expect(projectWorkerHistory(owner, old)).toEqual(old);
  });

  it('drops the preview on failed tools, mismatched sources, missing bindings or non-GLB results', () => {
    const { source, view } = mixed;
    for (const action of [
      ...[{ toolCallId: 'other' }, { toolName: 'other' }, { sessionId: 'other' }].map(change => (
        { ...mixed, source: { ...source, ...change } }
      )),
      ...[{ projectId: undefined }, { buildId: undefined }, { mediaType: 'model/step' }].map(change => (
        { ...mixed, view: { ...view, artifact: { ...view.artifact, ...change } } }
      )),
    ]) {
      expect(projectWorkerHistory(owner, history(action))?.events).toEqual([completed]);
    }
    const failed = { ...completed, state: 'failed' } as const;
    expect(projectWorkerHistory(owner, {
      sessionId, truncated: false, events: [{ ...failed, presentation: mixed }],
    })?.events).toEqual([failed]);
  });

  it.each([
    ...['project=diagram&', 'build=build-2&', 'artifact=model&', `session=${sessionId}&`].flatMap(pair => [
      mixed.view.url.replace(pair, ''), mixed.view.url.replace(pair, pair + pair),
      mixed.view.url.replace(pair, pair.replace(/=.+&/, '=other&')),
    ]),
    mixed.view.url.replace('/artist/', '/other/'), mixed.view.url.replace('/viewer?', '/download?'),
    `https://other.invalid${mixed.view.url}`, `${mixed.view.url}#fragment`,
    `${mixed.view.url}&step=sample-step`, `${mixed.view.url}&%73tep=other`, `${mixed.view.url}&token=other`,
    ...['', '..', '../other', 'a%2Fb', 'a%5Cb', 'a%26session%3Db', 'a:b', 'a b', 'a\tb', 'x'.repeat(129)]
      .map(step => `${url}&step=${step}`),
  ])('keeps the tool event but rejects an invalid viewer URL %s', invalid => {
    const stored = history({ ...mixed, view: { ...mixed.view, url: invalid } });
    expect(projectWorkerHistory(owner, stored)?.events).toEqual([completed]);
  });
});
