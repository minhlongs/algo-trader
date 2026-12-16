/**
 * PostgreSQL Experience Store — multi-process-safe persistence adapter for
 * Harness² ExperienceEntry records (mirrors src/desk/intelligence/prediction-pg-store.ts).
 */

import { query as defaultQuery } from '../../shared/db/postgres-client';
import {
  ExperienceEntrySchema,
  type ExperienceEntry,
  type ExperienceLibrary,
  type ExperienceQueryOptions,
} from './experience-library';
import { assertNoLeakageInContext, TemporalCausalityError } from './leakage-guard';

export type PgQueryFn = <T extends Record<string, unknown>>(
  sql: string,
  params?: unknown[],
) => Promise<{ rows: T[] }>;

interface ExperienceRow extends Record<string, unknown> {
  id: string;
  domain: string;
  task_id: string;
  cue: string;
  lesson: string;
  evidence: string;
  confidence: number | string;
  created_at_ms: number | string;
  edits_summary: string | null;
}

export interface PostgresExperienceStoreOptions {
  queryFn?: PgQueryFn;
  maxEntries?: number;
}

const DEFAULT_MAX_ENTRIES = 500;

export class PostgresExperienceRepository {
  private readonly runQuery: PgQueryFn;
  private readonly maxEntries: number;

  constructor(options: PostgresExperienceStoreOptions = {}) {
    const cap = options.maxEntries ?? DEFAULT_MAX_ENTRIES;
    if (!Number.isInteger(cap) || cap < 1) {
      throw new RangeError(`Invalid maxEntries: ${String(cap)} (must be integer >= 1)`);
    }
    this.runQuery = options.queryFn ?? (defaultQuery as PgQueryFn);
    this.maxEntries = cap;
  }

  /** Idempotently create harness_experience_entries table and domain/time index. */
  async ensureSchema(): Promise<void> {
    await this.runQuery(`
      CREATE TABLE IF NOT EXISTS harness_experience_entries (
        id TEXT PRIMARY KEY,
        domain TEXT NOT NULL,
        task_id TEXT NOT NULL,
        cue TEXT NOT NULL,
        lesson TEXT NOT NULL,
        evidence TEXT NOT NULL,
        confidence DOUBLE PRECISION NOT NULL,
        created_at_ms BIGINT NOT NULL,
        edits_summary TEXT
      )
    `);
    await this.runQuery(`
      CREATE INDEX IF NOT EXISTS idx_harness_experience_domain_ts
      ON harness_experience_entries (domain, created_at_ms DESC)
    `);
  }

  /** Validate, leakage-check, atomically upsert an ExperienceEntry, and prune beyond maxEntries. */
  async upsert(candidate: ExperienceEntry): Promise<ExperienceEntry> {
    const entry = ExperienceEntrySchema.parse(candidate);
    assertNoLeakageInContext({
      cue: entry.cue,
      lesson: entry.lesson,
      evidence: entry.evidence,
      editsSummary: entry.editsSummary,
    });

    await this.runQuery(
      `INSERT INTO harness_experience_entries
        (id, domain, task_id, cue, lesson, evidence, confidence, created_at_ms, edits_summary)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
       ON CONFLICT (id) DO UPDATE SET
         domain = EXCLUDED.domain,
         task_id = EXCLUDED.task_id,
         cue = EXCLUDED.cue,
         lesson = EXCLUDED.lesson,
         evidence = EXCLUDED.evidence,
         confidence = EXCLUDED.confidence,
         created_at_ms = EXCLUDED.created_at_ms,
         edits_summary = EXCLUDED.edits_summary`,
      [
        entry.id,
        entry.domain,
        entry.taskId,
        entry.cue,
        entry.lesson,
        entry.evidence,
        entry.confidence,
        entry.createdAtMs,
        entry.editsSummary ?? null,
      ],
    );

    await this.runQuery(
      `DELETE FROM harness_experience_entries
       WHERE id NOT IN (
         SELECT id FROM harness_experience_entries
         ORDER BY created_at_ms DESC, id ASC
         LIMIT $1
       )`,
      [this.maxEntries],
    );

    return { ...entry };
  }

  /** Query same-domain entries with strict SQL temporal causality and per-row leakage filtering. */
  async query(options: ExperienceQueryOptions): Promise<ExperienceEntry[]> {
    if (options.asOfTimestampMs !== undefined && !Number.isFinite(options.asOfTimestampMs)) {
      throw new TemporalCausalityError(0, options.asOfTimestampMs);
    }
    const minConfidence = options.minConfidence ?? 0;
    if (!Number.isFinite(minConfidence) || minConfidence < 0 || minConfidence > 1) {
      throw new RangeError(`Invalid minConfidence: ${String(minConfidence)}`);
    }
    const rawLimit = options.limit ?? 5;
    const limit = Number.isFinite(rawLimit) ? Math.max(0, Math.min(100, Math.trunc(rawLimit))) : 5;
    if (limit === 0) return [];

    const asOfParam = options.asOfTimestampMs !== undefined ? Math.trunc(options.asOfTimestampMs) : null;
    const res = await this.runQuery<ExperienceRow>(
      `SELECT id, domain, task_id, cue, lesson, evidence, confidence, created_at_ms, edits_summary
       FROM harness_experience_entries
       WHERE domain = $1
         AND confidence >= $2
         AND ($3::bigint IS NULL OR created_at_ms < $3)
       ORDER BY confidence DESC, created_at_ms DESC, id ASC
       LIMIT $4`,
      [options.domain, minConfidence, asOfParam, limit],
    );

    const safe: ExperienceEntry[] = [];
    for (const row of res.rows) {
      const parsed = rowToExperienceEntry(row);
      if (!parsed) continue;
      try {
        assertNoLeakageInContext({
          cue: parsed.cue,
          lesson: parsed.lesson,
          evidence: parsed.evidence,
          editsSummary: parsed.editsSummary,
        });
        safe.push(parsed);
      } catch {
        // Drop poisoned DB row without failing valid entries
      }
    }
    return safe;
  }

  /** Keep only rows matching allowedTaskIds (sequential replay isolation). */
  async retain(allowedTaskIds: ReadonlySet<string>): Promise<void> {
    const ids = Array.from(allowedTaskIds);
    if (ids.length === 0) {
      await this.runQuery(`DELETE FROM harness_experience_entries`);
      return;
    }
    await this.runQuery(
      `DELETE FROM harness_experience_entries WHERE NOT (task_id = ANY($1::text[]))`,
      [ids],
    );
  }

  /** Delete rows matching excludedTaskIds. */
  async forget(excludedTaskIds: ReadonlySet<string>): Promise<void> {
    const ids = Array.from(excludedTaskIds);
    if (ids.length === 0) return;
    await this.runQuery(
      `DELETE FROM harness_experience_entries WHERE task_id = ANY($1::text[])`,
      [ids],
    );
  }

  /** Hydrate an in-process ExperienceLibrary from Postgres for non-blocking sync reads. */
  async syncToLibrary(library: ExperienceLibrary, domain: string, limit = 50): Promise<number> {
    const rows = await this.query({ domain, limit, minConfidence: 0 });
    for (const entry of rows) {
      library.add(entry);
    }
    return rows.length;
  }
}

function rowToExperienceEntry(row: ExperienceRow): ExperienceEntry | null {
  const candidate = {
    id: row.id,
    domain: row.domain,
    taskId: row.task_id,
    cue: row.cue,
    lesson: row.lesson,
    evidence: row.evidence,
    confidence: Number(row.confidence),
    createdAtMs: Number(row.created_at_ms),
    ...(row.edits_summary ? { editsSummary: row.edits_summary } : {}),
  };
  const parsed = ExperienceEntrySchema.safeParse(candidate);
  return parsed.success ? parsed.data : null;
}
