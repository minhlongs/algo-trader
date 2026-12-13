/**
 * SQLite Paper Store — Fair Values Module
 *
 * Extracted from sqlite-paper-store.ts to reduce LOC and improve separation of concerns.
 * Handles all poly_fair_values table operations: upsert, listing, and retrieval.
 * Fair values are Qwen-calibrated YES probabilities for continuous WS sniping.
 */

import { DatabaseSync } from 'node:sqlite';
import type { FairValueRow } from './sqlite-paper-store-types';

/**
 * Insert or update Qwen calibrated fair YES probability for continuous WS sniping.
 * Uses ON CONFLICT to upsert on condition_id.
 */
export function upsertFairValue(db: DatabaseSync, input: FairValueRow): void {
  db.prepare(
    `INSERT INTO poly_fair_values
     (condition_id, question, yes_token_id, no_token_id, fair_prob_yes, confidence,
      strategy_arm, theme, thesis, calibrated_mid, updated_at, expires_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(condition_id) DO UPDATE SET
       question = excluded.question,
       yes_token_id = excluded.yes_token_id,
       no_token_id = excluded.no_token_id,
       fair_prob_yes = excluded.fair_prob_yes,
       confidence = excluded.confidence,
       strategy_arm = excluded.strategy_arm,
       theme = excluded.theme,
       thesis = excluded.thesis,
       calibrated_mid = excluded.calibrated_mid,
       updated_at = excluded.updated_at,
       expires_at = excluded.expires_at`,
  ).run(
    input.condition_id,
    input.question,
    input.yes_token_id,
    input.no_token_id,
    input.fair_prob_yes,
    input.confidence,
    input.strategy_arm,
    input.theme,
    input.thesis,
    input.calibrated_mid,
    input.updated_at,
    input.expires_at,
  );
}

/**
 * List fair values, optionally filtered to only active (unexpired) ones.
 * Ordered by confidence DESC (activeOnly) or updated_at DESC (all).
 */
export function listFairValues(
  db: DatabaseSync,
  opts: { activeOnly?: boolean; nowMs?: number; limit?: number } = {},
): FairValueRow[] {
  const nowMs = opts.nowMs ?? Date.now();
  const limit = opts.limit && opts.limit > 0 ? opts.limit : 100;
  if (opts.activeOnly) {
    return db
      .prepare(
        'SELECT * FROM poly_fair_values WHERE expires_at > ? ORDER BY confidence DESC, updated_at DESC LIMIT ?',
      )
      .all(nowMs, limit) as unknown as FairValueRow[];
  }
  return db
    .prepare('SELECT * FROM poly_fair_values ORDER BY updated_at DESC LIMIT ?')
    .all(limit) as unknown as FairValueRow[];
}

/** Get one fair value by condition_id (case-insensitive, trimmed; freshest first), or null. */
export function getFairValue(db: DatabaseSync, conditionId: string): FairValueRow | null {
  const row = db
    .prepare(
      'SELECT * FROM poly_fair_values WHERE LOWER(TRIM(condition_id)) = LOWER(TRIM(?)) ORDER BY expires_at DESC, updated_at DESC LIMIT 1',
    )
    .get(conditionId);
  return (row as unknown as FairValueRow) ?? null;
}