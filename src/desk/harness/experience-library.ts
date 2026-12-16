/**
 * Domain-Scoped Persistent Experience Library — ported from google-research/harness2
 * library.py with mandatory cue/lesson/evidence triplet validation, temporal retain/forget
 * replay isolation, and pluggable storage backends.
 */

import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import { z } from 'zod';
import { assertNoLeakageInContext, TemporalCausalityError } from './leakage-guard';

export const ExperienceEntrySchema = z
  .object({
    id: z.string().min(1),
    domain: z.string().min(1),
    taskId: z.string().min(1),
    cue: z.string().trim().min(3).max(500),
    lesson: z.string().trim().min(5).max(1000),
    evidence: z.string().trim().min(3).max(1000),
    confidence: z.number().min(0).max(1),
    createdAtMs: z.number().int().positive(),
    editsSummary: z.string().max(1000).optional(),
  })
  .strict();

export type ExperienceEntry = z.infer<typeof ExperienceEntrySchema>;

export interface ExperienceQueryOptions {
  domain: string;
  /** Only return entries strictly before this timestamp (prevents lookahead). */
  asOfTimestampMs?: number;
  limit?: number;
  minConfidence?: number;
}

export interface ExperienceStore {
  loadAll(): ExperienceEntry[];
  saveAll(entries: readonly ExperienceEntry[]): void;
}

/** In-memory store for deterministic tests and ephemeral runs. */
export class InMemoryExperienceStore implements ExperienceStore {
  private entries: ExperienceEntry[];

  constructor(initial: readonly ExperienceEntry[] = []) {
    this.entries = initial.map((e) => ExperienceEntrySchema.parse(e));
  }

  loadAll(): ExperienceEntry[] {
    return this.entries.map((e) => ({ ...e }));
  }

  saveAll(entries: readonly ExperienceEntry[]): void {
    this.entries = entries.map((e) => ExperienceEntrySchema.parse(e));
  }
}

/** Atomic JSON file store (write temp file then rename) for zero-migration persistence. */
export class JsonFileExperienceStore implements ExperienceStore {
  private readonly filePath: string;

  constructor(filePath: string) {
    this.filePath = filePath;
  }

  loadAll(): ExperienceEntry[] {
    if (!fs.existsSync(this.filePath)) {
      return [];
    }
    const raw = fs.readFileSync(this.filePath, 'utf8').trim();
    if (!raw) {
      return [];
    }
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) {
      throw new Error(`Invalid experience store format at ${this.filePath}: expected JSON array`);
    }
    return parsed.map((item) => ExperienceEntrySchema.parse(item));
  }

  saveAll(entries: readonly ExperienceEntry[]): void {
    const validated = entries.map((e) => ExperienceEntrySchema.parse(e));
    const dir = path.dirname(this.filePath);
    fs.mkdirSync(dir, { recursive: true });
    const suffix = crypto.randomBytes(6).toString('hex');
    const tmpPath = `${this.filePath}.${process.pid}.${suffix}.tmp`;
    try {
      fs.writeFileSync(tmpPath, `${JSON.stringify(validated, null, 2)}\n`, 'utf8');
      fs.renameSync(tmpPath, this.filePath);
    } catch (err) {
      if (fs.existsSync(tmpPath)) {
        try {
          fs.unlinkSync(tmpPath);
        } catch {
          // Best-effort cleanup of temp file
        }
      }
      throw err;
    }
  }
}

/**
 * Validate whether a candidate entry satisfies the mandatory cue/lesson/evidence triplet.
 */
export function hasValidExperience(candidate: unknown): candidate is ExperienceEntry {
  return ExperienceEntrySchema.safeParse(candidate).success;
}

export interface ExperienceLibraryOptions {
  /** Maximum number of entries retained in store (default 500; oldest evicted). */
  maxEntries?: number;
}

const DEFAULT_MAX_ENTRIES = 500;

export class ExperienceLibrary {
  private readonly store: ExperienceStore;
  private readonly maxEntries: number;
  private entries: ExperienceEntry[];

  constructor(
    store: ExperienceStore = new InMemoryExperienceStore(),
    options: ExperienceLibraryOptions = {},
  ) {
    const cap = options.maxEntries ?? DEFAULT_MAX_ENTRIES;
    if (!Number.isInteger(cap) || cap < 1) {
      throw new RangeError(`Invalid maxEntries: ${String(cap)} (must be integer >= 1)`);
    }
    this.store = store;
    this.maxEntries = cap;
    this.entries = this.store.loadAll();
  }

  /**
   * Add a validated cue/lesson/evidence entry to the library.
   * Rejects malformed entries and entries containing lookahead/grader leakage markers.
   * Evicts oldest entries when exceeding `maxEntries` to bound disk/memory growth.
   */
  add(candidate: ExperienceEntry): ExperienceEntry {
    const entry = ExperienceEntrySchema.parse(candidate);
    assertNoLeakageInContext({
      cue: entry.cue,
      lesson: entry.lesson,
      evidence: entry.evidence,
      editsSummary: entry.editsSummary,
    });

    let nextEntries = [...this.entries];
    const existingIdx = nextEntries.findIndex((e) => e.id === entry.id);
    if (existingIdx >= 0) {
      nextEntries[existingIdx] = entry;
    } else {
      nextEntries.push(entry);
    }
    if (nextEntries.length > this.maxEntries) {
      nextEntries = nextEntries
        .sort((a, b) => {
          if (b.createdAtMs !== a.createdAtMs) return b.createdAtMs - a.createdAtMs;
          return a.id.localeCompare(b.id);
        })
        .slice(0, this.maxEntries);
    }
    this.store.saveAll(nextEntries);
    this.entries = nextEntries;
    return { ...entry };
  }

  /**
   * Query same-domain experience entries, enforcing optional temporal causality
   * (strictly before `asOfTimestampMs`) and sorting deterministically by confidence then recency.
   */
  query(options: ExperienceQueryOptions): ExperienceEntry[] {
    if (options.asOfTimestampMs !== undefined && !Number.isFinite(options.asOfTimestampMs)) {
      throw new TemporalCausalityError(0, options.asOfTimestampMs);
    }
    const minConfidence = options.minConfidence ?? 0;
    if (!Number.isFinite(minConfidence) || minConfidence < 0 || minConfidence > 1) {
      throw new RangeError(`Invalid minConfidence: ${String(minConfidence)}`);
    }
    const limit = options.limit ?? 5;

    return this.entries
      .filter((entry) => {
        if (entry.domain !== options.domain) return false;
        if (entry.confidence < minConfidence) return false;
        if (options.asOfTimestampMs !== undefined && entry.createdAtMs >= options.asOfTimestampMs) {
          return false;
        }
        return true;
      })
      .sort((a, b) => {
        if (b.confidence !== a.confidence) return b.confidence - a.confidence;
        if (b.createdAtMs !== a.createdAtMs) return b.createdAtMs - a.createdAtMs;
        return a.id.localeCompare(b.id);
      })
      .slice(0, Math.max(0, limit))
      .map((e) => ({ ...e }));
  }

  /**
   * Keep only entries whose taskId is in `allowedTaskIds` (sequential replay isolation).
   */
  retain(allowedTaskIds: ReadonlySet<string>): number {
    const before = this.entries.length;
    const nextEntries = this.entries.filter((e) => allowedTaskIds.has(e.taskId));
    this.store.saveAll(nextEntries);
    this.entries = nextEntries;
    return before - nextEntries.length;
  }

  /**
   * Remove entries whose taskId is in `excludedTaskIds`.
   */
  forget(excludedTaskIds: ReadonlySet<string>): number {
    const before = this.entries.length;
    const nextEntries = this.entries.filter((e) => !excludedTaskIds.has(e.taskId));
    this.store.saveAll(nextEntries);
    this.entries = nextEntries;
    return before - nextEntries.length;
  }

  /** Return all stored entries (copy). */
  listAll(): ExperienceEntry[] {
    return this.entries.map((e) => ({ ...e }));
  }

  /** Format retrieved lessons into a bounded prompt block. */
  formatForPrompt(entries: readonly ExperienceEntry[], maxChars = 1600): string {
    if (entries.length === 0 || maxChars <= 0) {
      return '';
    }
    const lines: string[] = [];
    let usedChars = 0;

    for (let i = 0; i < entries.length; i++) {
      const e = entries[i];
      const line =
        `${i + 1}. [conf=${e.confidence.toFixed(2)}] Cue: ${e.cue} | ` +
        `Lesson: ${e.lesson} | Evidence: ${e.evidence}`;
      const addedLen = line.length + (lines.length > 0 ? 1 : 0);
      if (usedChars + addedLen > maxChars) {
        break;
      }
      lines.push(line);
      usedChars += addedLen;
    }

    return lines.join('\n');
  }
}
