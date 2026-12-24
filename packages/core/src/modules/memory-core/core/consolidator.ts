/**
 * Memory Consolidator — 窗体关闭时的主动记忆整理。
 *
 * Phase 1: LLM 分析近期对话 → 输出 block 级更新指令
 * Phase 2: 解析指令，通过 Memory CRUD 更新 block → save()
 */

import path from 'node:path';
import { createHash } from 'node:crypto';
import { Memory } from './memory';
import { HistoryStore, type RecallEntry } from '../recall/history-store';
import { ArchivalMemory } from '../archival/archival-memory';
import { ingestReflectionToArchival } from '../archival/pattern-ingest';
import type { BankInput, CognitionBank, CognitionKind, EvidenceRef } from '../bank';
import type { Model } from '@originos/pi-agent-adapter/ai';
import { formatCommunicationSource, type CommunicationSource } from '../../../lib/shared/cognitive';

type ConsolidationModel = Model<'anthropic-messages' | 'openai-completions' | 'google' | 'azure-openai-responses'>;
const MIN_REFLECT_TURNS = 5;
export const RECENT_TURN_LIMIT = 50;

export interface MemoryConsolidatorDeps {
  createAutoModel(): ConsolidationModel;
}

export interface ConsolidationResult {
  consolidated: boolean;
  changes: string[];
  reason?: string;
  stableMemory: string[];
  stableMemoryEvidence: Array<{ content: string; source?: CommunicationSource; turnNumber: number; timestamp: number }>;
  patterns: string[];
  knowledgeCandidates: Array<{
    entities: Array<{ name: string; type: string; attributes: Record<string, unknown> }>;
    facts: string[];
  }>;
}

interface ConsolidationInstruction {
  action: 'ADD' | 'UPDATE';
  label: string;
  content: string;
  sourceKeys: string[];
}

export interface CognitionRouting {
  userBank: CognitionBank | null;
  ownerBank: CognitionBank | null;
}

interface EvidenceBatch {
  user: BankInput[];
  owner: BankInput[];
}

export interface PreparedConsolidation extends EvidenceBatch {
  result: ConsolidationResult;
  candidateTimes: number[];
}

/** Local turn numbers restart on restore. Match old hashes only at the original observed time. */
export function turnEvidence(
  turn: Pick<RecallEntry, 'source' | 'turnNumber' | 'timestamp'>,
  sessionId: string,
  key: string,
  source: EvidenceRef['source'],
  excerpt: string,
  legacyKey = key,
): Pick<BankInput, 'evidence' | 'legacyEvidenceId'> {
  const sourceId = turn.source?.sessionId ?? sessionId;
  const observedAt = turn.source?.observedAt ?? new Date(turn.timestamp).toISOString();
  const idFor = (identity: string | number, suffix: string) =>
    createHash('sha256').update(`${sourceId}\0${identity}\0${suffix}`).digest('hex');
  const id = idFor(turn.source?.messageId || `${turn.turnNumber}@${turn.timestamp}`, key);
  const legacyEvidenceId = idFor(turn.source?.messageId ?? turn.turnNumber, legacyKey);
  return {
    evidence: { id, source, sourceId, excerpt, observedAt, communicationSource: turn.source },
    legacyEvidenceId: legacyEvidenceId === id ? undefined : legacyEvidenceId,
  };
}

export class MemoryConsolidator {
  private history: HistoryStore;
  constructor(
    private readonly agentDir: string,
    private readonly sessionId: string = 'default',
    private readonly deps?: MemoryConsolidatorDeps,
    private readonly cognition?: CognitionRouting,
  ) {
    this.history = new HistoryStore(path.join(agentDir, 'memory', 'history'), sessionId);
  }

  async consolidate(): Promise<ConsolidationResult> {
    const batch = await this.prepare();
    this.cognition?.userBank?.retainMany(batch.user);
    this.cognition?.ownerBank?.retainMany(batch.owner);
    return batch.result;
  }

  /** No bank snapshots here. The caller commits each bank synchronously after analysis. */
  async prepare(increment?: { turns: RecallEntry[]; context: RecallEntry[] }): Promise<PreparedConsolidation> {
    const turns = increment?.turns ?? this.history.readAll().slice(-RECENT_TURN_LIMIT);
    const batch: EvidenceBatch = { user: [], owner: [] };
    const stableTurns = turns.filter((turn) => this.looksLikeStableMemory(turn.userMessage.trim()));
    const stableMemoryEvidence = (increment ? stableTurns : stableTurns.slice(-10)).map((turn) => ({
      content: turn.userMessage.trim(), source: turn.source, turnNumber: turn.turnNumber, timestamp: turn.timestamp,
    }));
    const result: ConsolidationResult = {
      consolidated: false,
      changes: [],
      stableMemory: stableMemoryEvidence.map((item) => item.content),
      stableMemoryEvidence,
      patterns: [],
      knowledgeCandidates: [],
    };

    const recent = turns.slice(-RECENT_TURN_LIMIT);
    const context = increment && recent.length < RECENT_TURN_LIMIT
      ? increment.context.slice(recent.length - RECENT_TURN_LIMIT)
      : [];
    const reflect = recent.length + context.length >= MIN_REFLECT_TURNS;
    if (!reflect && !increment) {
      return { ...batch, result: { ...result, reason: 'too few turns' }, candidateTimes: [] };
    }

    // Incremental turns won't be replayed when the next session reaches the model threshold.
    const instructions = reflect ? await this.analyzeRecentHistory(recent, context, !!increment) : [];
    const candidates = this.extractKnowledgeCandidates(turns);
    result.knowledgeCandidates = candidates.map(({ turn: _turn, ...candidate }) => candidate);
    result.patterns = await this.ingestReflections(turns.filter((turn) => this.shouldCreateReflection(turn)));
    result.changes = this.applyInstructions(instructions, recent, batch, !!increment);
    result.changes.push(...this.collectOwnerEvidence(turns, candidates, batch.owner), ...result.patterns);
    result.consolidated = result.changes.length > 0;
    if (!result.consolidated) result.reason = reflect ? 'no instructions' : 'too few turns';
    return { ...batch, result, candidateTimes: candidates.map(({ turn }) => turn.timestamp) };
  }

  private async analyzeRecentHistory(
    turns: RecallEntry[],
    context: RecallEntry[],
    incremental: boolean,
  ): Promise<ConsolidationInstruction[]> {
    if (!this.deps) return [];
    const existingMemory = new Memory(this.agentDir).compile({ format: 'xml' });
    const background = context.map((entry, index) =>
      `[C${index + 1}] Source ${formatCommunicationSource(entry.source)}\nUser: ${entry.userMessage}\nAssistant: ${entry.assistantMessage ?? ''}`
    ).join('\n\n');
    const conversation = turns
      .map(
        (e, index) =>
          `[S${index + 1}] Source ${formatCommunicationSource(e.source)}\nTurn #${e.turnNumber}:\nUser: ${e.userMessage}\nAssistant: ${e.assistantMessage ?? ''}`,
      )
      .join('\n\n');

    const prompt = `Analyze the following conversation and output block-level update instructions for the Memory blocks.

Current Memory Blocks:
${existingMemory}

${incremental ? `Read-only context. Never cite C labels or extract facts from these turns:\n${background}\n\n` : ''}Conversation History (last ${turns.length} turns):
${conversation}

Output format (one per line, specify block label and supporting source labels):
- [UPDATE:human@S1] new user fact
- [UPDATE:persona@S2] agent self-awareness adjustment
- [UPDATE:project@S1,S3] project state/decision
- [UPDATE:scratchpad@S2] temporary note
- [ADD:scratchpad@S1] new temporary content
- [SKIP] if no update needed

Rules:
- Only record concrete, non-derivable facts
- Deduplicate: do not repeat what's already in blocks
- Keep entries atomic and specific
- Cite only source labels shown in the conversation
- [SKIP] if all important info is already covered

Respond in the same language as the conversation (Chinese if conversation is in Chinese).`;

    try {
      const model = this.deps.createAutoModel();
      const { complete } = await import('@originos/pi-agent-adapter/ai');
      const result = await complete(model, {
        messages: [{ role: 'user', content: prompt, timestamp: Date.now() }],
      });
      const text = extractText(result.content);
      return this.parseInstructions(text);
    } catch {
      console.warn('[Consolidator] LLM analysis failed');
      return [];
    }
  }

  private parseInstructions(text: string): ConsolidationInstruction[] {
    const instructions: ConsolidationInstruction[] = [];
    const lines = text.split('\n');

    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed || trimmed === '[SKIP]') continue;

      const match = trimmed.match(/^[-*]?\s*\[(ADD|UPDATE):([a-z]+)(?:@([^\]]+))?\]\s+(.+)$/);
      if (!match) continue;

      const action = match[1] as 'ADD' | 'UPDATE';
      const label = match[2]!;
      const sourceKeys = (match[3] ?? '').split(',').map((key) => key.trim()).filter(Boolean);
      const content = match[4]!;

      // temporal is readOnly, skip
      if (label === 'temporal') continue;

      instructions.push({ action, label, content, sourceKeys });
    }

    return instructions;
  }

  private applyInstructions(
    instructions: ConsolidationInstruction[],
    turns: RecallEntry[],
    batch: EvidenceBatch,
    incremental: boolean,
  ): string[] {
    const changes: string[] = [];
    // Reopen only after model/embedding awaits. appendBlock persists each successful change.
    let memory: Memory | undefined;
    for (const inst of instructions) {
      const sources = inst.sourceKeys.map((key) => {
        const match = key.match(/^S(\d+)$/);
        return match ? turns[Number(match[1]) - 1] : undefined;
      });
      const valid = sources.length > 0 && sources.every((turn) => !!turn);
      if (incremental && !valid) continue;
      if (valid && this.routeInstruction(inst, sources, batch)) {
        changes.push(`[COGNITION:${inst.label}] ${inst.content.slice(0, 80)}...`);
        continue;
      }
      memory ??= new Memory(this.agentDir);
      const block = memory.getBlock(inst.label);
      if (!block || (incremental && block.value.split('\n').includes(inst.content))) continue;
      try {
        memory.appendBlock(inst.label, inst.content);
        changes.push(`[${inst.action}:${inst.label}] ${inst.content.slice(0, 80)}...`);
      } catch {
        console.warn('[Consolidator] Block update failed');
      }
    }
    return changes;
  }

  private routeInstruction(
    instruction: ConsolidationInstruction,
    sources: Array<RecallEntry | undefined>,
    batch: EvidenceBatch,
  ): boolean {
    const target = instruction.label === 'human' && this.cognition?.userBank
      ? batch.user
      : instruction.label === 'project' && this.cognition?.ownerBank
        ? batch.owner
        : null;
    if (!target) return false;
    const kind: CognitionKind = instruction.label === 'human' ? 'observation' : 'world_fact';
    for (const turn of sources) {
      if (!turn) continue;
      target.push({
        kind,
        content: instruction.content,
        ...turnEvidence(turn, this.sessionId, `instruction:${instruction.label}:${instruction.content}`, 'conversation', instruction.content),
        tags: [instruction.label === 'human' ? 'user-profile' : 'project-memory'],
      });
    }
    return true;
  }

  private collectOwnerEvidence(
    turns: RecallEntry[],
    candidates: Array<ConsolidationResult['knowledgeCandidates'][number] & { turn: RecallEntry }>,
    target: BankInput[],
  ): string[] {
    if (!this.cognition?.ownerBank) return [];
    const changes: string[] = [];
    for (const [candidateIndex, candidate] of candidates.entries()) {
      for (const fact of candidate.facts) {
        target.push({
          kind: 'world_fact',
          content: fact,
          ...turnEvidence(candidate.turn, this.sessionId, `fact:${fact}`, 'conversation', fact, `fact:${candidateIndex}:${fact}`),
          tags: ['knowledge-candidate'],
        });
        changes.push(`[COGNITION:world_fact] ${fact.slice(0, 80)}...`);
      }
    }
    for (const turn of turns) {
      for (const [toolIndex, toolCall] of (turn.toolCalls ?? []).entries()) {
        target.push({
          kind: 'experience',
          content: `${toolCall.name}: ${toolCall.success ? 'success' : 'failure'} — ${toolCall.result.slice(0, 500)}`,
          ...turnEvidence(turn, this.sessionId,
            `turn:${turn.turnNumber}:tool:${toolIndex}:${toolCall.name}`,
            'tool',
            toolCall.result.slice(0, 4096),
          ),
          tags: [toolCall.success ? 'tool-success' : 'tool-failure', toolCall.name],
        });
        changes.push(`[COGNITION:experience] ${toolCall.name} turn=${turn.turnNumber}`);
      }
    }
    return changes;
  }

  private looksLikeStableMemory(message: string): boolean {
    if (!message) return false;
    const stableSignals = [
      '我喜欢',
      '我习惯',
      '请一直',
      '默认用',
      '偏好',
      '长期',
      '以后都',
      '不要再',
      '务必',
    ];
    return stableSignals.some((signal) => message.includes(signal));
  }

  private shouldCreateReflection(turn: RecallEntry): boolean {
    if (!turn.toolCalls || turn.toolCalls.length === 0) {
      return false;
    }
    return turn.toolCalls.some((toolCall) => !toolCall.success);
  }

  private async ingestReflections(turns: RecallEntry[]): Promise<string[]> {
    const changes: string[] = [];

    if (turns.length === 0) return changes;
    const archival = new ArchivalMemory(this.agentDir);
    for (const turn of turns) {
      const failedCalls = (turn.toolCalls ?? []).filter((toolCall) => !toolCall.success);
      if (failedCalls.length === 0) {
        continue;
      }

      const { evidence } = turnEvidence(turn, this.sessionId, `reflection:${turn.turnNumber}`, 'tool', '');
      await ingestReflectionToArchival(archival, {
        scene: turn.userMessage,
        toolChain: (turn.toolCalls ?? []).map((toolCall) => toolCall.name),
        failureReason: failedCalls.map((toolCall) => `${toolCall.name}: ${toolCall.result}`).join('; '),
        lesson: '该工具链在当前场景下未稳定收敛，不应直接重复。',
        tryNextTime: '保留最近失败原因，优先尝试替代路径或请求补充信息。',
      }, `arch-reflection-${evidence.id}`);
      changes.push(`[REFLECTION] ${turn.userMessage.slice(0, 80)}${turn.userMessage.length > 80 ? '...' : ''}`);
    }

    return changes;
  }

  private extractKnowledgeCandidates(turns: RecallEntry[]): Array<{
    entities: Array<{ name: string; type: string; attributes: Record<string, unknown> }>;
    facts: string[];
    turn: RecallEntry;
  }> {
    return turns
      .map((turn) => {
        const entities: Array<{ name: string; type: string; attributes: Record<string, unknown> }> = [];
        const facts: string[] = [];

        const entityRegex = /\b([A-Z][a-z]+(?:\s+[A-Z][a-z]+)*)\b/g;
        let match: RegExpExecArray | null;
        while ((match = entityRegex.exec(turn.userMessage)) !== null) {
          if (match[1] && !entities.some((entity) => entity.name === match![1]) && match[1].length > 2) {
            entities.push({
              name: match[1],
              type: 'Concept',
              attributes: { source: 'consolidator', turn: turn.turnNumber },
            });
          }
        }

        if (turn.assistantMessage && turn.assistantMessage.length > 20 && turn.assistantMessage.length < 500) {
          facts.push(`Turn #${turn.turnNumber}: ${turn.assistantMessage.slice(0, 200)}`);
        }

        for (const toolCall of turn.toolCalls ?? []) {
          if (toolCall.success && toolCall.result.length > 30 && toolCall.result.length < 500) {
            facts.push(`Turn #${turn.turnNumber}: ${toolCall.name} → ${toolCall.result.slice(0, 200)}`);
          }
        }

        return { entities, facts, turn };
      })
      .filter((candidate) => candidate.entities.length > 0 || candidate.facts.length > 0);
  }
}

function extractText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content.flatMap((item) => {
      if (!item || typeof item !== 'object') return [];
      const block = item as { type?: unknown; text?: unknown };
      return block.type === 'text' && typeof block.text === 'string' ? [block.text] : [];
    }).join(' ');
  }
  return '';
}
