#!/usr/bin/env -S npx tsx
/**
 * Fleet-ready incremental sync: M1 Max SQLite paper_trades_v3 -> D1 algo-trader-prod.paper_trades_v3
 *
 * Strategy (1.000 M1 Max node safe):
 *  1) Resolve NODE_ID + SHARD_KEY from env (NODE_ID / SHARD_KEY / POLYKIT_NODE_ID).
 *  2) Read last_synced_id from D1 sync_state KEYED BY (source_table, node_id)
 *     — 1.000 nodes never contend on a single counter.
 *  3) SELECT rows WHERE id > last_synced_id FROM local SQLite (data/paper-trades.db by default).
 *  4) Emit batch SQL file with INSERT OR REPLACE rows + UPDATE sync_state (per node).
 *  5) Apply via `wrangler d1 execute --remote --file`.
 *
 * Idempotent (INSERT OR REPLACE) and safe to re-run.
 * Logs to ~/Library/Logs/algo-trader-sync-d1.log when called from launchd.
 */
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { hostname as osHostname, tmpdir } from 'node:os';
import { join } from 'node:path';

const DB_NAME = 'algo-trader-prod';
const SOURCE_DB = process.env.ALGO_SQLITE || 'data/paper-trades.db';
const SOURCE_TABLE = 'paper_trades_v3';
const TARGET_TABLE = 'paper_trades_v3';
const BATCH_LIMIT = 500;

/** Per-node identity for fleet sharding. Defaults to a stable host-based id. */
function resolveNodeId(): string {
  const envId =
    process.env.NODE_ID ||
    process.env.POLYKIT_NODE_ID ||
    process.env.POLYKIT_STATE_DIR;
  if (envId) return String(envId).replace(/[^a-zA-Z0-9._-]/g, '_');
  const host = osHostname().split('.')[0]?.replace(/[^a-zA-Z0-9._-]/g, '_');
  return host || 'unknown-node';
}

function resolveShardKey(): string {
  return (
    process.env.SHARD_KEY ||
    process.env.POLYKIT_SHARD_KEY ||
    'default'
  ).replace(/[^a-zA-Z0-9._-]/g, '_');
}

const NODE_ID = resolveNodeId();
const SHARD_KEY = resolveShardKey();

interface SourceRow {
  id: string;
  timestamp: string;
  condition_id: string | null;
  slug: string | null;
  category: string | null;
  market_question: string;
  market_prob: number;
  our_prob: number;
  edge: number;
  direction: string;
  confidence: number | null;
  reasoning: string | null;
  strategy: string | null;
  resolved: number;
  outcome: string | null;
  correct: number | null;
  resolution_source: string | null;
  resolved_outcome: string | null;
  est_prob: number | null;
  thesis: string | null;
  theme: string | null;
  taker_fee: number | null;
  slippage_bps: number | null;
  venue: string | null;
  mode: string | null;
  mtm_price: number | null;
  mtm_pnl: number | null;
  clv_bps: number | null;
  mtm_updated_at: number | null;
  exit_reason: string | null;
}

function sqliteJson<T = unknown>(query: string): T[] {
  const out = execFileSync('sqlite3', ['-json', SOURCE_DB, query], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
  if (!out) return [];
  return JSON.parse(out) as T[];
}

function wrangler(args: string[]): string {
  return execFileSync('npx', ['wrangler', ...args], {
    encoding: 'utf-8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

/** Read this node's last synced id from D1 sync_state (keyed by source_table + node_id). */
function getLastSyncedId(): string {
  const out = wrangler([
    'd1',
    'execute',
    DB_NAME,
    '--remote',
    '--json',
    '--command',
    `SELECT last_synced_id FROM sync_state WHERE source_table=${esc(SOURCE_TABLE)} AND node_id=${esc(NODE_ID)}`,
  ]);
  try {
    const parsed = JSON.parse(out);
    const rows = parsed[0]?.results ?? [];
    const val = rows[0]?.last_synced_id;
    return val === null || val === undefined ? '0' : String(val);
  } catch {
    return '0';
  }
}

function esc(v: string | null | number | undefined): string {
  if (v === null || v === undefined) return 'NULL';
  if (typeof v === 'number') return Number.isFinite(v) ? String(v) : 'NULL';
  return `'${String(v).replace(/'/g, "''")}'`;
}

function buildInsertSql(rows: SourceRow[]): string {
  const syncedAt = Math.floor(Date.now() / 1000);
  const values = rows.map((r) => (
    `(${esc(r.id)},${esc(r.timestamp)},${esc(r.condition_id)},`
    + `${esc(r.slug)},${esc(r.category)},${esc(r.market_question)},`
    + `${esc(r.market_prob)},${esc(r.our_prob)},${esc(r.edge)},`
    + `${esc(r.direction)},${esc(r.confidence)},${esc(r.reasoning)},`
    + `${esc(r.strategy ?? 'blind_event_only')},${esc(r.resolved ?? 0)},`
    + `${esc(r.outcome)},${esc(r.correct)},${esc(r.resolution_source)},`
    + `${esc(r.resolved_outcome)},${esc(r.est_prob)},${esc(r.thesis)},`
    + `${esc(r.theme)},${esc(r.taker_fee)},${esc(r.slippage_bps)},`
    + `${esc(r.venue ?? 'polymarket')},${esc(r.mode ?? 'active')},`
    + `${esc(r.mtm_price)},${esc(r.mtm_pnl)},${esc(r.clv_bps)},`
    + `${esc(r.mtm_updated_at)},${esc(r.exit_reason)},`
    + `${esc(NODE_ID)},${esc(SHARD_KEY)},${syncedAt})`
  )).join(',\n');
  return `INSERT OR REPLACE INTO ${TARGET_TABLE} (
    id,timestamp,condition_id,slug,category,market_question,
    market_prob,our_prob,edge,direction,confidence,reasoning,
    strategy,resolved,outcome,correct,resolution_source,resolved_outcome,
    est_prob,thesis,theme,taker_fee,slippage_bps,venue,mode,
    mtm_price,mtm_pnl,clv_bps,mtm_updated_at,exit_reason,
    node_id,shard_key,synced_at
  ) VALUES\n${values};`;
}

function main() {
  const lastId = getLastSyncedId();
  console.log(`[sync] node_id=${NODE_ID} shard_key=${SHARD_KEY} last_synced_id=${lastId}`);

  const cols = 'id,timestamp,condition_id,slug,category,market_question,'
    + 'market_prob,our_prob,edge,direction,confidence,reasoning,strategy,'
    + 'resolved,outcome,correct,resolution_source,resolved_outcome,est_prob,thesis,theme,'
    + 'taker_fee,slippage_bps,venue,mode,mtm_price,mtm_pnl,clv_bps,mtm_updated_at,exit_reason';
  const rows = sqliteJson<SourceRow>(
    `SELECT ${cols} FROM ${SOURCE_TABLE} WHERE id > ${esc(lastId)} `
    + `ORDER BY id ASC LIMIT ${BATCH_LIMIT};`,
  );

  if (rows.length === 0) {
    console.log('[sync] No new rows. Exiting.');
    return;
  }

  const maxId = rows.reduce((m, r) => (r.id > m ? r.id : m), rows[0].id);
  console.log(`[sync] Pushing ${rows.length} rows (id > ${lastId} .. ${maxId})`);

  const dir = mkdtempSync(join(tmpdir(), 'd1-sync-'));
  try {
    const sqlFile = join(dir, 'batch.sql');
    const insertSql = buildInsertSql(rows);
    const stateSql = `INSERT INTO sync_state (source_table,node_id,last_synced_id,last_synced_at) `
      + `VALUES (${esc(SOURCE_TABLE)},${esc(NODE_ID)},${esc(maxId)},${Math.floor(Date.now() / 1000)}) `
      + `ON CONFLICT(source_table,node_id) DO UPDATE SET `
      + `last_synced_id=excluded.last_synced_id,last_synced_at=excluded.last_synced_at;`;
    writeFileSync(sqlFile, `BEGIN;\n${insertSql}\n${stateSql}\nCOMMIT;\n`, { mode: 0o600 });

    wrangler(['d1', 'execute', DB_NAME, '--remote', '--file', sqlFile]);
    console.log(`[sync] Pushed. New last_synced_id=${maxId} for node=${NODE_ID}`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

main();
