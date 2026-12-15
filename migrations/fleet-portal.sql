-- QuantKit 1000-Node RaaS Web Key Portal, Atomic Coupons, NOWPayments Orders, Claims, Licenses & D1 Fleet Roster
CREATE TABLE IF NOT EXISTS fleet_coupons (
  code TEXT PRIMARY KEY,
  discount_pct INTEGER NOT NULL CHECK (discount_pct >= 0 AND discount_pct <= 100),
  max_uses INTEGER NOT NULL CHECK (max_uses >= 1),
  usage_count INTEGER NOT NULL DEFAULT 0,
  tier TEXT NOT NULL DEFAULT 'pro',
  kits_json TEXT NOT NULL DEFAULT '["polykit","cashclawkit","hyperforestkit"]',
  days INTEGER NOT NULL DEFAULT 365,
  expires_at_ms INTEGER NOT NULL,
  active INTEGER NOT NULL DEFAULT 1,
  created_at_ms INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS fleet_claims (
  code_hash TEXT PRIMARY KEY,
  email TEXT NOT NULL,
  node_label TEXT NOT NULL,
  coupon_code TEXT,
  source TEXT NOT NULL DEFAULT 'coupon',
  tier TEXT NOT NULL DEFAULT 'pro',
  kits_json TEXT NOT NULL DEFAULT '["polykit","cashclawkit","hyperforestkit"]',
  days INTEGER NOT NULL DEFAULT 365,
  expires_at_ms INTEGER NOT NULL,
  used_at_ms INTEGER,
  claimed_machine_hash TEXT,
  claimed_jti TEXT,
  created_at_ms INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS fleet_licenses (
  jti TEXT PRIMARY KEY,
  kid TEXT NOT NULL,
  sub TEXT NOT NULL,
  tier TEXT NOT NULL,
  kits_json TEXT NOT NULL,
  machine_hash TEXT NOT NULL,
  node_id TEXT NOT NULL,
  ingest_token_hash TEXT NOT NULL,
  revoked_at_ms INTEGER,
  issued_at_ms INTEGER NOT NULL,
  expires_at_ms INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_fleet_licenses_node_id ON fleet_licenses (node_id);
CREATE INDEX IF NOT EXISTS idx_fleet_licenses_revoked ON fleet_licenses (revoked_at_ms);
CREATE UNIQUE INDEX IF NOT EXISTS idx_fleet_licenses_token_hash ON fleet_licenses (ingest_token_hash);

CREATE TABLE IF NOT EXISTS fleet_orders (
  order_id TEXT PRIMARY KEY,
  poll_token_hash TEXT NOT NULL,
  email TEXT NOT NULL,
  node_label TEXT NOT NULL,
  plan_id TEXT NOT NULL DEFAULT 'pro_monthly',
  tier TEXT NOT NULL DEFAULT 'pro',
  kits_json TEXT NOT NULL DEFAULT '["polykit","cashclawkit","hyperforestkit"]',
  days INTEGER NOT NULL DEFAULT 30,
  expected_usd REAL NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending',
  nowpayments_invoice_id TEXT,
  nowpayments_payment_id TEXT UNIQUE,
  claim_code_hash TEXT,
  created_at_ms INTEGER NOT NULL,
  paid_at_ms INTEGER
);

CREATE INDEX IF NOT EXISTS idx_fleet_orders_status ON fleet_orders (status);

CREATE TABLE IF NOT EXISTS fleet_nodes (
  node_id TEXT PRIMARY KEY,
  version TEXT NOT NULL,
  os TEXT NOT NULL,
  mode TEXT NOT NULL,
  equity_usd REAL,
  bankroll_usd REAL,
  realized_pnl_usd REAL NOT NULL DEFAULT 0,
  open_mtm_usd REAL NOT NULL DEFAULT 0,
  open_trades INTEGER NOT NULL DEFAULT 0,
  tracked_markets INTEGER NOT NULL DEFAULT 0,
  resolved_n INTEGER NOT NULL DEFAULT 0,
  brier REAL,
  avg_clv_bps REAL,
  p0_count INTEGER NOT NULL DEFAULT 0,
  daemon_updated_at_ms INTEGER,
  desired_cmd TEXT,
  desired_cmd_at_ms INTEGER,
  reported_at_ms INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_fleet_nodes_reported_at ON fleet_nodes (reported_at_ms);

CREATE TABLE IF NOT EXISTS fleet_rate_limits (
  bucket_key TEXT PRIMARY KEY,
  hits INTEGER NOT NULL,
  reset_at_ms INTEGER NOT NULL
);
