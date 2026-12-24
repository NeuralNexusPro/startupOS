/**
 * Archival Memory — 长期语义记忆存储。
 *
 * Story M.3: ONNX embedding + HNSW 向量索引 + 持久化。
 *
 * 流程: insert → 内容编码 → HNSW 插入 → 持久化
 *       search → 查询编码 → HNSW 搜索 → RRF 融合 → MMR 去重 → 返回
 */

import fs from 'node:fs';
import path from 'node:path';
import { cosineSimilarity, embeddingEngine } from './embedding';
import { HNSWIndex } from './hnsw-index';

// ============================================================================
// Types
// ============================================================================

export interface ArchivalEntry {
  id: string;
  text: string;
  tags: string[];
  createdAt: number;
  embedding?: Int8Array; // Int8 quantized
}

export interface ArchivalSearchResult {
  id: string;
  text: string;
  score: number;
  tags: string[];
  createdAt: number;
}

export interface SearchOptions {
  limit?: number;
  minScore?: number;
  tags?: string[];
  diversity?: number;
}

// ============================================================================
// ArchivalMemory
// ============================================================================

export class ArchivalMemory {
  private entries: ArchivalEntry[] = [];
  private hnswIndex: HNSWIndex;
  private storePath: string;
  private entriesFile: string;
  private indexFile: string;
  private indexReady = false;
  private entriesVersion?: string;
  private indexBuildPromise: Promise<void> | null = null;

  constructor(agentDir: string) {
    this.storePath = path.join(agentDir, 'archival');
    this.entriesFile = path.join(this.storePath, 'entries.jsonl');
    this.indexFile = path.join(this.storePath, 'hnsw-index.bin');
    this.hnswIndex = new HNSWIndex({ m: 16, efConstruction: 200 });
    this.ensureStoreDir();
    this.loadFromDisk();
    this.entriesVersion = this.readVersion();
  }

  private readVersion(): string | undefined {
    const stat = fs.statSync(this.entriesFile, { bigint: true, throwIfNoEntry: false });
    return stat && `${stat.ino}:${stat.mtimeNs}:${stat.size}`;
  }

  /** An embedding may finish after a reopened window has already changed the archive. */
  private refreshIfChanged(): boolean {
    const version = this.readVersion();
    if (this.entriesVersion === version) return false;
    this.entries = [];
    this.hnswIndex = new HNSWIndex({ m: 16, efConstruction: 200 });
    this.indexReady = false;
    this.loadFromDisk();
    this.entriesVersion = version;
    return true;
  }

  /** 写入一条新记忆 */
  async insert(text: string, tags?: string[], entryId?: string): Promise<string> {
    const id = entryId ?? `arch-${Date.now()}-${Math.random().toString(36).substring(2, 8)}`;
    const embedding = await embeddingEngine.encode(text);
    this.refreshIfChanged();
    if (entryId && this.getEntryById(entryId)) return entryId;

    const entry: ArchivalEntry = {
      id,
      text,
      tags: tags ?? [],
      createdAt: Date.now(),
      embedding: this.quantize(embedding),
    };

    this.entries.push(entry);
    this.hnswIndex.insert(id, embedding);
    await this.persist();

    return id;
  }

  /** 语义搜索 */
  async search(query: string, options?: SearchOptions): Promise<ArchivalSearchResult[]> {
    await this.ensureIndexReady();

    const { limit = 10, minScore = 0.1, tags, diversity = 0.7 } = options ?? {};

    const queryEmbedding = await embeddingEngine.encode(query);
    const candidates = this.hnswIndex.search(queryEmbedding, limit * 3);

    // 按标签过滤
    let filtered = candidates;
    if (tags && tags.length > 0) {
      filtered = candidates.filter((c) => {
        const entry = this.getEntryById(c.id);
        return entry && entry.tags.some((t) => tags.includes(t));
      });
    }

    // 余弦相似度 RRF 融合
    const scored = filtered.map((c) => {
      const entry = this.getEntryById(c.id)!;
      const entryEmbedding = this.dequantize(entry.embedding!);
      const relevance = cosineSimilarity(queryEmbedding, entryEmbedding);

      // 时间衰减
      const ageDays = (Date.now() - entry.createdAt) / (1000 * 60 * 60 * 24);
      const temporalScore = 1 / (1 + 0.1 * ageDays);

      // RRF 融合
      const rank = filtered.indexOf(c) + 1;
      const rrfScore = 1 / (60 + rank);

      const finalScore =
        relevance * 0.6 + temporalScore * 0.2 + rrfScore * 10 * 0.2;

      return {
        id: entry.id,
        text: entry.text,
        score: finalScore,
        tags: entry.tags,
        createdAt: entry.createdAt,
      };
    });

    // MMR 去重
    const diverse = this.applyMMR(scored, diversity);

    return diverse
      .filter((r) => r.score >= minScore)
      .slice(0, limit);
  }

  /** 删除条目 */
  delete(id: string): boolean {
    this.refreshIfChanged();
    const idx = this.entries.findIndex((e) => e.id === id);
    if (idx === -1) return false;
    this.entries.splice(idx, 1);
    this.hnswIndex.delete(id);
    this.persist();
    return true;
  }

  getAll(limit?: number): ArchivalEntry[] {
    const entries = this.entries.map(({ id, text, tags, createdAt }) => ({
      id, text, tags, createdAt,
    }));
    return limit ? entries.slice(0, limit) : entries;
  }

  count(): number {
    return this.entries.length;
  }

  /** 持久化到磁盘 */
  async persist(): Promise<void> {
    if (this.refreshIfChanged()) return;
    // entries.jsonl
    const lines = this.entries.map((e) => {
      const timestamp = new Date(e.createdAt).toISOString();
      return JSON.stringify({
        version: 'memory-core/1.0',
        createdAt: timestamp,
        updatedAt: timestamp,
        data: { id: e.id, text: e.text, tags: e.tags, createdAt: e.createdAt },
      });
    }).join('\n');
    fs.writeFileSync(this.entriesFile, lines + '\n', 'utf-8');
    this.entriesVersion = this.readVersion();

    // hnsw-index.bin (JSON serialized for now)
    const indexData = JSON.stringify(this.hnswIndex.toJSON());
    fs.writeFileSync(this.indexFile, indexData, 'utf-8');
  }

  /** 从磁盘加载 */
  private loadFromDisk(): void {
    if (!fs.existsSync(this.entriesFile)) return;

    try {
      const content = fs.readFileSync(this.entriesFile, 'utf-8');
      const lines = content.split('\n').filter((l) => l.trim());

      for (const line of lines) {
        try {
          const parsed = JSON.parse(line) as Record<string, unknown>;
          const data = parsed['data'] && typeof parsed['data'] === 'object'
            ? parsed['data'] as Record<string, unknown>
            : parsed;
          if (typeof data['id'] !== 'string' || typeof data['text'] !== 'string') continue;
          this.entries.push({
            id: data['id'],
            text: data['text'],
            tags: Array.isArray(data['tags']) ? data['tags'].filter((tag): tag is string => typeof tag === 'string') : [],
            createdAt: typeof data['createdAt'] === 'number' ? data['createdAt'] : Date.now(),
            embedding: undefined, // embeddings 需重新编码
          });
        } catch {
          // skip malformed lines
        }
      }
    } catch {
      // file doesn't exist or is corrupt
    }

    // Restore the persisted HNSW graph and hydrate each entry's vector from it.
    // entries.jsonl intentionally contains only business data; without loading
    // hnsw-index.bin every process restart would rebuild the entire index on the
    // first query. Large long-lived agents can contain thousands of entries, so
    // that rebuild blocks Electron's main process and makes the role window look
    // frozen.
    if (this.loadPersistedIndex()) {
      this.indexReady = true;
    }
  }

  private loadPersistedIndex(): boolean {
    if (!fs.existsSync(this.indexFile)) return false;

    try {
      const serialized = JSON.parse(fs.readFileSync(this.indexFile, 'utf-8')) as unknown;
      const restored = new HNSWIndex({ m: 16, efConstruction: 200 });
      restored.fromJSON(serialized);

      // A partially written or stale index must never be accepted. Falling back
      // to the existing lazy rebuild keeps old/corrupt installations recoverable.
      if (restored.count() !== this.entries.length) return false;

      const hydrated = this.entries.map((entry) => {
        const embedding = restored.getEmbedding(entry.id);
        if (!embedding) return false;
        entry.embedding = this.quantize(embedding);
        return true;
      });
      if (hydrated.some((ready) => !ready)) return false;

      this.hnswIndex = restored;
      return true;
    } catch {
      return false;
    }
  }

  private async ensureIndexReady(): Promise<void> {
    if (this.indexReady) return;
    if (this.indexBuildPromise) {
      await this.indexBuildPromise;
      return;
    }

    this.indexBuildPromise = this.rebuildIndex();
    try {
      await this.indexBuildPromise;
      this.indexReady = true;
    } finally {
      this.indexBuildPromise = null;
    }
  }

  private async rebuildIndex(): Promise<void> {
    this.hnswIndex = new HNSWIndex({ m: 16, efConstruction: 200 });
    let changed = false;

    for (const entry of this.entries) {
      if (entry.embedding) {
        const embedding = this.dequantize(entry.embedding);
        this.hnswIndex.insert(entry.id, embedding);
        continue;
      }

      const emb = await embeddingEngine.encode(entry.text);
      entry.embedding = this.quantize(emb);
      this.hnswIndex.insert(entry.id, emb);
      changed = true;
    }

    if (changed && !this.refreshIfChanged()) {
      fs.writeFileSync(this.indexFile, JSON.stringify(this.hnswIndex.toJSON()), 'utf-8');
    }
  }

  private dequantize(vector: Int8Array): Float32Array {
    const result = new Float32Array(vector.length);
    for (let i = 0; i < vector.length; i++) {
      result[i] = (vector[i] ?? 0) / 127;
    }
    return result;
  }

  private quantize(vector: Float32Array): Int8Array {
    const result = new Int8Array(vector.length);
    for (let i = 0; i < vector.length; i++) {
      const value = vector[i] ?? 0;
      result[i] = value > 0
        ? Math.min(127, Math.round(value * 127))
        : Math.max(-128, Math.round(value * 127));
    }
    return result;
  }

  private getEntryById(id: string): ArchivalEntry | undefined {
    return this.entries.find((e) => e.id === id);
  }

  private ensureStoreDir(): void {
    if (!fs.existsSync(this.storePath)) {
      fs.mkdirSync(this.storePath, { recursive: true });
    }
  }

  /** MMR (Maximal Marginal Relevance) 去重 */
  private applyMMR(
    results: ArchivalSearchResult[],
    lambda: number,
  ): ArchivalSearchResult[] {
    if (results.length <= 1) return results;

    const selected: number[] = [];
    const remaining = results.map((_, i) => i);

    while (remaining.length > 0) {
      let bestIdx = -1;
      let bestScore = -Infinity;

      for (const i of remaining) {
        const relevance = results[i]?.score ?? 0;
        let maxSimilarity = 0;
        for (const j of selected) {
          const sim = cosineSimilarity(
            this.getEntryById(results[i]?.id ?? '')?.embedding ?? new Int8Array(384),
            this.getEntryById(results[j]?.id ?? '')?.embedding ?? new Int8Array(384),
          );
          if (sim > maxSimilarity) maxSimilarity = sim;
        }
        const mmrScore = lambda * relevance - (1 - lambda) * maxSimilarity;
        if (mmrScore > bestScore) {
          bestScore = mmrScore;
          bestIdx = i;
        }
      }

      if (bestIdx === -1) break;
      selected.push(bestIdx);
      remaining.splice(remaining.indexOf(bestIdx), 1);
    }

    return selected.map((i) => results[i]).filter((r): r is ArchivalSearchResult => r !== undefined);
  }
}
