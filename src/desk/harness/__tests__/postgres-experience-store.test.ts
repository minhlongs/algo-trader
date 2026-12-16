import { describe, expect, it, vi } from 'vitest';
import {
  ExperienceLibrary,
  InMemoryExperienceStore,
  LeakageGuardError,
  PostgresExperienceRepository,
  TemporalCausalityError,
  type ExperienceEntry,
  type PgQueryFn,
} from '../index';

const VALID_ENTRY: ExperienceEntry = {
  id: 'pg-1',
  domain: 'polymarket:crypto',
  taskId: 'task-pg-1',
  cue: 'Thin BTC binary orderbook',
  lesson: 'Require >= 3% spread buffer before entering',
  evidence: 'Sample n=20 closed paper trades',
  confidence: 0.84,
  createdAtMs: 1_700_000_000_000,
};

describe('PostgresExperienceRepository', () => {
  it('validates maxEntries, ensures idempotent schema, upserts, and prunes beyond cap', async () => {
    expect(() => new PostgresExperienceRepository({ maxEntries: 0 })).toThrow(RangeError);

    const calls: Array<{ sql: string; params?: unknown[] }> = [];
    const mockQuery: PgQueryFn = vi.fn(async <T extends Record<string, unknown>>(sql: string, params?: unknown[]) => {
      calls.push({ sql, params });
      return { rows: [] as T[] };
    });

    const repo = new PostgresExperienceRepository({ queryFn: mockQuery, maxEntries: 250 });
    await repo.ensureSchema();
    expect(calls[0].sql).toContain('CREATE TABLE IF NOT EXISTS harness_experience_entries');
    expect(calls[1].sql).toContain('CREATE INDEX IF NOT EXISTS idx_harness_experience_domain_ts');

    const saved = await repo.upsert(VALID_ENTRY);
    expect(saved.id).toBe('pg-1');
    expect(calls[2].sql).toContain('INSERT INTO harness_experience_entries');
    expect(calls[3].sql).toContain('DELETE FROM harness_experience_entries');
    expect(calls[3].params).toEqual([250]);

    await expect(
      repo.upsert({ ...VALID_ENTRY, id: 'pg-leak', lesson: 'Peeked at future_close_price' }),
    ).rejects.toThrow(LeakageGuardError);
  });

  it('enforces temporal causality, filters poisoned DB rows, supports retain/forget, and syncs to ExperienceLibrary', async () => {
    const mockQuery: PgQueryFn = vi.fn(async <T extends Record<string, unknown>>(sql: string) => {
      if (sql.includes('SELECT id, domain')) {
        return {
          rows: [
            {
              id: 'pg-good',
              domain: 'polymarket:crypto',
              task_id: 't1',
              cue: 'BTC spread widened',
              lesson: 'Wait for depth recovery',
              evidence: 'n=15 trades',
              confidence: '0.88',
              created_at_ms: '1700000000000',
              edits_summary: null,
            },
            {
              id: 'pg-poisoned',
              domain: 'polymarket:crypto',
              task_id: 't2',
              cue: 'Corrupted row',
              lesson: 'Uses grader_verdict directly',
              evidence: 'injected',
              confidence: '0.99',
              created_at_ms: '1700000000001',
              edits_summary: null,
            },
          ] as unknown as T[],
        };
      }
      return { rows: [] as T[] };
    });

    const repo = new PostgresExperienceRepository({ queryFn: mockQuery });

    await expect(
      repo.query({ domain: 'polymarket:crypto', asOfTimestampMs: Number.NaN }),
    ).rejects.toThrow(TemporalCausalityError);

    const rows = await repo.query({
      domain: 'polymarket:crypto',
      asOfTimestampMs: 1_700_000_500_000,
      minConfidence: 0.5,
      limit: 5,
    });
    expect(rows.map((r) => r.id)).toEqual(['pg-good']);

    const lib = new ExperienceLibrary(new InMemoryExperienceStore());
    const synced = await repo.syncToLibrary(lib, 'polymarket:crypto');
    expect(synced).toBe(1);
    expect(lib.listAll().map((e) => e.id)).toEqual(['pg-good']);

    await repo.retain(new Set(['t1']));
    await repo.forget(new Set(['t2']));
    expect(mockQuery).toHaveBeenCalledWith(
      expect.stringContaining('NOT (task_id = ANY($1::text[]))'),
      [['t1']],
    );
    expect(mockQuery).toHaveBeenCalledWith(
      expect.stringContaining('WHERE task_id = ANY($1::text[])'),
      [['t2']],
    );
  });
});
