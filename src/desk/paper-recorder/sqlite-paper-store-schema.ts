/**
 * SQLite Paper Store Schema & Migrations
 *
 * DDL definitions, schema creation, and idempotent column migrations
 * for the local paper-trade ledger database.
 */

import { DatabaseSync } from 'node:sqlite';

// ─── Schema DDL ───────────────────────────────────────────────────────────────

export const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS paper_trades_v3 (
  id                TEXT PRIMARY KEY,
  market_id         TEXT NOT NULL,
  side              TEXT NOT NULL CHECK (side IN ('BUY','SELL','YES','NO')),
  size_usd          REAL NOT NULL,
  entry_price       REAL NOT NULL,
  exit_price        REAL,
  pnl               REAL,
  strategy          TEXT NOT NULL,
  source            TEXT NOT NULL DEFAULT 'legacy',
  confidence        REAL NOT NULL DEFAULT 0,
  status            TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open','closed')),
  created_at        INTEGER NOT NULL,
  closed_at         INTEGER,
  resolution_source TEXT,
  resolved_outcome  TEXT
);
CREATE INDEX IF NOT EXISTS idx_paper_trades_v3_source_ts ON paper_trades_v3(source, created_at);
CREATE INDEX IF NOT EXISTS idx_paper_trades_v3_status ON paper_trades_v3(status, source);

CREATE TABLE IF NOT EXISTS poly_strategies (
  name              TEXT PRIMARY KEY,
  status            TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'pruned')),
  kelly_multiplier  REAL NOT NULL DEFAULT 1.0,
  alpha             REAL NOT NULL DEFAULT 2.0,
  beta              REAL NOT NULL DEFAULT 2.0,
  generation        INTEGER NOT NULL DEFAULT 1,
  rule_directive    TEXT NOT NULL,
  prune_reason      TEXT,
  updated_at        INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS poly_fair_values (
  condition_id      TEXT PRIMARY KEY,
  question          TEXT NOT NULL,
  yes_token_id      TEXT NOT NULL,
  no_token_id       TEXT NOT NULL,
  fair_prob_yes     REAL NOT NULL,
  confidence        REAL NOT NULL,
  strategy_arm      TEXT NOT NULL,
  theme             TEXT NOT NULL,
  thesis            TEXT NOT NULL,
  calibrated_mid    REAL NOT NULL,
  updated_at        INTEGER NOT NULL,
  expires_at        INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_poly_fair_values_exp ON poly_fair_values(expires_at);
`;

// ─── Migration ────────────────────────────────────────────────────────────────

/** Idempotent non-destructive migration for PolyKit calibration & risk columns. */
export function migrateColumns(db: DatabaseSync): void {
  const info = db
    .prepare('PRAGMA table_info(paper_trades_v3)')
    .all() as unknown as Array<{ name: string }>;
  const existing = new Set(info.map((c) => c.name));
  const additions: Array<[string, string]> = [
    ['est_prob', 'REAL'],
    ['thesis', 'TEXT'],
    ['theme', 'TEXT'],
    ['taker_fee', 'REAL'],
    ['slippage_bps', 'REAL'],
    ['venue', "TEXT NOT NULL DEFAULT 'polymarket'"],
    ['mode', "TEXT NOT NULL DEFAULT 'active'"],
    ['mtm_price', 'REAL'],
    ['mtm_pnl', 'REAL'],
    ['clv_bps', 'REAL'],
    ['mtm_updated_at', 'INTEGER'],
    ['exit_reason', 'TEXT'],
  ];
  for (const [col, def] of additions) {
    if (!existing.has(col)) {
      db.exec(`ALTER TABLE paper_trades_v3 ADD COLUMN ${col} ${def};`);
    }
  }
  db.exec(
    'CREATE INDEX IF NOT EXISTS idx_paper_trades_v3_theme_status ON paper_trades_v3(theme, status);',
  );
  db.exec(
    'CREATE INDEX IF NOT EXISTS idx_paper_trades_v3_strategy_mode ON paper_trades_v3(strategy, mode, status);',
  );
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
}