-- QuantKit 100-Node RaaS Web Key Portal, Atomic Coupons, Claims & Per-Node License Ledger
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
