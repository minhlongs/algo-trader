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
import { validateTradeRecord } from './sqlite-paper-store-validation';
import { computeBrierScorecard, computeStats } from './sqlite-paper-store-analytics';
import { listTrades, getTrade, hasOpenTradeForMarket, hasOpenTradeForStrategy, countOpen, countOpenForTheme, getOpenByTheme, getDailyRealizedPnl } from './sqlite-paper-store-queries';
import { markResolved, updateTradeMtm, closeEarly } from './sqlite-paper-store-mutations';
import { seedStrategies, listStrategies, getStrategy, updateStrategyBandit, evolveStrategyRule } from './sqlite-paper-store-strategy-arms';
import { upsertFairValue, listFairValues, getFairValue } from './sqlite-paper-store-fair-values';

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
    return listTrades(this.db, opts);
  }

  /** Get one trade by id, or null. */
  get(id: string): PaperTradeRow | null {
    return getTrade(this.db, id);
  }

  /** Return true when the ledger already holds an open ACTIVE trade for marketId. */
  hasOpenTradeForMarket(marketId: string): boolean {
    return hasOpenTradeForMarket(this.db, marketId);
  }

  /** Check duplicate open trade for a specific (marketId, strategy, mode) tuple. */
  hasOpenTradeForStrategy(marketId: string, strategy: string, mode: 'active' | 'shadow'): boolean {
    return hasOpenTradeForStrategy(this.db, marketId, strategy, mode);
  }

  /** Return the count of currently open ACTIVE trades in the ledger. */
  countOpen(): number {
    return countOpen(this.db);
  }

  /** Return count of currently open ACTIVE trades sharing a normalized correlation theme. */
  countOpenForTheme(theme: string): number {
    return countOpenForTheme(this.db, theme);
  }

  /** Group open ACTIVE positions by theme (untagged rows grouped under 'untagged'). */
  getOpenByTheme(): Record<string, ThemeExposure> {
    return getOpenByTheme(this.db);
  }

  /** Realized P&L on ACTIVE trades closed since the start of the current UTC day. */
  getDailyRealizedPnl(nowMs = Date.now()): number {
    return getDailyRealizedPnl(this.db, nowMs);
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
    return markResolved(this.db, id, res);
  }

  /** Update live CLOB mark-to-market price, unrealized P&L, and CLV bps on an open trade. */
  updateTradeMtm(
    id: string,
    mtm: { mtmPrice: number; mtmPnl: number; clvBps: number; updatedAt: number },
  ): boolean {
    return updateTradeMtm(this.db, id, mtm);
  }

  /** Close an open trade early into live CLOB bid liquidity before market resolution. */
  closeEarly(
    id: string,
    payload: { exitPrice: number; pnl: number; reason: string; closedAt: number },
  ): boolean {
    return closeEarly(this.db, id, payload);
  }

  /** Seed default tournament strategy arms idempotently (INSERT OR IGNORE). */
  seedStrategies(arms: Array<{ name: string; ruleDirective: string }>, nowMs = Date.now()): void {
    seedStrategies(this.db, arms, nowMs);
  }

  listStrategies(): StrategyArmRow[] {
    return listStrategies(this.db);
  }

  getStrategy(name: string): StrategyArmRow | null {
    return getStrategy(this.db, name);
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
    updateStrategyBandit(this.db, name, update);
  }

  evolveStrategyRule(name: string, newRuleDirective: string, nowMs = Date.now()): StrategyArmRow {
    return evolveStrategyRule(this.db, name, newRuleDirective, nowMs);
  }

  /** Insert or update Qwen calibrated fair YES probability for continuous WS sniping. */
  upsertFairValue(input: FairValueRow): void {
    upsertFairValue(this.db, input);
  }

  listFairValues(opts: { activeOnly?: boolean; nowMs?: number; limit?: number } = {}): FairValueRow[] {
    return listFairValues(this.db, opts);
  }

  getFairValue(conditionId: string): FairValueRow | null {
    return getFairValue(this.db, conditionId);
  }

  /** Aggregate stats over ACTIVE trades — the real source for P&L claims. */
  stats(): PaperStoreStats {
    const rows = this.db
      .prepare("SELECT status, pnl, source FROM paper_trades_v3 WHERE COALESCE(mode, 'active') = 'active'")
      .all() as unknown as Array<{ status: string; pnl: number | null; source: string }>;
    return computeStats(rows);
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