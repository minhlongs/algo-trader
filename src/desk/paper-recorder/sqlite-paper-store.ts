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

// Re-export all types from companion module
export type {
  PaperTradeRecordInput,
  PaperTradeRow,
  StrategyArmRow,
  FairValueRow,
  PaperTradeResolution,
  PaperStoreStats,
  CalibrationBucket,
  ThemeExposure,
  PaperScorecard,
  ListOptions,
} from './sqlite-paper-store-types';

import type {
  PaperTradeRecordInput,
  PaperTradeRow,
  StrategyArmRow,
  FairValueRow,
  PaperTradeResolution,
  PaperStoreStats,
  PaperScorecard,
  ThemeExposure,
  ListOptions,
} from './sqlite-paper-store-types';

import { SCHEMA_SQL, migrateColumns } from './sqlite-paper-store-schema';
import { validateTradeRecord, validateResolution, validateEarlyExit } from './sqlite-paper-store-validation';
import { computeBrierScorecard, aggregateThemeExposure, computeStats } from './sqlite-paper-store-analytics';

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

  constructor(dbPath?: string, opts: { readOnly?: boolean } = {}) {
    this.dbPath = dbPath ?? getPaperDbPath();
    if (opts.readOnly) {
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
    migrateColumns(this.db);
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
    validateTradeRecord(trade);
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

  /** Return true when the ledger already holds an open ACTIVE trade for marketId. */
  hasOpenTradeForMarket(marketId: string): boolean {
    const row = this.db
      .prepare(
        "SELECT 1 AS found FROM paper_trades_v3 WHERE market_id = ? AND status = 'open' AND COALESCE(mode, 'active') = 'active' LIMIT 1",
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
    return aggregateThemeExposure(rows);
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

    const { scoredCount, brierScore, buckets } = computeBrierScorecard(closedRows);

    return {
      total: base.total,
      open: base.open,
      closed: base.closed,
      wins: base.wins,
      losses: base.losses,
      winRate: base.winRate,
      scoredCount,
      brierScore,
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
    validateResolution(id, res);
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
    validateEarlyExit(id, payload);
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
      .prepare('SELECT * FROM poly_fair_values WHERE condition_id = ?')
      .get(conditionId);
    return (row as unknown as FairValueRow) ?? null;
  }

  /** Aggregate stats over ACTIVE trades — the real source for P&L claims. */
  stats(): PaperStoreStats {
    const rows = this.db
      .prepare("SELECT status, pnl, source FROM paper_trades_v3 WHERE COALESCE(mode, 'active') = 'active'")
      .all() as unknown as Array<{ status: string; pnl: number | null; source: string }>;
    return computeStats(rows);
  }

  close(): void {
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