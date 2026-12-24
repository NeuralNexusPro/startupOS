/**
 * MemoryProvider — CognitiveProvider 实现。
 *
 * Story M.6: 接入现有 CognitiveManager，
 * 提供 prefetch / sync_turn / system_prompt_block 方法。
 */

import { formatCommunicationSource, type CognitiveProvider, type TurnCognitiveData } from '../../../lib/shared/cognitive';
import fs from 'node:fs';
import path from 'node:path';
import type { RecallEntry } from '../recall/history-store';
import { MemoryCore } from '../core/memory-core';
import {
  MemoryConsolidator, RECENT_TURN_LIMIT, turnEvidence,
  type ConsolidationResult, type MemoryConsolidatorDeps, type PreparedConsolidation,
} from '../core/consolidator';
import { CognitionCandidateRouter, MentalModelStore, ObservationEngine } from '../bank';
import type { BankInput, CognitionCandidateConsumers, ObservationContext } from '../bank';

export interface MemoryQueryResult {
  recent_history: string[];
  stable_memory: string[];
  pattern: string[];
  reflection: string[];
  knowledge_candidate: string[];
}

import type { KnowledgeCandidateBatch } from '../../../lib/shared/cognitive/cognition-types';
export type { KnowledgeCandidateBatch } from '../../../lib/shared/cognitive/cognition-types';

interface PersistedKnowledgeCandidate extends KnowledgeCandidateBatch {
  savedAt: number;
  observedAt?: number;
}

interface PendingConsolidation {
  through: RecallEntry;
  batch: PreparedConsolidation;
  knowledgeSent: boolean;
}

export interface MemoryCognitionRouting {
  context: ObservationContext;
  consumers: CognitionCandidateConsumers;
}

export class MemoryProvider implements CognitiveProvider {
  readonly name = 'memory';

  private core: MemoryCore;
  private consolidator: MemoryConsolidator;
  private agentDir: string;
  private sessionId: string;
  private lastConsolidation: ConsolidationResult | null = null;
  private knowledgeCandidatesPath: string;
  private knowledgeConsumer?: { ingestCandidates(candidates: KnowledgeCandidateBatch[]): Promise<void> };
  private mentalModels = new MentalModelStore();
  private readonly pending: RecallEntry[] = [];
  private readonly recorded = new Set<string>();
  private endQueue: Promise<void> = Promise.resolve();
  private retry?: PendingConsolidation;

  /**
   * 构造 MemoryProvider。
   * 优先复用外部传入的 MemoryCore 实例（避免与 tool 侧创建重复实例）。
   * 如未传入，则自行创建。
   */
  constructor(
    coreOrAgentDir: MemoryCore | string,
    sessionId: string = 'default',
    knowledgeConsumer?: { ingestCandidates(candidates: KnowledgeCandidateBatch[]): Promise<void> },
    private readonly cognitionRouting?: MemoryCognitionRouting,
    consolidatorDeps?: MemoryConsolidatorDeps,
  ) {
    this.sessionId = sessionId;
    this.knowledgeConsumer = knowledgeConsumer;
    if (coreOrAgentDir instanceof MemoryCore) {
      this.core = coreOrAgentDir;
      this.agentDir = this.core.agentDir;
    } else {
      this.agentDir = coreOrAgentDir;
      this.core = new MemoryCore(coreOrAgentDir, sessionId);
    }
    this.consolidator = new MemoryConsolidator(this.agentDir, this.sessionId, consolidatorDeps, {
      userBank: this.core.userCognition,
      ownerBank: this.core.ownerCognition,
    });
    this.knowledgeCandidatesPath = path.join(this.agentDir, 'knowledge', 'candidates.json');
  }

  async prefetch(query: string): Promise<string | null> {
    const sections = await this.queryMemory(query);
    const parts: string[] = [];

    if (sections.pattern.length > 0 || sections.reflection.length > 0) {
      parts.push('## Archival Memory (Semantic)\n');
      for (const item of [...sections.pattern, ...sections.reflection]) {
        parts.push(`- ${item}`);
      }
    }

    if (sections.recent_history.length > 0) {
      parts.push(`## Recall Memory (Conversation History)\n\n${sections.recent_history.map((item) => `- ${item}`).join('\n')}`);
    }

    if (sections.stable_memory.length > 0) {
      parts.push(`## Stable Memory\n\n${sections.stable_memory.map((item) => `- ${item}`).join('\n')}`);
    }

    if (sections.knowledge_candidate.length > 0) {
      parts.push(`## Knowledge Candidates\n\n${sections.knowledge_candidate.map((item) => `- ${item}`).join('\n')}`);
    }

    return parts.length > 0 ? parts.join('\n\n') : null;
  }

  async sync_turn(data: TurnCognitiveData): Promise<void> {
    const identity = JSON.stringify([
      data.source?.sessionId || this.sessionId, data.source?.messageId || data.timestamp, data.turnNumber,
    ]);
    if (this.recorded.has(identity)) return;
    const entry = this.core.recall.recordTurn({
      turnNumber: data.turnNumber,
      userMessage: data.userMessage,
      assistantMessage: data.assistantMessage,
      toolCalls: data.toolCalls,
      timestamp: data.timestamp,
      source: data.source,
    });
    this.recorded.add(identity);
    this.pending.push(entry);
  }

  async system_prompt_block(): Promise<string> {
    const sections: string[] = [];
    if (this.core.userCognition) {
      const profile = this.mentalModels.read(this.core.userCognition, 'user-profile');
      if (profile?.data.content) sections.push(`<global_user_profile readonly="true">\n${profile.data.content}\n</global_user_profile>`);
    }
    if (this.core.ownerCognition) {
      const world = this.mentalModels.read(this.core.ownerCognition, 'world-model');
      if (world?.data.content) sections.push(`<owner_world_model readonly="true">\n${world.data.content}\n</owner_world_model>`);
    }
    sections.push(this.core.memory.compile({ format: 'xml' }));
    return sections.join('\n\n');
  }

  /** 仅在宿主确认释放后裁剪历史。待整理回合由 pending 独立持有。 */
  releaseHistoryForMaintenance(): void {
    this.core.recall.retainRecent(RECENT_TURN_LIMIT);
  }

  on_session_end(_messages: unknown[], options?: { incremental?: boolean }): Promise<ConsolidationResult | null> {
    const through = this.pending.at(-1);
    const incremental = options?.incremental === true;
    if (incremental && !through) return Promise.resolve(null);

    // Capture the boundary before queuing. Only a successful batch acknowledges its own prefix.
    const work = this.endQueue.then(async () => {
      if (incremental && through) return this.flushThrough(through);
      const result = await this.consolidator.consolidate();
      await this.commit(result);
      if (through) this.pending.splice(0, this.pending.indexOf(through) + 1);
      this.retry = undefined;
      return this.lastConsolidation;
    });
    this.endQueue = work.then(() => undefined, () => undefined);
    return work;
  }

  private async flushThrough(through: RecallEntry): Promise<ConsolidationResult | null> {
    const end = this.pending.indexOf(through);
    if (end < 0) return null;
    if (!this.retry) {
      const turns = this.pending.slice(0, end + 1);
      const context = this.core.recall.recentBefore(turns[0]!, RECENT_TURN_LIMIT - turns.length);
      const batch = await this.consolidator.prepare({ turns, context });
      this.retry = { through, batch, knowledgeSent: false };
    }
    const current = this.retry;
    await this.commit(current.batch.result, current);
    this.pending.splice(0, this.pending.indexOf(current.through) + 1);
    this.retry = undefined;
    return current.through === through ? this.lastConsolidation : this.flushThrough(through);
  }

  private async commit(result: ConsolidationResult, increment?: PendingConsolidation): Promise<void> {
    if (result.knowledgeCandidates.length > 0 && !increment?.knowledgeSent) {
      this.persistKnowledgeCandidates(result.knowledgeCandidates, increment?.batch.candidateTimes);
      await this.knowledgeConsumer?.ingestCandidates(result.knowledgeCandidates);
      if (increment) increment.knowledgeSent = true;
    }

    const userBank = this.core.userCognition;
    const ownerBank = this.core.ownerCognition;
    const policy = this.cognitionRouting?.context.policy;
    const preferences = policy ? this.preferenceInputs(result.stableMemoryEvidence) : [];
    const observations = [...(increment?.batch.user ?? []), ...preferences];
    if (userBank && observations.length > 0) {
      const engine = new ObservationEngine();
      userBank.retainMany(observations, {
        promote: (record, input) => !!policy && input.evidence.source === 'user_confirmation'
          && engine.shouldPromote(record, policy),
        onCommit: (records) => this.mentalModels.refreshUserProfile(userBank, records),
      });
    } else if (userBank && !increment) {
      this.mentalModels.refreshUserProfile(userBank);
    }
    if (ownerBank && (!increment || increment.batch.owner.length)) {
      const records = increment
        ? ownerBank.retainMany(increment.batch.owner, {
            onCommit: (all) => this.mentalModels.refreshWorldModel(ownerBank, all),
          })
        : ownerBank.list();
      if (!increment) this.mentalModels.refreshWorldModel(ownerBank, records);
      if (this.cognitionRouting) {
        await new CognitionCandidateRouter(this.cognitionRouting.consumers)
          .route([...new Set(records)], this.cognitionRouting.context);
      }
    }
    const materialized = result.consolidated || result.knowledgeCandidates.length > 0
      || result.stableMemory.length > 0 || result.patterns.length > 0;
    this.lastConsolidation = materialized ? result : null;
  }

  private preferenceInputs(memories: ConsolidationResult['stableMemoryEvidence']): BankInput[] {
    return memories.map((memory) => ({
      kind: 'observation',
      content: memory.content,
      confidence: 0.9,
      tags: ['user-profile', 'explicit-preference'],
      ...turnEvidence(memory, this.sessionId, `user-preference\0${memory.content}`, 'user_confirmation', memory.content),
    }));
  }

  getLastConsolidation(): ConsolidationResult | null {
    return this.lastConsolidation;
  }

  async queryMemory(query: string): Promise<MemoryQueryResult> {
    const [archivalResults, recallResults] = await Promise.all([
      this.core.archival.search(query, { limit: 5 }),
      this.core.recall.searchSemantic(query, 5),
    ]);

    const stable_memory = this.lastConsolidation
      ? this.lastConsolidation.stableMemory.filter((item) => item.includes(query))
      : [];
    const persistedCandidates = this.readPersistedKnowledgeCandidates();
    const activeKnowledgeCandidates = this.lastConsolidation?.knowledgeCandidates ?? persistedCandidates;
    const knowledge_candidate = activeKnowledgeCandidates
      ? activeKnowledgeCandidates
          .flatMap((candidate) => [
            ...candidate.entities.map((entity) => `Entity: ${entity.name} (${entity.type})`),
            ...candidate.facts,
          ])
          .filter((item) => item.includes(query))
      : [];

    const archivalTexts = archivalResults.map((result) => result.text);
    const pattern = archivalTexts.filter((item) => item.includes('[POSITIVE]'));
    const reflection = archivalTexts.filter((item) => item.includes('失败场景:') || item.includes('[NEGATIVE]'));

    return {
      recent_history: recallResults.map((result) => `Source ${formatCommunicationSource(result.source)}\nTurn #${result.turnNumber} [${result.score.toFixed(2)}]: ${result.summary}`),
      stable_memory,
      pattern,
      reflection,
      knowledge_candidate,
    };
  }

  private persistKnowledgeCandidates(candidates: KnowledgeCandidateBatch[], times?: number[]): void {
    let persisted: PersistedKnowledgeCandidate[] = candidates.map((candidate, index) => ({
      ...candidate, savedAt: Date.now(), observedAt: times?.[index],
    }));
    if (times) {
      // A late batch must not evict newer candidates from the bounded cache.
      const key = (item: KnowledgeCandidateBatch) => JSON.stringify([item.entities, item.facts]);
      const time = (item: PersistedKnowledgeCandidate) => item.observedAt ?? item.savedAt;
      const merged = [...this.readPersistedKnowledgeCandidates(), ...persisted].sort((a, b) => time(a) - time(b));
      const unique = new Map<string, PersistedKnowledgeCandidate>();
      for (const item of merged) {
        const id = key(item);
        unique.delete(id);
        unique.set(id, item);
      }
      persisted = [...unique.values()].slice(-RECENT_TURN_LIMIT);
    }
    fs.mkdirSync(path.dirname(this.knowledgeCandidatesPath), { recursive: true });
    fs.writeFileSync(this.knowledgeCandidatesPath, JSON.stringify(persisted, null, 2), 'utf-8');
  }

  private readPersistedKnowledgeCandidates(): PersistedKnowledgeCandidate[] {
    if (!fs.existsSync(this.knowledgeCandidatesPath)) {
      return [];
    }

    try {
      const raw = fs.readFileSync(this.knowledgeCandidatesPath, 'utf-8');
      const parsed = JSON.parse(raw) as PersistedKnowledgeCandidate[];
      return Array.isArray(parsed) ? parsed : [];
    } catch {
      return [];
    }
  }

  get coreMemory() { return this.core.memory; }
  get archivalMemory() { return this.core.archival; }
  get recallMemory() { return this.core.recall; }
  get coreTools() { return this.core.coreTools; }
  get archivalTools() { return this.core.archivalTools; }
}
