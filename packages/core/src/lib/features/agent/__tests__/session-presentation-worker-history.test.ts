// @vitest-environment node
import { describe, expect, it } from 'vitest';

import { createPresentationToolReceipt, type SessionPresentationAction } from '../presentation';
import { createWorkerHistoryRecorder, projectWorkerHistory, type WorkerHistory } from '../worker-history';

const sessionId = `acb-${'a'.repeat(32)}`;
const owner = { sessionId, runId: 'run-a', agentId: 'artist', agentType: 'assistant', userId: 'default' } as const;
const tool = { toolCallId: 'call-2', toolName: 'draw' };
const route = '/api/sandbox/apps/agents/artist/viewer';
const url = `${route}?project=diagram&build=build-2&artifact=photo&session=${sessionId}`;
const image = {
  version: '1.0', target: 'originos-conversation-sidebar', actionId: 'open-output', action: 'open',
  source: { ...tool, sessionId },
  view: {
    kind: 'artifact', viewId: 'viewer', title: '插图', url,
    artifact: { artifactId: 'photo', projectId: 'diagram', buildId: 'build-2', mediaType: 'image/png' },
  },
} as const;
const page = {
  ...image, view: { kind: 'page', viewId: 'report', title: '报告', url: `${route}?runId=run-a` },
} as const;
const completed = { type: 'tool', ...tool, state: 'completed', sequence: 1, timestamp: 1 } as const;

function history(presentation: SessionPresentationAction): WorkerHistory {
  return { sessionId, events: [{ ...completed, presentation }], truncated: false };
}

describe('ACB.6 Worker presentation receipts', () => {
  it('records the bound artifact without changing the tool result', async () => {
    const saved: WorkerHistory[] = [];
    const recorder = createWorkerHistoryRecorder(owner, async value => { saved.push(value); });
    const result = { details: { presentationAction: image, private: { artifactId: 'hidden' } } };
    const before = structuredClone(result);
    recorder.observe({ type: 'tool_execution_end', ...tool, isError: false, result });
    await recorder.flush([]);
    expect(result).toEqual(before);
    expect(saved).toEqual([{ sessionId, truncated: false, events: [
      { ...completed, timestamp: expect.any(Number), presentation: image },
    ] }]);
    expect(projectWorkerHistory(owner, saved[0])).toEqual(saved[0]);
  });

  it.each([
    { isError: true }, { details: { error: 'private failure' } }, { details: { success: false } }, { details: { exitCode: 2 } },
  ])('records a returned tool failure without publishing its content or page %j', async failure => {
    const saved: WorkerHistory[] = [];
    const recorder = createWorkerHistoryRecorder(owner, async value => { saved.push(value); });
    recorder.observe({ type: 'tool_execution_end', ...tool, isError: false, result: { ...failure, presentationAction: page } });
    await recorder.flush([]);
    expect(saved[0]?.events).toEqual([{ ...completed, state: 'failed', timestamp: expect.any(Number) }]);
  });

  it('projects a page for the authorized run from both live events and legacy receipts', async () => {
    const saved: WorkerHistory[] = [];
    const recorder = createWorkerHistoryRecorder(owner, async value => { saved.push(value); });
    const result = { presentationAction: page };
    recorder.observe({ type: 'tool_execution_end', ...tool, isError: false, result });
    await recorder.flush([]);
    expect(saved[0]?.events[0]).toEqual({ ...completed, timestamp: expect.any(Number), presentation: page });
    const stored = history(page);
    const receipt = createPresentationToolReceipt({ ...tool, sessionId, result })!;
    const messages = [{ ...receipt, id: 'receipt', timestamp: 1 }];
    const before = structuredClone({ stored, messages });
    expect(projectWorkerHistory(owner, stored)).toEqual(history(page));
    expect(projectWorkerHistory(owner, undefined, messages)).toEqual(history(page));
    expect(projectWorkerHistory({ ...owner, runId: 'other' }, stored)?.events).toEqual([completed]);
    expect(projectWorkerHistory({ ...owner, runId: undefined }, stored)?.events).toEqual([completed]);
    expect({ stored, messages }).toEqual(before);
    expect(projectWorkerHistory(owner, undefined, [{ ...messages[0]!, metadata: {} }])?.events).toEqual([]);
  });

  it.each(['', '?runId=run-a', `?session=${sessionId}`])('accepts its own page %s', query => {
    const stored = history({ ...page, view: { ...page.view, url: route + query } });
    expect(projectWorkerHistory(owner, stored)).toEqual(stored);
  });

  it.each(['?runId=other', '?runId=run-a&runId=run-a', '?session=other', '?token=secret', '#other', '/../viewer'])(
    'drops unauthorized page parameters %s', query => {
      const stored = history({ ...page, view: { ...page.view, url: route + query } });
      expect(projectWorkerHistory(owner, stored)?.events).toEqual([completed]);
    });

  it('preserves previously valid compact viewer URLs', () => {
    const old = history({ ...image, view: { ...image.view, url: `${route}?project=diagram&build=build-2` } });
    expect(projectWorkerHistory(owner, old)).toEqual(old);
  });

  it('drops the preview on failed tools, mismatched sources, missing bindings or invalid MIME', () => {
    const { source, view } = image;
    for (const action of [
      ...[{ toolCallId: 'other' }, { toolName: 'other' }, { sessionId: 'other' }].map(change => (
        { ...image, source: { ...source, ...change } }
      )),
      ...[{ projectId: undefined }, { buildId: undefined }, { mediaType: 'malformed' }].map(change => (
        { ...image, view: { ...view, artifact: { ...view.artifact, ...change } } }
      )),
    ]) {
      expect(projectWorkerHistory(owner, history(action))?.events).toEqual([completed]);
    }
    const failed = { ...completed, state: 'failed' } as const;
    expect(projectWorkerHistory(owner, {
      sessionId, truncated: false, events: [{ ...failed, presentation: image }],
    })?.events).toEqual([failed]);
  });

  it.each([
    ...['project=diagram', 'build=build-2', 'artifact=photo', `session=${sessionId}`].flatMap(pair => [
      url.replace(pair, `${pair}&${pair}`), url.replace(pair, pair.replace(/=.+/, '=other')),
    ]),
    url.replace('project=diagram&', ''), url.replace('build=build-2&', ''),
    url.replace('/artist/', '/other/'), url.replace('/viewer?', '/download?'),
    `https://other.invalid${url}`, `${url}#fragment`, `${url}&step=sample-step`, `${url}&%73tep=other`, `${url}&token=other`,
  ])('keeps the tool event but rejects an invalid viewer URL %s', invalid => {
    const stored = history({ ...image, view: { ...image.view, url: invalid } });
    expect(projectWorkerHistory(owner, stored)?.events).toEqual([completed]);
  });
});
