/**
 * SQLite Paper Store — Trade Queries Module
 *
 * Extracted from sqlite-paper-store.ts to reduce LOC and improve separation of concerns.
 * Handles all read-only trade queries: listing, filtering, counting, and aggregation.
 */

import { DatabaseSync } from 'node:sqlite';
import type { PaperTradeRow, ListOptions, ThemeExposure } from './sqlite-paper-store-types';
import { aggregateThemeExposure } from './sqlite-paper-store-analytics';

/**
 * List trades, newest first. Defaults to mode='active' unless 'shadow' or 'all' is requested.
 * Supports filtering by status, source, strategy, and mode.
 */
export function listTrades(db: DatabaseSync, opts: ListOptions = {}): PaperTradeRow[] {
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
  return db.prepare(sql).all(...params) as unknown as PaperTradeRow[];
}

/** Get one trade by id, or null. */
export function getTrade(db: DatabaseSync, id: string): PaperTradeRow | null {
  const row = db.prepare('SELECT * FROM paper_trades_v3 WHERE id = ?').get(id);
  return (row as unknown as PaperTradeRow) ?? null;
}

/** Return true when the ledger already holds an open ACTIVE trade for marketId (case-insensitive, trimmed). */
export function hasOpenTradeForMarket(db: DatabaseSync, marketId: string): boolean {
  const row = db
    .prepare(
      "SELECT 1 AS found FROM paper_trades_v3 WHERE LOWER(TRIM(market_id)) = LOWER(TRIM(?)) AND status = 'open' AND COALESCE(mode, 'active') = 'active' LIMIT 1",
    )
    .get(marketId);
  return Boolean(row);
}

/** Check duplicate open trade for a specific (marketId, strategy, mode) tuple. */
export function hasOpenTradeForStrategy(
  db: DatabaseSync,
  marketId: string,
  strategy: string,
  mode: 'active' | 'shadow',
): boolean {
  const row = db
    .prepare(
      "SELECT 1 AS found FROM paper_trades_v3 WHERE market_id = ? AND strategy = ? AND COALESCE(mode, 'active') = ? AND status = 'open' LIMIT 1",
    )
    .get(marketId, strategy, mode);
  return Boolean(row);
}

/** Return the count of currently open ACTIVE trades in the ledger. */
export function countOpen(db: DatabaseSync): number {
  const row = db
    .prepare(
      "SELECT COUNT(*) AS cnt FROM paper_trades_v3 WHERE status = 'open' AND COALESCE(mode, 'active') = 'active'",
    )
    .get() as { cnt?: number } | undefined;
  return Number(row?.cnt ?? 0);
}

/** Return exact count of Brier-scorable settled binary ACTIVE trades (`resolved_outcome IN ('YES', 'NO')` with valid `est_prob` in `(0, 1)`). */
export function countResolvedActiveTrades(db: DatabaseSync): number {
  const row = db
    .prepare(
      "SELECT COUNT(*) AS cnt FROM paper_trades_v3 WHERE status = 'closed' AND COALESCE(mode, 'active') = 'active' AND resolved_outcome IN ('YES', 'NO') AND est_prob IS NOT NULL AND est_prob > 0 AND est_prob < 1",
    )
    .get() as { cnt?: number } | undefined;
  return Number(row?.cnt ?? 0);
}

/** Return count of currently open ACTIVE trades sharing a normalized correlation theme. */
export function countOpenForTheme(db: DatabaseSync, theme: string): number {
  const norm = theme.trim().toLowerCase();
  if (!norm) return 0;
  const row = db
    .prepare(
      "SELECT COUNT(*) AS cnt FROM paper_trades_v3 WHERE status = 'open' AND COALESCE(mode, 'active') = 'active' AND theme = ?",
    )
    .get(norm) as { cnt?: number } | undefined;
  return Number(row?.cnt ?? 0);
}

/** Group open ACTIVE positions by theme (untagged rows grouped under 'untagged'). */
export function getOpenByTheme(db: DatabaseSync): Record<string, ThemeExposure> {
  const rows = db
    .prepare(
      "SELECT theme, size_usd FROM paper_trades_v3 WHERE status = 'open' AND COALESCE(mode, 'active') = 'active'",
    )
    .all() as unknown as Array<{ theme: string | null; size_usd: number }>;
  return aggregateThemeExposure(rows);
}

/** Realized P&L on ACTIVE trades closed since the start of the current UTC day. */
export function getDailyRealizedPnl(db: DatabaseSync, nowMs = Date.now()): number {
  const d = new Date(nowMs);
  const utcDayStart = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate());
  const row = db
    .prepare(
      "SELECT COALESCE(SUM(pnl), 0) AS total FROM paper_trades_v3 WHERE status = 'closed' AND COALESCE(mode, 'active') = 'active' AND closed_at >= ?",
    )
    .get(utcDayStart) as { total?: number } | undefined;
  return Number(row?.total ?? 0);
}