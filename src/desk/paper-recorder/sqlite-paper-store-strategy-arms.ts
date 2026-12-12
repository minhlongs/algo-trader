/**
 * SQLite Paper Store — Strategy Arms Module
 *
 * Extracted from sqlite-paper-store.ts to reduce LOC and improve separation of concerns.
 * Handles all poly_strategies table operations: seeding, listing, bandit updates, and evolution.
 */

import { DatabaseSync } from 'node:sqlite';
import type { StrategyArmRow } from './sqlite-paper-store-types';

/**
 * Seed default tournament strategy arms idempotently (INSERT OR IGNORE).
 * Arms are initialized with kelly_multiplier=1.0, alpha=2.0, beta=2.0, generation=1.
 */
export function seedStrategies(
  db: DatabaseSync,
  arms: Array<{ name: string; ruleDirective: string }>,
  nowMs = Date.now(),
): void {
  const stmt = db.prepare(
    `INSERT OR IGNORE INTO poly_strategies
     (name, status, kelly_multiplier, alpha, beta, generation, rule_directive, prune_reason, updated_at)
     VALUES (?, 'active', 1.0, 2.0, 2.0, 1, ?, NULL, ?)`,
  );
  for (const arm of arms) {
    stmt.run(arm.name, arm.ruleDirective, nowMs);
  }
}

/** List all strategy arms, ordered by status, kelly_multiplier, and name. */
export function listStrategies(db: DatabaseSync): StrategyArmRow[] {
  return db
    .prepare('SELECT * FROM poly_strategies ORDER BY status ASC, kelly_multiplier DESC, name ASC')
    .all() as unknown as StrategyArmRow[];
}

/** Get one strategy arm by name (case-insensitive), or null. */
export function getStrategy(db: DatabaseSync, name: string): StrategyArmRow | null {
  const row = db
    .prepare('SELECT * FROM poly_strategies WHERE name = ?')
    .get(name.trim().toLowerCase());
  return (row as unknown as StrategyArmRow) ?? null;
}

/** Update strategy arm bandit state (status, kelly_multiplier, alpha, beta, prune_reason). */
export function updateStrategyBandit(
  db: DatabaseSync,
  name: string,
  update: {
    status: 'active' | 'pruned';
    kellyMultiplier: number;
    alpha: number;
    beta: number;
    pruneReason: string | null;
    updatedAt?: number;
  },
): void {
  if (update.updatedAt !== undefined) {
    db.prepare(
      `UPDATE poly_strategies
       SET status = ?, kelly_multiplier = ?, alpha = ?, beta = ?, prune_reason = ?, updated_at = ?
       WHERE name = ?`,
    ).run(
      update.status,
      update.kellyMultiplier,
      update.alpha,
      update.beta,
      update.pruneReason,
      update.updatedAt,
      name,
    );
  } else {
    db.prepare(
      `UPDATE poly_strategies
       SET status = ?, kelly_multiplier = ?, alpha = ?, beta = ?, prune_reason = ?
       WHERE name = ?`,
    ).run(update.status, update.kellyMultiplier, update.alpha, update.beta, update.pruneReason, name);
  }
}

/**
 * Evolve a strategy arm's rule directive and increment generation.
 * If arm doesn't exist, creates it as 'pruned' with generation=2 and awaits shadow proof.
 * Returns the updated (or newly created) strategy arm.
 */
export function evolveStrategyRule(
  db: DatabaseSync,
  name: string,
  newRuleDirective: string,
  nowMs = Date.now(),
): StrategyArmRow {
  const norm = name.trim().toLowerCase();
  const existing = getStrategy(db, norm);
  if (!existing) {
    db.prepare(
      `INSERT INTO poly_strategies
       (name, status, kelly_multiplier, alpha, beta, generation, rule_directive, prune_reason, updated_at)
       VALUES (?, 'pruned', 0, 2.0, 2.0, 2, ?, 'evolved-new-arm-awaiting-shadow-proof', ?)`,
    ).run(norm, newRuleDirective.trim(), nowMs);
    return getStrategy(db, norm)!;
  }
  db.prepare(
    `UPDATE poly_strategies
     SET generation = generation + 1, rule_directive = ?, updated_at = ?
     WHERE name = ?`,
  ).run(newRuleDirective.trim(), nowMs, norm);
  return getStrategy(db, norm)!;
}