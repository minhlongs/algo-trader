import * as crypto from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';

export type UmaSemanticLabel = 'CLEAN' | 'AMBIGUOUS' | 'TRAP_MISMATCH';

export interface UmaSemanticCacheRow {
  readonly condition_id: string;
  readonly desc_hash: string;
  readonly label: UmaSemanticLabel;
  readonly oracle_type: string;
  readonly cross_venue_mismatch: number;
  readonly reason: string;
  readonly confidence: number;
  readonly model_id: string;
  readonly audited_at: number;
  readonly expires_at: number;
}

export interface UmaAuditQueueItem {
  readonly condition_id: string;
  readonly desc_hash: string;
  readonly question: string;
  readonly description: string;
  readonly cross_venue_rules: string | null;
  readonly queued_at: number;
}

export interface UmaSemanticLookupResult {
  readonly hit: boolean;
  readonly veto: boolean;
  readonly row: UmaSemanticCacheRow | null;
  readonly reason: string;
}

const DEFAULT_TTL_MS = 7 * 86_400_000;
const TRAP_VETO_MIN_CONFIDENCE = 0.70;
const VALID_LABELS: ReadonlySet<string> = new Set(['CLEAN', 'AMBIGUOUS', 'TRAP_MISMATCH']);
const initializedDbs = new WeakSet<DatabaseSync>();

export function hashUmaDescription(question: string, description: string, crossVenueRules = ''): string {
  const payload = `${question.trim()}\n---\n${description.trim()}\n---\n${crossVenueRules.trim()}`;
  return crypto.createHash('sha256').update(payload).digest('hex').slice(0, 24);
}

export function ensureUmaSemanticCacheSchema(db: DatabaseSync): void {
  if (initializedDbs.has(db)) return;
  db.exec(`
    CREATE TABLE IF NOT EXISTS uma_semantic_cache (
      condition_id TEXT NOT NULL,
      desc_hash TEXT NOT NULL,
      label TEXT NOT NULL CHECK (label IN ('CLEAN', 'AMBIGUOUS', 'TRAP_MISMATCH')),
      oracle_type TEXT NOT NULL DEFAULT 'unknown',
      cross_venue_mismatch INTEGER NOT NULL DEFAULT 0,
      reason TEXT NOT NULL DEFAULT '',
      confidence REAL NOT NULL DEFAULT 0.5,
      model_id TEXT NOT NULL DEFAULT 'qwen4-offline',
      audited_at INTEGER NOT NULL,
      expires_at INTEGER NOT NULL,
      PRIMARY KEY (condition_id, desc_hash)
    );
    CREATE INDEX IF NOT EXISTS idx_uma_semantic_cache_exp ON uma_semantic_cache (expires_at);
    CREATE TABLE IF NOT EXISTS uma_semantic_queue (
      condition_id TEXT NOT NULL,
      desc_hash TEXT NOT NULL,
      question TEXT NOT NULL,
      description TEXT NOT NULL,
      cross_venue_rules TEXT,
      queued_at INTEGER NOT NULL,
      PRIMARY KEY (condition_id, desc_hash)
    );
  `);
  initializedDbs.add(db);
}

/**
 * <1ms hot-path SQLite lookup for offline Qwen 4 UMA semantic audit.
 * On cache miss, enqueues non-blocking background audit and NEVER blocks or throws.
 * Only vetoes when cached label === 'TRAP_MISMATCH' with confidence >= 0.70.
 */
export function lookupUmaSemanticCache(
  db: DatabaseSync,
  input: {
    readonly conditionId: string;
    readonly question: string;
    readonly description: string;
    readonly crossVenueRules?: string;
    readonly nowMs?: number;
    readonly enqueueOnMiss?: boolean;
  },
): UmaSemanticLookupResult {
  const now = input.nowMs ?? Date.now();
  const condId = input.conditionId.trim();
  const descHash = hashUmaDescription(input.question, input.description, input.crossVenueRules ?? '');

  try {
    ensureUmaSemanticCacheSchema(db);
  } catch {
    // Read-only or busy DB: proceed with read attempt below, degrade cleanly if table missing
  }

  let row: UmaSemanticCacheRow | undefined;
  try {
    row = db
      .prepare(
        `SELECT condition_id, desc_hash, label, oracle_type, cross_venue_mismatch, reason, confidence, model_id, audited_at, expires_at
         FROM uma_semantic_cache
         WHERE condition_id = ? AND desc_hash = ? AND expires_at > ?
         LIMIT 1`,
      )
      .get(condId, descHash, now) as UmaSemanticCacheRow | undefined;
  } catch {
    return { hit: false, veto: false, row: null, reason: 'uma_semantic_cache_bypass_error' };
  }

  if (!row) {
    let queued = false;
    if (input.enqueueOnMiss !== false && condId.length > 0) {
      try {
        db.prepare(
          `INSERT OR IGNORE INTO uma_semantic_queue (condition_id, desc_hash, question, description, cross_venue_rules, queued_at)
           VALUES (?, ?, ?, ?, ?, ?)`,
        ).run(condId, descHash, input.question.slice(0, 500), input.description.slice(0, 4000), input.crossVenueRules?.slice(0, 2000) ?? null, now);
        queued = true;
      } catch {
        // Read-only or contended DB: never block or crash hot-path
      }
    }
    return { hit: false, veto: false, row: null, reason: queued ? 'uma_semantic_cache_miss_queued' : 'uma_semantic_cache_miss' };
  }

  const veto = row.label === 'TRAP_MISMATCH' && Number.isFinite(row.confidence) && row.confidence >= TRAP_VETO_MIN_CONFIDENCE;
  return {
    hit: true,
    veto,
    row,
    reason: veto
      ? `UMA semantic cache veto (${row.label} conf=${row.confidence.toFixed(2)} oracle=${row.oracle_type}): ${row.reason}`.slice(0, 220)
      : `uma_semantic_cache_${row.label.toLowerCase()}`,
  };
}

export function upsertUmaSemanticAudit(
  db: DatabaseSync,
  entry: {
    readonly conditionId: string;
    readonly descHash: string;
    readonly label: UmaSemanticLabel;
    readonly oracleType: string;
    readonly crossVenueMismatch: boolean;
    readonly reason: string;
    readonly confidence: number;
    readonly modelId?: string;
    readonly nowMs?: number;
    readonly ttlMs?: number;
  },
): void {
  const now = entry.nowMs ?? Date.now();
  const ttl = typeof entry.ttlMs === 'number' && entry.ttlMs > 0 ? entry.ttlMs : DEFAULT_TTL_MS;
  const conf = Number.isFinite(entry.confidence) ? Math.min(1, Math.max(0, entry.confidence)) : 0.5;
  ensureUmaSemanticCacheSchema(db);

  db.prepare(
    `INSERT OR REPLACE INTO uma_semantic_cache
      (condition_id, desc_hash, label, oracle_type, cross_venue_mismatch, reason, confidence, model_id, audited_at, expires_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    entry.conditionId.trim(),
    entry.descHash.trim(),
    entry.label,
    (entry.oracleType || 'unknown').trim().slice(0, 64),
    entry.crossVenueMismatch ? 1 : 0,
    (entry.reason || '').trim().slice(0, 300),
    conf,
    (entry.modelId || 'qwen4-offline').trim().slice(0, 64),
    now,
    now + ttl,
  );

  db.prepare('DELETE FROM uma_semantic_queue WHERE condition_id = ? AND desc_hash = ?').run(
    entry.conditionId.trim(),
    entry.descHash.trim(),
  );
}

export function listPendingUmaAudits(db: DatabaseSync, limit = 25): UmaAuditQueueItem[] {
  ensureUmaSemanticCacheSchema(db);
  const safeLimit = Math.max(1, Math.min(200, Math.floor(limit)));
  return db
    .prepare(
      `SELECT condition_id, desc_hash, question, description, cross_venue_rules, queued_at
       FROM uma_semantic_queue
       ORDER BY queued_at ASC
       LIMIT ?`,
    )
    .all(safeLimit) as unknown as UmaAuditQueueItem[];
}

export function parseUmaAuditJson(rawText: string): {
  readonly label: UmaSemanticLabel;
  readonly oracleType: string;
  readonly crossVenueMismatch: boolean;
  readonly reason: string;
  readonly confidence: number;
} | null {
  const match = /\{[\s\S]*\}/.exec(rawText);
  if (!match) return null;
  try {
    const obj = JSON.parse(match[0]) as Record<string, unknown>;
    const rawLabel = String(obj.label ?? '').trim().toUpperCase();
    if (!VALID_LABELS.has(rawLabel)) return null;
    const rawMismatch = obj.cross_venue_mismatch ?? obj.crossVenueMismatch;
    const crossVenueMismatch = rawMismatch === true || rawMismatch === 'true' || rawMismatch === 1;
    const confidence = Number(obj.confidence);
    return {
      label: rawLabel as UmaSemanticLabel,
      oracleType: String(obj.oracle_type ?? obj.oracleType ?? 'unknown').slice(0, 64),
      crossVenueMismatch,
      reason: String(obj.reason ?? '').slice(0, 300),
      confidence: Number.isFinite(confidence) ? Math.min(1, Math.max(0, confidence)) : 0.5,
    };
  } catch {
    return null;
  }
}
