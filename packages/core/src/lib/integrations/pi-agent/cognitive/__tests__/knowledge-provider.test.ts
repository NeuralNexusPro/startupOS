import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'fs';
import path from 'path';
import { KnowledgeProvider } from '../knowledge-provider';
import { UnifiedOntology } from '../unified-ontology';

function turn(name: string, turnNumber: number) {
  return {
    userMessage: name, turnNumber, assistantMessage: '', assistantThinking: '', toolCalls: [],
    timestamp: Date.now(), outcome: { resolved: true, toolChainLength: 0 },
  };
}

function tmpDir(): string {
  return path.join(process.cwd(), '.test-tmp', `knowledge-provider-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`);
}

describe('KnowledgeProvider', () => {
  let agentDir: string;
  let provider: KnowledgeProvider;

  beforeEach(() => {
    agentDir = tmpDir();
    fs.mkdirSync(agentDir, { recursive: true });
    provider = new KnowledgeProvider(agentDir);
  });

  afterEach(() => {
    fs.rmSync(agentDir, { recursive: true, force: true });
  });

  it('keeps both sessions when a delayed candidate arrives after another writer', async () => {
    const other = new KnowledgeProvider(agentDir);
    const writable = provider.getOntology();
    await provider.sync_turn(turn('Alpha', 1));
    await other.sync_turn(turn('Bravo', 2));
    const reload = () => new KnowledgeProvider(agentDir).getOntology().entities.map(entity => entity.name);
    expect(reload()).toEqual(['Alpha', 'Bravo']);
    await provider.ingestCandidates([{ entities: [{ type: 'Concept', name: 'Alpha', attributes: {} }], facts: ['late'] }]);
    expect(reload()).toEqual(['Alpha', 'Bravo']);
    expect(provider.getOntology()).toBe(writable);
    writable.createEntity('Concept', 'Charlie');
    await provider.ingestCandidates([{ entities: [], facts: ['manual'] }]);
    expect(reload()).toEqual(['Alpha', 'Bravo', 'Charlie']);
    expect(new Set(writable.entities.map(item => item.id)).size).toBe(3);
    expect(await provider.system_prompt_block()).toContain('Bravo');
  });

  it('preserves writable edits and keeps the business ontology separate', async () => {
    const business = new UnifiedOntology({ id: 'business', projectId: 'project', name: 'Business' });
    business.createEntity('Concept', 'ReadOnly');
    const file = path.join(agentDir, 'knowledge', 'business-ontology.json');
    business.saveToFile(file);
    const writer = new KnowledgeProvider(agentDir);
    const local = writer.getOntology().createEntity('Concept', 'Local');
    await writer.sync_turn(turn('Alpha', 1));
    writer.getOntology().updateEntity(local.id, { source: 'edited' });
    await writer.ingestCandidates([{ entities: [], facts: ['new fact'] }]);
    const reloaded = new KnowledgeProvider(agentDir);
    expect(reloaded.getOntology().entities.map(e => e.name)).toEqual(['Local', 'Alpha']);
    expect(reloaded.getOntology().getEntity(local.id)?.attributes[0]?.value).toBe('edited');
    expect(reloaded.getBusinessOntology()?.entities[0]?.name).toBe('ReadOnly');
    expect(fs.readFileSync(file, 'utf8')).toBe(business.toJSON());
  });

  it('preserves both sides of a conflict with an unsaved writable view', async () => {
    const view = provider.getOntology();
    view.createEntity('Concept', 'Local');
    await new KnowledgeProvider(agentDir).sync_turn(turn('Bravo', 1));
    await expect(provider.sync_turn(turn('Alpha', 2))).rejects.toThrow('KNOWLEDGE_ONTOLOGY_CONFLICT');
    expect(view.entities.map(entity => entity.name)).toEqual(['Local']);
    expect(new KnowledgeProvider(agentDir).getOntology().entities.map(entity => entity.name)).toEqual(['Bravo']);
  });

  it.each(['{broken', '{}'])('does not replace a damaged ontology (%s) on either write path', async raw => {
    const file = path.join(agentDir, 'knowledge', 'ontology.json');
    fs.writeFileSync(file, raw);
    await expect(provider.sync_turn(turn('Alpha', 1))).rejects.toThrow();
    await expect(provider.ingestCandidates([{ entities: [], facts: ['late'] }])).rejects.toThrow();
    expect(fs.readFileSync(file, 'utf8')).toBe(raw);
  });

  it('ingests knowledge candidates into ontology and snapshot', async () => {
    await provider.ingestCandidates([
      {
        entities: [
          {
            name: 'Tesla Factory',
            type: 'Concept',
            attributes: { source: 'candidate', turn: 1 },
          },
        ],
        facts: ['Turn #1: read_file → Tesla Factory uses a three-shift schedule.'],
      },
    ]);

    const ontology = provider.getOntology();
    expect(ontology.entities.some((entity) => entity.name === 'Tesla Factory')).toBe(true);

    const snapshotPath = path.join(agentDir, 'Knowledge.md');
    expect(fs.existsSync(snapshotPath)).toBe(true);
    const snapshot = fs.readFileSync(snapshotPath, 'utf-8');
    expect(snapshot).toContain('Tesla Factory');
  });
});
