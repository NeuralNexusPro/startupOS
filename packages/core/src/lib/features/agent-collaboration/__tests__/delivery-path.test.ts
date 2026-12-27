// @vitest-environment node
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { describe, expect, it } from 'vitest';

import {
  buildAgentCollaborationExecutionPlan, checkSubmittedDelivery, getAgentCollaborationRunDirectory,
  getPublishedAgentCollaboration, isDeliveryArtifactPath, isPathCollection, matchDeliveryPath,
  prepareAgentCollaborationRun, publishAgentCollaboration, readAgentCollaborationRunBinding,
  saveAgentCollaboration, suggestArtifactDisplay, validateAgentCollaboration, type AgentCollaborationDefinition,
} from '..';
import * as editor from '../editor';

const agents = [{ id: 'writer', agentType: 'assistant' }] as const;
const ids = new Set(['writer']);
const caps = { supportsForEach: true };
const template = '文稿/第${index}章.md';

function flow(artifactPath: string): AgentCollaborationDefinition {
  const step = {
    agentId: 'writer', title: '写作', artifactName: '文稿', requiresHitl: false, notificationConnectorIds: [],
    criteria: [{ id: 'check', check: 'artifact_exists' as const, description: '文件存在' }],
  };
  return {
    id: 'book', version: 1, status: 'draft', name: '成书', goal: '分章', finalDeliverable: '书稿', createdAt: '', updatedAt: '',
    deliveries: [
      { ...step, id: 'split', artifactPath, dependsOn: [], externalInputs: ['底稿'], execution: { mode: 'once' } },
      { ...step, id: 'edit', dependsOn: ['split'], artifactPath: 'edited.md', execution: { mode: 'forEach', maxConcurrency: 2 } },
      { ...step, id: 'join', dependsOn: ['edit'], artifactPath: 'book.md' },
    ],
  };
}

describe('ACB8-T5 交付路径', () => {
  it('编辑器和服务端使用同一套按字面量匹配的路径规则', () => {
    expect(editor.isPathCollection).toBe(isPathCollection);
    expect(editor.matchDeliveryPath).toBe(matchDeliveryPath);
    expect(isPathCollection()).toBe(false);
    expect(isPathCollection('文稿/第10章.md')).toBe(false);
    expect(matchDeliveryPath('文稿/第10章.md', '文稿/第10章.md')).toBeUndefined();
    expect(suggestArtifactDisplay('文稿/第10章.md')).toBe('markdown');
    for (const [pattern, relative, index] of [
      [template, '文稿/第002章.md', '002'], [template, '文稿/第10章.md', '10'],
      ['${index}', '900719925474099312345', '900719925474099312345'],
      ['a+b/(草稿)/${index}.v2.md', 'a+b/(草稿)/0.v2.md', '0'],
      ['版本/${index}/详情.txt', '版本/0123/详情.txt', '0123'],
      ['models/device_${index}/', 'models/device_001/', '001'], ['models/device_002/', 'models/device_002/', '0'],
    ] as const) {
      expect(isPathCollection(pattern)).toBe(true);
      expect(isDeliveryArtifactPath(pattern)).toBe(false);
      expect(suggestArtifactDisplay(pattern)).toBe('default');
      expect(matchDeliveryPath(pattern, relative)).toBe(index);
    }
    for (const digits of ['', '+1', '-2', '1.5', '2/3', '８', '٣', '1e2', '3a', ' 4']) {
      expect(matchDeliveryPath(template, `文稿/第${digits}章.md`)).toBeUndefined();
    }
    for (const relative of ['文稿/第2章Xmd', '文稿/第2章.md.bak', '/文稿/第2章.md', '文稿/第2章.md/']) {
      expect(matchDeliveryPath(template, relative)).toBeUndefined();
    }
    for (const relative of ['models/device_002', 'models/device_002/a.md', 'models/x/device_002/']) {
      expect(matchDeliveryPath('models/device_${index}/', relative)).toBeUndefined();
      expect(matchDeliveryPath('models/device_002/', relative)).toBeUndefined();
    }
  });

  it.each([
    '${name}.md', '${index + 1}/', '${index}/${index}.md', '${index}${other}', '${index', '/${index}.md',
    'C:/${index}', '..//', 'a/../${index}', 'a/./${index}', 'a//${index}', 'bad\\${index}', 'a/ /',
    'a/\0${index}', 'out/*', 'out/*-${index}.md', 'out/?${index}', '.items/${index}', '.BATCH/', 'Evidence/a/',
    '../note.md', '/note.md', 'evidence/out.txt',
  ])('导入和发布检查拒绝非法路径 %j', artifactPath => {
    expect(isPathCollection(artifactPath)).toBe(false);
    expect(matchDeliveryPath(artifactPath, artifactPath.replace('${index}', '2'))).toBeUndefined();
    const draft = flow(artifactPath);
    expect(() => editor.parseCollaborationFlow(draft)).toThrow('路径');
    expect(validateAgentCollaboration(draft, ids, caps)).toContainEqual({
      path: 'deliveries[0].artifactPath', message: expect.any(String),
    });
  });

  it('只允许直接上游的单次交付，不给集合授予单个文件的预览或验收权限', async () => {
    for (const index of [1, 2]) {
      const draft = flow('list.json');
      draft.deliveries[index]!.artifactPath = template;
      expect(() => editor.parseCollaborationFlow(draft)).toThrow('直接上游');
      expect(validateAgentCollaboration(draft, ids, caps)[0]?.path).toBe(`deliveries[${index}].artifactPath`);
    }
    const draft = flow(template);
    await expect(checkSubmittedDelivery(draft.deliveries[0]!, tmpdir())).rejects.toThrow('路径无效');
    draft.deliveries[0]!.artifactDisplay = 'markdown';
    expect(() => editor.parseCollaborationFlow(draft)).toThrow('预览');
    expect(validateAgentCollaboration(draft, ids, caps)[0]?.path).toBe('deliveries[0].artifactDisplay');
    draft.deliveries[0]!.artifactDisplay = 'default';
    expect(validateAgentCollaboration(draft, ids, caps)).toEqual([]);
    draft.deliveries[1]!.execution = { mode: 'once' };
    expect(() => editor.parseCollaborationFlow(draft)).toThrow('直接上游');
  });

  it('未配置展示方式的路径流程也必须使用当前的冻结校验规则', () => {
    const published = flow(template);
    published.status = 'published';
    published.deliveries[2]!.artifactPath = 'evidence/readme.md';
    expect(() => buildAgentCollaborationExecutionPlan(published, agents, caps, 'inspect-frozen'))
      .toThrow('deliveries[2].artifactPath');
  });

  it.each([template, 'models/device_${index}/', 'models/device_002/'])('导入、发布、读取与冻结核对 %s', async artifactPath => {
    const root = await mkdtemp(path.join(tmpdir(), 'acb-path-'));
    try {
      const original = flow(artifactPath);
      const draft = { ...original, ...editor.parseCollaborationFlow(original) };
      await saveAgentCollaboration(flow('${unknown}/'), root);
      await expect(publishAgentCollaboration('book', root, ids, caps)).rejects.toThrow('deliveries[0].artifactPath');
      await saveAgentCollaboration(draft, root);
      await expect(publishAgentCollaboration('book', root, ids)).rejects.toThrow('暂不支持按需并发');
      const published = await publishAgentCollaboration('book', root, ids, caps);
      expect(published.deliveries).toStrictEqual(original.deliveries);
      const run = await prepareAgentCollaborationRun('book', 1, root, agents, caps);
      expect(run.plan.levels[0]?.[0]?.artifactPath).toBe(artifactPath);
      expect(await readAgentCollaborationRunBinding('book', run.runId, root)).toEqual(run);
      const binding = path.join(getAgentCollaborationRunDirectory('book', run.runId, root), 'binding.json');
      const raw = await readFile(binding, 'utf8');
      await writeFile(binding, raw.replace(artifactPath, 'other/'));
      await expect(readAgentCollaborationRunBinding('book', run.runId, root)).rejects.toThrow('不一致');
      const snapshot = path.join(root, 'agent-collaborations', 'book', 'versions', 'v1.json');
      published.deliveries[0]!.artifactPath = '../${index}';
      await writeFile(snapshot, JSON.stringify(published));
      await writeFile(binding, raw.replace(artifactPath, '../${index}'));
      await expect(getPublishedAgentCollaboration('book', 1, root)).rejects.toThrow('artifactPath');
      await expect(readAgentCollaborationRunBinding('book', run.runId, root)).rejects.toThrow('artifactPath');
      expect(() => buildAgentCollaborationExecutionPlan(published, agents, caps, 'inspect-frozen')).toThrow('artifactPath');
    } finally { await rm(root, { recursive: true, force: true }); }
  });
});
