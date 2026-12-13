-- D1 edge mirror schema for paper trades
-- Mirrors data/paper-trades.db :: paper_trades_v3 on M1 Max (source of truth)
-- Sync is one-way: M1 Max SQLite -> D1 (read-only at edge)
-- Fleet-ready (1.000 M1 Max nodes): each node has NODE_ID + SHARD_KEY;
--   sync_state is keyed by (source_table, node_id) so no cross-node race
--   on a single last_synced_id counter.

-- Mirror of SQLite paper_trades_v3 (all columns preserved 1:1)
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
  resolved_outcome  TEXT,
  est_prob          REAL,
  thesis            TEXT,
  theme             TEXT,
  taker_fee         REAL,
  slippage_bps      REAL,
  venue             TEXT NOT NULL DEFAULT 'polymarket',
  mode              TEXT NOT NULL DEFAULT 'active',
  mtm_price         REAL,
  mtm_pnl           REAL,
  clv_bps           REAL,
  mtm_updated_at    INTEGER,
  exit_reason       TEXT,
  node_id           TEXT NOT NULL DEFAULT 'unknown',
  shard_key         TEXT NOT NULL DEFAULT 'default',
  synced_at         INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_paper_trades_v3_created_at ON paper_trades_v3(created_at DESC);
CREATE INDEX IF NOT EXISTS idx_paper_trades_v3_status_source ON paper_trades_v3(status, source);
CREATE INDEX IF NOT EXISTS idx_paper_trades_v3_market_id ON paper_trades_v3(market_id);
CREATE INDEX IF NOT EXISTS idx_paper_trades_v3_node_shard ON paper_trades_v3(node_id, shard_key);
CREATE INDEX IF NOT EXISTS idx_paper_trades_v3_strategy_mode ON paper_trades_v3(strategy, mode, status);

-- Sync state: stores last synced row id per source table PER NODE
-- (source_table, node_id) is the PK so 1.000 nodes never contend on one counter
CREATE TABLE IF NOT EXISTS sync_state (
  source_table   TEXT NOT NULL,
  node_id        TEXT NOT NULL,
  last_synced_id INTEGER NOT NULL DEFAULT 0,
  last_synced_at INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (source_table, node_id)
);

-- Fleet kill-switch manifest (polled <30s by each node)
CREATE TABLE IF NOT EXISTS fleet_manifest (
  key            TEXT PRIMARY KEY,
  value          TEXT NOT NULL,
  updated_at     INTEGER NOT NULL,
  updated_by     TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_fleet_manifest_updated_at ON fleet_manifest(updated_at);
