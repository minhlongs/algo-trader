/**
 * Qwen Drift Trade Loader — fetches recent closed paper_trades_v3 rows
 * and maps them into Lean ClosedTrade records for empirical drift optimization.
 */

import { query as defaultQuery } from '../../db/postgres-client';
import { logger } from '../../shared/utils/logger';
import type { ClosedTrade } from '../../shared/analytics';

export type DriftTradeQueryFn = <T extends Record<string, unknown>>(
  sql: string,
  params?: unknown[],
) => Promise<{ rows: T[] }>;

interface PaperTradeV3Row extends Record<string, unknown> {
  id: string;
  market_id: string;
  side: string;
  size_usd: number | string;
  entry_price: number | string;
  exit_price: number | string | null;
  pnl: number | string | null;
  strategy: string;
  created_at: number | string;
  closed_at: number | string | null;
}

const DEFAULT_TRADE_LIMIT = 200;

/**
 * Query closed paper_trades_v3 rows for `source` since `windowStartMs`
 * and convert valid rows into ClosedTrade[]. Fail-safe: returns [] on DB error.
 */
export async function fetchClosedTradesForDrift(
  source: string,
  windowStartMs: number,
  limit = DEFAULT_TRADE_LIMIT,
  queryFn: DriftTradeQueryFn = defaultQuery as DriftTradeQueryFn,
): Promise<ClosedTrade[]> {
  const safeLimit = Number.isFinite(limit) ? Math.max(1, Math.min(1000, Math.trunc(limit))) : DEFAULT_TRADE_LIMIT;
  const safeWindowStart = Number.isFinite(windowStartMs) ? Math.trunc(windowStartMs) : 0;

  try {
    const res = await queryFn<PaperTradeV3Row>(
      `SELECT id, market_id, side, size_usd, entry_price, exit_price, pnl, strategy, created_at, closed_at
       FROM paper_trades_v3
       WHERE source = $1 AND status = 'closed' AND closed_at >= $2
       ORDER BY closed_at ASC
       LIMIT $3`,
      [source, safeWindowStart, safeLimit],
    );

    const trades: ClosedTrade[] = [];
    for (const row of res.rows) {
      const mapped = mapPaperTradeRow(row);
      if (mapped) {
        trades.push(mapped);
      }
    }
    return trades;
  } catch (err) {
    logger.warn('[QwenDriftTradeLoader] Failed to load closed paper_trades_v3 rows', {
      source,
      err,
    });
    return [];
  }
}

function mapPaperTradeRow(row: PaperTradeV3Row): ClosedTrade | null {
  const entryPrice = Number(row.entry_price);
  const exitPrice = row.exit_price !== null ? Number(row.exit_price) : entryPrice;
  const sizeUsd = Number(row.size_usd);
  const netPnl = row.pnl !== null ? Number(row.pnl) : Number.NaN;
  const entryTimeMs = Number(row.created_at);
  const exitTimeMs = row.closed_at !== null ? Number(row.closed_at) : entryTimeMs;

  if (
    !Number.isFinite(entryPrice) ||
    entryPrice <= 0 ||
    !Number.isFinite(exitPrice) ||
    !Number.isFinite(sizeUsd) ||
    sizeUsd <= 0 ||
    !Number.isFinite(netPnl) ||
    !Number.isFinite(entryTimeMs) ||
    !Number.isFinite(exitTimeMs)
  ) {
    return null;
  }

  const normalizedSide = String(row.side ?? '').toUpperCase();
  const direction = normalizedSide === 'SELL' || normalizedSide === 'NO' ? 'SHORT' : 'LONG';
  const quantity = sizeUsd / Math.max(entryPrice, 0.01);
  const durationMs = Math.max(0, exitTimeMs - entryTimeMs);

  return {
    symbol: row.market_id,
    direction,
    entryTimeMs,
    exitTimeMs,
    durationMs,
    entryPrice,
    exitPrice,
    quantity,
    grossPnl: netPnl,
    fees: 0,
    netPnl,
    mae: netPnl < 0 ? netPnl : 0,
    mfe: netPnl > 0 ? netPnl : 0,
    endTradeDrawdown: netPnl < 0 ? netPnl : 0,
    isWin: netPnl > 0,
    strategyArm: row.strategy,
  };
}
