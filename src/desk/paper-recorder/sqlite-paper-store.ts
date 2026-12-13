/**
 * SQLite Paper Store — local paper-trade ledger.
 *
 * Dedicated local database at data/paper-trades.db (override: PAPER_TRADES_DB
 * env var or constructor arg). Mirrors the paper_trades_v3 schema from
 * migration 016 (src/shared/db/migrations/016-qwen-paper-tracking.ts) plus
 * resolution fields (resolution_source, resolved_outcome) so settled trades
 * carry the real market outcome, not a simulated one.
 *
 * Uses the built-in node:sqlite module (Node >= 22.5) — no external dependency.
 * D5 constraint: this is a NEW database file; it never touches algo-trade.db,
 * pnl-snapshots.db, or any production Postgres/D1 store.
 */

import { DatabaseSync } from 'node:sqlite';
import * as fs from 'fs';
import * as path from 'path';
import { logger } from '../../shared/utils/logger';

// ─── Types ────────────────────────────────────────────────────────────────────

/** Trade shape accepted by record() — field names mirror paper_trades_v3 columns. */
export interface PaperTradeRecordInput {
  id: string;
  marketId: string;
  side: 'YES' | 'NO';
  sizeUsd: number;
  entryPrice: number;
  strategy: string;
  source: string;
  confidence: number;
  /** Estimated YES probability (0..1) at entry for Brier score tracking */
  estProb?: number | null;
  /** Concise entry thesis / catalyst + risk note */
  thesis?: string | null;
  /** Correlation bucket slug (e.g. 'btc', 'central-banks', 'us-fiscal') */
  theme?: string | null;
  /** Dynamic taker fee decimal paid at entry */
  takerFee?: number | null;
  /** Orderbook VWAP slippage vs bestAsk in basis points */
  slippageBps?: number | null;
  /** Execution venue (default: 'polymarket') */
  venue?: string;
  /** 'active' counts toward $1000 paper bankroll; 'shadow' is $0-risk hypothesis testing */
  mode?: 'active' | 'shadow';
  /** Epoch ms; defaults to now */
  createdAt?: number;
}

/** Full row as stored, including resolution fields (null while open). */
export interface PaperTradeRow {
  id: string;
  market_id: string;
  side: 'YES' | 'NO';
  size_usd: number;
  entry_price: number;
  exit_price: number | null;
  pnl: number | null;
  strategy: string;
  source: string;
  confidence: number;
  status: 'open' | 'closed';
  created_at: number;
  closed_at: number | null;
  resolution_source: string | null;
  resolved_outcome: string | null;
  est_prob: number | null;
  thesis: string | null;
  theme: string | null;
  taker_fee: number | null;
  slippage_bps: number | null;
  venue: string;
  mode: 'active' | 'shadow';
  mtm_price: number | null;
  mtm_pnl: number | null;
  clv_bps: number | null;
  mtm_updated_at: number | null;
  exit_reason: string | null;
}

export interface StrategyArmRow {
  name: string;
  status: 'active' | 'pruned';
  kelly_multiplier: number;
  alpha: number;
  beta: number;
  generation: number;
  rule_directive: string;
  prune_reason: string | null;
  updated_at: number;
}

export interface FairValueRow {
  condition_id: string;
  question: string;
  yes_token_id: string;
  no_token_id: string;
  fair_prob_yes: number;
  confidence: number;
  strategy_arm: string;
  theme: string;
  thesis: string;
  calibrated_mid: number;
  updated_at: number;
  expires_at: number;
}

/** Resolution payload written by markResolved(). */
export interface PaperTradeResolution {
  exitPrice: number;
  pnl: number;
  outcome: 'YES' | 'NO';
  /** Where the outcome came from, e.g. 'clob-api' or 'fixture' */
  resolutionSource: string;
  /** Epoch ms when resolution was applied */
  resolvedAt: number;
}

export interface PaperStoreStats {
  total: number;
  open: number;
  closed: number;
  wins: number;
  losses: number;
  totalPnl: number;
  winRate: number;
  bySource: Record<string, { trades: number; closed: number; pnl: number }>;
}

export interface CalibrationBucket {
  label: string;
  count: number;
  avgPredictedYes: number;
  actualYesRate: number;
  /** avgPredictedYes - actualYesRate (positive = overpredicting YES) */
  gap: number;
}

export interface ThemeExposure {
  count: number;
  exposureUsd: number;
}

export interface PaperScorecard {
  total: number;
  open: number;
  closed: number;
  wins: number;
  losses: number;
  winRate: number;
  scoredCount: number;
  brierScore: number | null;
  buckets: CalibrationBucket[];
  openByTheme: Record<string, ThemeExposure>;
  saturatedThemes: string[];
  totalOpenExposureUsd: number;
  dailyRealizedPnl: number;
  totalRealizedPnl: number;
}

export interface ListOptions {
  status?: 'open' | 'closed';
  source?: string;
  strategy?: string;
  /** Filter by trade mode: 'active' (default), 'shadow', or 'all' */
  mode?: 'active' | 'shadow' | 'all';
  limit?: number;
  /** Rows to skip (pagination); defaults to 0 */
  offset?: number;
}

// ─── Schema ───────────────────────────────────────────────────────────────────

const SCHEMA_SQL = `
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

/** Default DB path: $PAPER_TRADES_DB or <cwd>/data/paper-trades.db */
export function getPaperDbPath(): string {
  return process.env['PAPER_TRADES_DB']
    ? path.resolve(process.env['PAPER_TRADES_DB'])
    : path.join(process.cwd(), 'data', 'paper-trades.db');
}

// ─── Store ────────────────────────────────────────────────────────────────────

export class SqlitePaperStore {
  private readonly db: DatabaseSync;
  readonly dbPath: string;
  private readonly isReadOnly: boolean;

  constructor(dbPath?: string, opts: { readOnly?: boolean } = {}) {
    this.dbPath = dbPath ?? getPaperDbPath();
    this.isReadOnly = Boolean(opts.readOnly);
    if (this.isReadOnly) {
      this.db = new DatabaseSync(this.dbPath, { readOnly: true });
      this.db.exec('PRAGMA query_only = ON;');
      this.db.exec('PRAGMA busy_timeout = 5000;');
      return;
    }
    const dir = path.dirname(this.dbPath);
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    this.db = new DatabaseSync(this.dbPath);
    this.db.exec('PRAGMA journal_mode = WAL;');
    this.db.exec('PRAGMA busy_timeout = 5000;');
    this.db.exec(SCHEMA_SQL);
    this.migrateColumns();
  }

  /** Expose underlying SQLite handle for read-only guard/postmortem queries. */
  getDb(): DatabaseSync {
    return this.db;
  }

  /** Idempotent non-destructive migration for PolyKit calibration & risk columns. */
  private migrateColumns(): void {
    const info = this.db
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
        this.db.exec(`ALTER TABLE paper_trades_v3 ADD COLUMN ${col} ${def};`);
      }
    }
    this.db.exec(
      'CREATE INDEX IF NOT EXISTS idx_paper_trades_v3_theme_status ON paper_trades_v3(theme, status);',
    );
    this.db.exec(
      'CREATE INDEX IF NOT EXISTS idx_paper_trades_v3_strategy_mode ON paper_trades_v3(strategy, mode, status);',
    );
  }

  /** Insert a trade as open. Idempotent on id (INSERT OR IGNORE).
   *
   * Source-side fail-fast guard: rejects non-finite or non-positive entryPrice/
   * sizeUsd BEFORE the INSERT, so corrupted economics never enter the ledger.
   * Counterpart to the close-time guard in closeTradeEarlyLive (wave 27) —
   * without this, a bad row silently poisons exposure math, P&L and
   * shares = size_usd / entry_price downstream.
   */
  record(trade: PaperTradeRecordInput): void {
    // side drives every downstream payout branch (computeResolution, MTM,
    // close-early token lookup). A non-YES/NO value (e.g. 'Yes ' casing drift
    // or a mislabelled string) would silently strand the row: resolution
    // throws on it forever while the position still counts toward exposure.
    if (trade.side !== 'YES' && trade.side !== 'NO') {
      throw new Error(
        `Invalid side ${String(trade.side)} for trade "${trade.id}" — must be exactly 'YES' or 'NO'`,
      );
    }
    // market_id is the resolution join key (resolveOpenPaperTrades looks the
    // market up by it) and the theme-lockout grouping field. Empty/whitespace
    // ids can never resolve and would zombie-lock capital indefinitely.
    if (typeof trade.marketId !== 'string' || !trade.marketId.trim()) {
      throw new Error(
        `Invalid market_id for trade "${trade.id}" — must be a non-empty condition id`,
      );
    }
    // Exclusive upper bound: entryPrice === 1 is unresolvable (computeResolution
    // and the CLI both reject >= 1), so accepting it would strand the row open.
    // Guard intentionally precedes INSERT OR IGNORE — invalid economics on a
    // duplicate id throw rather than being silently ignored.
    if (!Number.isFinite(trade.entryPrice) || trade.entryPrice <= 0 || trade.entryPrice >= 1) {
      throw new Error(
        `Invalid entry_price ${String(trade.entryPrice)} for trade "${trade.id}" — must be a finite number in (0, 1)`,
      );
    }
    if (!Number.isFinite(trade.sizeUsd) || trade.sizeUsd <= 0) {
      throw new Error(
        `Invalid size_usd ${String(trade.sizeUsd)} for trade "${trade.id}" — must be a finite positive number`,
      );
    }
    // Confidence is a [0, 1] signal-quality input consumed by the bandit
    // posterior, risk-guard audits, and the scorecard. Every producer (CLI
    // add, calibration parsers, ambush/basket gates) already enforces this
    // range — the store is the last boundary, so out-of-range or non-finite
    // values (e.g. percent-scale 80 instead of 0.8) throw instead of
    // silently poisoning quality math.
    if (!Number.isFinite(trade.confidence) || trade.confidence < 0 || trade.confidence > 1) {
      throw new Error(
        `Invalid confidence ${String(trade.confidence)} for trade "${trade.id}" — must be a finite number in [0, 1]`,
      );
    }
    // estProb feeds the Brier scorecard, which assumes a strict (0, 1)
    // probability. Non-finite or out-of-range values are rejected rather than
    // silently nulled (the old coercion hid caller bugs) or stored (which
    // would corrupt calibration buckets). Absent/undefined stays null.
    if (
      trade.estProb !== undefined &&
      trade.estProb !== null &&
      (!Number.isFinite(trade.estProb) || trade.estProb <= 0 || trade.estProb >= 1)
    ) {
      throw new Error(
        `Invalid est_prob ${String(trade.estProb)} for trade "${trade.id}" — must be null or a finite number in (0, 1) exclusive`,
      );
    }
    const normTheme =
      typeof trade.theme === 'string' && trade.theme.trim()
        ? trade.theme.trim().toLowerCase()
        : null;
    const normThesis =
      typeof trade.thesis === 'string' && trade.thesis.trim() ? trade.thesis.trim() : null;
    // Range already validated above; normalize absent/null to SQL NULL.
    const estProb = trade.estProb ?? null;
    const takerFee =
      typeof trade.takerFee === 'number' && Number.isFinite(trade.takerFee) ? trade.takerFee : null;
    const slippageBps =
      typeof trade.slippageBps === 'number' && Number.isFinite(trade.slippageBps)
        ? trade.slippageBps
        : null;
    const venue =
      typeof trade.venue === 'string' && trade.venue.trim()
        ? trade.venue.trim().toLowerCase()
        : 'polymarket';
    const mode = trade.mode === 'shadow' ? 'shadow' : 'active';

    this.db
      .prepare(
        `INSERT OR IGNORE INTO paper_trades_v3
         (id, market_id, side, size_usd, entry_price, strategy, source, confidence, status, created_at,
          est_prob, thesis, theme, taker_fee, slippage_bps, venue, mode)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'open', ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        trade.id,
        trade.marketId,
        trade.side,
        trade.sizeUsd,
        trade.entryPrice,
        trade.strategy,
        trade.source,
        trade.confidence,
        trade.createdAt ?? Date.now(),
        estProb,
        normThesis,
        normTheme,
        takerFee,
        slippageBps,
        venue,
        mode,
      );
  }

  /** List trades, newest first. Defaults to mode='active' unless 'shadow' or 'all' is requested. */
  list(opts: ListOptions = {}): PaperTradeRow[] {
    const where: string[] = [];
    const params: Array<string | number> = [];
    if (opts.status) { where.push('status = ?'); params.push(opts.status); }
    if (opts.source) { where.push('source = ?'); params.push(opts.source); }
    if (opts.strategy) { where.push('strategy = ?'); params.push(opts.strategy); }
    const modeFilter = opts.mode ?? 'active';
    if (modeFilter !== 'all') {
      where.push("COALESCE(mode, 'active') = ?");
      params.push(modeFilter);
    }
    const limit = opts.limit && opts.limit > 0 ? opts.limit : 100;
    const offset = opts.offset && opts.offset > 0 ? opts.offset : 0;
    params.push(limit);
    params.push(offset);
    const sql = `SELECT * FROM paper_trades_v3
      ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
      ORDER BY created_at DESC, id DESC
      LIMIT ? OFFSET ?`;
    return this.db.prepare(sql).all(...params) as unknown as PaperTradeRow[];
  }

  /** Get one trade by id, or null. */
  get(id: string): PaperTradeRow | null {
    const row = this.db.prepare('SELECT * FROM paper_trades_v3 WHERE id = ?').get(id);
    return (row as unknown as PaperTradeRow) ?? null;
  }

  /** Return true when the ledger already holds an open ACTIVE trade for marketId (case-insensitive, trimmed). */
  hasOpenTradeForMarket(marketId: string): boolean {
    const row = this.db
      .prepare(
        "SELECT 1 AS found FROM paper_trades_v3 WHERE LOWER(TRIM(market_id)) = LOWER(TRIM(?)) AND status = 'open' AND COALESCE(mode, 'active') = 'active' LIMIT 1",
      )
      .get(marketId);
    return Boolean(row);
  }

  /** Check duplicate open trade for a specific (marketId, strategy, mode) tuple. */
  hasOpenTradeForStrategy(marketId: string, strategy: string, mode: 'active' | 'shadow'): boolean {
    const row = this.db
      .prepare(
        "SELECT 1 AS found FROM paper_trades_v3 WHERE market_id = ? AND strategy = ? AND COALESCE(mode, 'active') = ? AND status = 'open' LIMIT 1",
      )
      .get(marketId, strategy, mode);
    return Boolean(row);
  }

  /** Return exact count of closed ACTIVE trades with binary YES/NO resolution (for Brier calibration). */
  countResolvedActiveTrades(): number {
    const row = this.db
      .prepare(
        "SELECT COUNT(*) AS cnt FROM paper_trades_v3 WHERE status = 'closed' AND COALESCE(mode, 'active') = 'active' AND resolved_outcome IN ('YES', 'NO') AND est_prob IS NOT NULL AND est_prob > 0 AND est_prob < 1",
      )
      .get() as { cnt?: number } | undefined;
    return Number(row?.cnt ?? 0);
  }

  /** Return the count of currently open ACTIVE trades in the ledger. */
  countOpen(): number {
    const row = this.db
      .prepare(
        "SELECT COUNT(*) AS cnt FROM paper_trades_v3 WHERE status = 'open' AND COALESCE(mode, 'active') = 'active'",
      )
      .get() as { cnt?: number } | undefined;
    return Number(row?.cnt ?? 0);
  }

  /** Return count of currently open ACTIVE trades sharing a normalized correlation theme. */
  countOpenForTheme(theme: string): number {
    const norm = theme.trim().toLowerCase();
    if (!norm) return 0;
    const row = this.db
      .prepare(
        "SELECT COUNT(*) AS cnt FROM paper_trades_v3 WHERE status = 'open' AND COALESCE(mode, 'active') = 'active' AND theme = ?",
      )
      .get(norm) as { cnt?: number } | undefined;
    return Number(row?.cnt ?? 0);
  }

  /** Group open ACTIVE positions by theme (untagged rows grouped under 'untagged'). */
  getOpenByTheme(): Record<string, ThemeExposure> {
    const rows = this.db
      .prepare(
        "SELECT theme, size_usd FROM paper_trades_v3 WHERE status = 'open' AND COALESCE(mode, 'active') = 'active'",
      )
      .all() as unknown as Array<{ theme: string | null; size_usd: number }>;
    const out: Record<string, ThemeExposure> = {};
    for (const r of rows) {
      const key = r.theme && r.theme.trim() ? r.theme.trim().toLowerCase() : 'untagged';
      if (!out[key]) out[key] = { count: 0, exposureUsd: 0 };
      out[key].count++;
      out[key].exposureUsd = Number((out[key].exposureUsd + (r.size_usd ?? 0)).toFixed(2));
    }
    return out;
  }

  /** Realized P&L on ACTIVE trades closed since the start of the current UTC day. */
  getDailyRealizedPnl(nowMs = Date.now()): number {
    const d = new Date(nowMs);
    const utcDayStart = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate());
    const row = this.db
      .prepare(
        "SELECT COALESCE(SUM(pnl), 0) AS total FROM paper_trades_v3 WHERE status = 'closed' AND COALESCE(mode, 'active') = 'active' AND closed_at >= ?",
      )
      .get(utcDayStart) as { total?: number } | undefined;
    return Number(row?.total ?? 0);
  }

  /** Compute Brier calibration scorecard, theme exposure, and daily/total P&L. */
  scorecard(nowMs = Date.now(), themeCap = 2): PaperScorecard {
    const base = this.stats();
    const openByTheme = this.getOpenByTheme();
    const saturatedThemes = Object.entries(openByTheme)
      .filter(([k, v]) => k !== 'untagged' && v.count >= themeCap)
      .map(([k]) => k)
      .sort();
    const totalOpenExposureUsd = Number(
      Object.values(openByTheme)
        .reduce((acc, v) => acc + v.exposureUsd, 0)
        .toFixed(2),
    );
    const dailyRealizedPnl = this.getDailyRealizedPnl(nowMs);

    const closedRows = this.db
      .prepare(
        "SELECT est_prob, resolved_outcome FROM paper_trades_v3 WHERE status = 'closed' AND COALESCE(mode, 'active') = 'active' AND resolved_outcome IN ('YES', 'NO')",
      )
      .all() as unknown as Array<{ est_prob: number | null; resolved_outcome: 'YES' | 'NO' }>;

    const binDefs: Array<{ label: string; min: number; max: number }> = [
      { label: '0.00-0.20', min: 0.0, max: 0.2 },
      { label: '0.20-0.40', min: 0.2, max: 0.4 },
      { label: '0.40-0.60', min: 0.4, max: 0.6 },
      { label: '0.60-0.80', min: 0.6, max: 0.8 },
      { label: '0.80-1.00', min: 0.8, max: 1.0001 },
    ];
    const binAccum = binDefs.map((b) => ({ label: b.label, count: 0, sumPred: 0, sumActual: 0 }));

    let scoredCount = 0;
    let brierSum = 0;
    for (const r of closedRows) {
      if (typeof r.est_prob !== 'number' || !Number.isFinite(r.est_prob)) continue;
      if (r.est_prob <= 0 || r.est_prob >= 1) continue;
      const y = r.resolved_outcome === 'YES' ? 1 : 0;
      scoredCount++;
      brierSum += (r.est_prob - y) ** 2;

      const idx = binDefs.findIndex((b) => r.est_prob! >= b.min && r.est_prob! < b.max);
      if (idx >= 0) {
        binAccum[idx].count++;
        binAccum[idx].sumPred += r.est_prob;
        binAccum[idx].sumActual += y;
      }
    }

    const buckets: CalibrationBucket[] = binAccum
      .filter((b) => b.count > 0)
      .map((b) => {
        const avgPredictedYes = Number((b.sumPred / b.count).toFixed(4));
        const actualYesRate = Number((b.sumActual / b.count).toFixed(4));
        return {
          label: b.label,
          count: b.count,
          avgPredictedYes,
          actualYesRate,
          gap: Number((avgPredictedYes - actualYesRate).toFixed(4)),
        };
      });

    return {
      total: base.total,
      open: base.open,
      closed: base.closed,
      wins: base.wins,
      losses: base.losses,
      winRate: base.winRate,
      scoredCount,
      brierScore: scoredCount > 0 ? Number((brierSum / scoredCount).toFixed(4)) : null,
      buckets,
      openByTheme,
      saturatedThemes,
      totalOpenExposureUsd,
      dailyRealizedPnl: Number(dailyRealizedPnl.toFixed(2)),
      totalRealizedPnl: Number(base.totalPnl.toFixed(2)),
    };
  }

  /**
   * Close an open trade with its real resolution. Returns false when the trade
   * is unknown or already closed (resolution is idempotent).
   */
  markResolved(id: string, res: PaperTradeResolution): boolean {
    // Fail-fast settlement guard (mirror of closeTradeEarlyLive wave-27 guard):
    // a corrupted payload — non-finite exit_price/pnl, resolvedAt <= 0, or an
    // outcome outside YES/NO — must never overwrite the ledger. SQLite binds
    // NaN/Infinity as NULL and would silently null out exit_price/pnl,
    // stranding the row 'closed' with no economics for stats/scorecard.
    if (!Number.isFinite(res.exitPrice) || res.exitPrice < 0 || res.exitPrice > 1) {
      throw new Error(
        `Invalid resolution exit_price ${String(res.exitPrice)} for "${id}" — must be a finite number in [0, 1]`,
      );
    }
    if (!Number.isFinite(res.pnl)) {
      throw new Error(`Invalid resolution pnl ${String(res.pnl)} for "${id}" — must be a finite number`);
    }
    if (!Number.isFinite(res.resolvedAt) || res.resolvedAt <= 0) {
      throw new Error(
        `Invalid resolution resolvedAt ${String(res.resolvedAt)} for "${id}" — must be a positive epoch ms`,
      );
    }
    if (res.outcome !== 'YES' && res.outcome !== 'NO') {
      throw new Error(`Invalid resolution outcome ${String(res.outcome)} for "${id}" — must be 'YES' or 'NO'`);
    }
    const result = this.db
      .prepare(
        `UPDATE paper_trades_v3
         SET status = 'closed', exit_price = ?, pnl = ?, closed_at = ?,
             resolution_source = ?, resolved_outcome = ?, exit_reason = 'clob-resolved'
         WHERE id = ? AND status = 'open'`
      )
      .run(res.exitPrice, res.pnl, res.resolvedAt, res.resolutionSource, res.outcome, id);
    return Number(result.changes) > 0;
  }

  /** Update live CLOB mark-to-market price, unrealized P&L, and CLV bps on an open trade. */
  updateTradeMtm(
    id: string,
    mtm: { mtmPrice: number; mtmPnl: number; clvBps: number; updatedAt: number },
  ): boolean {
    const result = this.db
      .prepare(
        `UPDATE paper_trades_v3
         SET mtm_price = ?, mtm_pnl = ?, clv_bps = ?, mtm_updated_at = ?
         WHERE id = ? AND status = 'open'`,
      )
      .run(mtm.mtmPrice, mtm.mtmPnl, mtm.clvBps, mtm.updatedAt, id);
    return Number(result.changes) > 0;
  }

  /** Close an open trade early into live CLOB bid liquidity before market resolution. */
  closeEarly(
    id: string,
    payload: { exitPrice: number; pnl: number; reason: string; closedAt: number },
  ): boolean {
    // Fail-fast early-exit guard (mirror of the markResolved guard above):
    // non-finite exit_price/pnl would bind as NULL in SQLite and close the
    // row with no economics; exit_price outside (0, 1) is not a real CLOB
    // fill price and would corrupt realized-P&L aggregates.
    if (!Number.isFinite(payload.exitPrice) || payload.exitPrice <= 0 || payload.exitPrice >= 1) {
      throw new Error(
        `Invalid early-exit price ${String(payload.exitPrice)} for "${id}" — must be a finite number in (0, 1) exclusive`,
      );
    }
    if (!Number.isFinite(payload.pnl)) {
      throw new Error(`Invalid early-exit pnl ${String(payload.pnl)} for "${id}" — must be a finite number`);
    }
    if (!Number.isFinite(payload.closedAt) || payload.closedAt <= 0) {
      throw new Error(
        `Invalid early-exit closedAt ${String(payload.closedAt)} for "${id}" — must be a positive epoch ms`,
      );
    }
    const result = this.db
      .prepare(
        `UPDATE paper_trades_v3
         SET status = 'closed', exit_price = ?, pnl = ?, closed_at = ?,
             resolution_source = 'clob-early-exit', exit_reason = ?, mtm_price = ?, mtm_pnl = ?
         WHERE id = ? AND status = 'open'`,
      )
      .run(
        payload.exitPrice,
        payload.pnl,
        payload.closedAt,
        payload.reason,
        payload.exitPrice,
        payload.pnl,
        id,
      );
    return Number(result.changes) > 0;
  }

  /** Seed default tournament strategy arms idempotently (INSERT OR IGNORE). */
  seedStrategies(arms: Array<{ name: string; ruleDirective: string }>, nowMs = Date.now()): void {
    const stmt = this.db.prepare(
      `INSERT OR IGNORE INTO poly_strategies
       (name, status, kelly_multiplier, alpha, beta, generation, rule_directive, prune_reason, updated_at)
       VALUES (?, 'active', 1.0, 2.0, 2.0, 1, ?, NULL, ?)`,
    );
    for (const arm of arms) {
      stmt.run(arm.name, arm.ruleDirective, nowMs);
    }
  }

  listStrategies(): StrategyArmRow[] {
    return this.db
      .prepare('SELECT * FROM poly_strategies ORDER BY status ASC, kelly_multiplier DESC, name ASC')
      .all() as unknown as StrategyArmRow[];
  }

  getStrategy(name: string): StrategyArmRow | null {
    const row = this.db
      .prepare('SELECT * FROM poly_strategies WHERE name = ?')
      .get(name.trim().toLowerCase());
    return (row as unknown as StrategyArmRow) ?? null;
  }

  updateStrategyBandit(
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
      this.db
        .prepare(
          `UPDATE poly_strategies
           SET status = ?, kelly_multiplier = ?, alpha = ?, beta = ?, prune_reason = ?, updated_at = ?
           WHERE name = ?`,
        )
        .run(
          update.status,
          update.kellyMultiplier,
          update.alpha,
          update.beta,
          update.pruneReason,
          update.updatedAt,
          name,
        );
    } else {
      this.db
        .prepare(
          `UPDATE poly_strategies
           SET status = ?, kelly_multiplier = ?, alpha = ?, beta = ?, prune_reason = ?
           WHERE name = ?`,
        )
        .run(
          update.status,
          update.kellyMultiplier,
          update.alpha,
          update.beta,
          update.pruneReason,
          name,
        );
    }
  }

  evolveStrategyRule(name: string, newRuleDirective: string, nowMs = Date.now()): StrategyArmRow {
    const norm = name.trim().toLowerCase();
    const existing = this.getStrategy(norm);
    if (!existing) {
      this.db
        .prepare(
          `INSERT INTO poly_strategies
           (name, status, kelly_multiplier, alpha, beta, generation, rule_directive, prune_reason, updated_at)
           VALUES (?, 'pruned', 0, 2.0, 2.0, 2, ?, 'evolved-new-arm-awaiting-shadow-proof', ?)`,
        )
        .run(norm, newRuleDirective.trim(), nowMs);
      return this.getStrategy(norm)!;
    }
    this.db
      .prepare(
        `UPDATE poly_strategies
         SET generation = generation + 1, rule_directive = ?, updated_at = ?
         WHERE name = ?`,
      )
      .run(newRuleDirective.trim(), nowMs, norm);
    return this.getStrategy(norm)!;
  }

  /** Insert or update Qwen calibrated fair YES probability for continuous WS sniping. */
  upsertFairValue(input: FairValueRow): void {
    this.db
      .prepare(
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
      )
      .run(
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

  listFairValues(opts: { activeOnly?: boolean; nowMs?: number; limit?: number } = {}): FairValueRow[] {
    const nowMs = opts.nowMs ?? Date.now();
    const limit = opts.limit && opts.limit > 0 ? opts.limit : 100;
    if (opts.activeOnly) {
      return this.db
        .prepare(
          'SELECT * FROM poly_fair_values WHERE expires_at > ? ORDER BY confidence DESC, updated_at DESC LIMIT ?',
        )
        .all(nowMs, limit) as unknown as FairValueRow[];
    }
    return this.db
      .prepare('SELECT * FROM poly_fair_values ORDER BY updated_at DESC LIMIT ?')
      .all(limit) as unknown as FairValueRow[];
  }

  getFairValue(conditionId: string): FairValueRow | null {
    const row = this.db
      .prepare(
        'SELECT * FROM poly_fair_values WHERE LOWER(TRIM(condition_id)) = LOWER(TRIM(?)) ORDER BY expires_at DESC, updated_at DESC LIMIT 1',
      )
      .get(conditionId);
    return (row as unknown as FairValueRow) ?? null;
  }

  /** Aggregate stats over ACTIVE trades — the real source for P&L claims. */
  stats(): PaperStoreStats {
    const rows = this.db
      .prepare("SELECT status, pnl, source FROM paper_trades_v3 WHERE COALESCE(mode, 'active') = 'active'")
      .all() as unknown as Array<{ status: string; pnl: number | null; source: string }>;

    const stats: PaperStoreStats = {
      total: rows.length,
      open: 0,
      closed: 0,
      wins: 0,
      losses: 0,
      totalPnl: 0,
      winRate: 0,
      bySource: {},
    };
    for (const r of rows) {
      if (!stats.bySource[r.source]) stats.bySource[r.source] = { trades: 0, closed: 0, pnl: 0 };
      stats.bySource[r.source].trades++;
      if (r.status === 'open') { stats.open++; continue; }
      stats.closed++;
      stats.bySource[r.source].closed++;
      const pnl = r.pnl ?? 0;
      stats.totalPnl += pnl;
      stats.bySource[r.source].pnl += pnl;
      if (pnl >= 0) stats.wins++; else stats.losses++;
    }
    const decided = stats.wins + stats.losses;
    stats.winRate = decided > 0 ? stats.wins / decided : 0;
    return stats;
  }

  close(): void {
    if (!this.isReadOnly) {
      try {
        this.db.exec('PRAGMA wal_checkpoint(PASSIVE);');
      } catch {
        // Non-fatal: another reader may hold a snapshot
      }
    }
    this.db.close();
  }
}

// ─── Default-store singleton (used by the paper-trading orchestrator) ─────────

let defaultStore: SqlitePaperStore | null = null;

/** Lazy singleton store at the default path. Throws surface to the caller. */
export function getPaperStore(): SqlitePaperStore {
  if (!defaultStore) {
    defaultStore = new SqlitePaperStore();
    logger.debug('[PaperRecorder] Local SQLite ledger opened', { path: defaultStore.dbPath });
  }
  return defaultStore;
}

/** Test hook: replace or clear the singleton store. */
export function __setPaperStoreForTests(store: SqlitePaperStore | null): void {
  defaultStore = store;
}