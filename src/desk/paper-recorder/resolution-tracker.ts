/**
 * Resolution Tracker — settles open paper trades against real market outcomes.
 *
 * This is the missing piece the paper_trades_v3 infra never had: trades were
 * inserted as 'open' and nothing ever closed them with real data (the JSON
 * portfolio's settleStalePositions uses simulated random outcomes and never
 * touches the DB ledger).
 *
 * Resolution source: Polymarket CLOB API `GET /markets/{conditionId}`. A
 * market is resolved when `closed === true` and exactly one entry in
 * `tokens[]` carries `winner: true` — the response has NO top-level `winner`
 * field (verified against the live API).
 *
 * Payout model (binary market, no fees):
 *   - entryPrice is the per-share cost of the BOUGHT token (YES price for YES
 *     trades, NO price for NO trades — the convention used by the paper
 *     orchestrator and `paper-ledger add --price`).
 *   - Winning side: each share pays $1.00 → pnl = shares * (1 - entryPrice)
 *   - Losing side: shares pay $0.00 → pnl = -sizeUsd
 *   Polymarket does not charge fees on resolution payouts, so unlike the
 *   simulated settleStalePositions formula there is no fee deduction here.
 *
 * The fetcher is injectable so tests can run fully offline against fixtures.
 */

import { logger } from '../../shared/utils/logger';
import type { SqlitePaperStore, PaperTradeRow } from './sqlite-paper-store';

// ─── Types ────────────────────────────────────────────────────────────────────

/** Outcome of one resolved market. */
export interface MarketResolution {
  outcome: 'YES' | 'NO';
  /** Epoch ms — market end date if known, else resolution check time */
  settledAt: number;
}

/** Injectable resolution source: conditionId → resolution or null (still open). */
export type MarketResolutionFetcher = (conditionId: string) => Promise<MarketResolution | null>;

/** Payout math result for one trade. */
export interface ResolutionMath {
  won: boolean;
  exitPrice: number;
  pnl: number;
  shares: number;
}

/** Summary of one resolveOpenPaperTrades() run. */
export interface ResolutionReport {
  checked: number;
  resolved: number;
  stillOpen: number;
  backfilledClosed?: number;
  details: Array<{
    id: string;
    marketId: string;
    outcome: 'YES' | 'NO' | null;
    pnl: number | null;
  }>;
}

export interface BackfillClosedOptions {
  /** Resolution source; defaults to the live CLOB API fetcher */
  fetcher?: MarketResolutionFetcher;
  /** Tag stored in resolution_source; defaults to 'clob-api' */
  resolutionSource?: string;
  /** Max unique markets queried per pass (default 25) */
  maxMarkets?: number;
  /** Max closed rows inspected per pass (default 500) */
  maxRows?: number;
}

export interface BackfillClosedReport {
  checked: number;
  marketsQueried: number;
  backfilled: number;
  stillUnresolved: number;
}

// ─── CLOB API fetcher (default, live) ─────────────────────────────────────────

const CLOB_API_BASE = 'https://clob.polymarket.com';

/** Minimal CLOB market response shape (verified against the live API). */
interface ClobMarketResponse {
  condition_id: string;
  closed: boolean;
  end_date_iso?: string;
  /** Outcome tokens; the winning side carries winner: true */
  tokens?: Array<{ outcome: string; winner: boolean }>;
}

/**
 * Fetch one market's resolution from the Polymarket CLOB API.
 * Returns null when the market is still open/unresolved or the request fails —
 * a failed lookup must never settle a trade.
 */
export const clobResolutionFetcher: MarketResolutionFetcher = async (conditionId) => {
  try {
    const resp = await fetch(`${CLOB_API_BASE}/markets/${encodeURIComponent(conditionId)}`, {
      signal: AbortSignal.timeout(15_000),
    });
    if (!resp.ok) return null;
    const data = (await resp.json()) as ClobMarketResponse;
    if (!data.closed) return null;
    // The winning side is flagged inside tokens[] — there is no top-level winner.
    const winnerToken = data.tokens?.find((t) => t.winner === true);
    if (!winnerToken) return null;
    const outcome = String(winnerToken.outcome).toUpperCase();
    if (outcome !== 'YES' && outcome !== 'NO') return null;
    return {
      outcome,
      settledAt: data.end_date_iso ? new Date(data.end_date_iso).getTime() : Date.now(),
    };
  } catch {
    return null;
  }
};

// ─── Payout math ──────────────────────────────────────────────────────────────

/**
 * Compute exit price and P&L for a binary-market trade given the real outcome.
 * side is the side the paper trade bought; entryPrice is the per-share cost of
 * the BOUGHT token (0..1 exclusive) — YES price for YES trades, NO price for
 * NO trades, matching the paper orchestrator and `paper-ledger add --price`.
 * Throws on invalid inputs so bad ledger rows never settle.
 */
export function computeResolution(
  side: 'YES' | 'NO',
  entryPrice: number,
  sizeUsd: number,
  outcome: 'YES' | 'NO'
): ResolutionMath {
  if (side !== 'YES' && side !== 'NO') throw new Error(`Invalid side: ${side}`);
  if (!(entryPrice > 0 && entryPrice < 1)) throw new Error(`Invalid entry price: ${entryPrice}`);
  if (!(sizeUsd > 0)) throw new Error(`Invalid size: ${sizeUsd}`);

  const shares = sizeUsd / entryPrice;
  const won = side === outcome;
  const exitPrice = won ? 1.0 : 0.0;
  const pnl = won ? shares * (1 - entryPrice) : -sizeUsd;
  return { won, exitPrice, pnl, shares };
}

// ─── Resolution pass ──────────────────────────────────────────────────────────

export interface ResolveOptions {
  /** Resolution source; defaults to the live CLOB API fetcher */
  fetcher?: MarketResolutionFetcher;
  /** Tag stored in resolution_source; defaults to 'clob-api' */
  resolutionSource?: string;
  /** Epoch ms override for resolvedAt (tests) */
  now?: number;
  /** Also backfill resolved_outcome on already-closed trades (default true) */
  backfillClosed?: boolean;
  /** Max unique closed markets queried per pass during backfill (default 25) */
  backfillMaxMarkets?: number;
}

/**
 * Backfill `resolved_outcome` and `resolution_source` onto already-closed
 * trades (`stop-loss`, `take-profit`, `capital-rotation`, `auto-tp-95c`, etc.)
 * whose markets have since settled to YES/NO, unlocking real Brier calibration
 * without ever altering realized `pnl`, `exit_price`, `closed_at`, or `status`.
 */
export async function backfillClosedTradeResolutions(
  store: SqlitePaperStore,
  opts: BackfillClosedOptions = {},
): Promise<BackfillClosedReport> {
  const fetcher = opts.fetcher ?? clobResolutionFetcher;
  const resolutionSource = opts.resolutionSource ?? 'clob-api';
  const rawMaxMarkets = typeof opts.maxMarkets === 'number' && Number.isFinite(opts.maxMarkets) ? opts.maxMarkets : 25;
  const rawMaxRows = typeof opts.maxRows === 'number' && Number.isFinite(opts.maxRows) ? opts.maxRows : 500;
  const maxMarkets = Math.max(1, Math.min(200, Math.floor(rawMaxMarkets)));
  const maxRows = Math.max(1, Math.min(5000, Math.floor(rawMaxRows)));

  // Prioritize ACTIVE closed trades ahead of SHADOW so active Brier calibration
  // is never starved by shadow rows under `maxMarkets`.
  const rows = store
    .getDb()
    .prepare(
      `SELECT id, market_id
       FROM paper_trades_v3
       WHERE status = 'closed' AND (resolved_outcome IS NULL OR resolved_outcome = '')
       ORDER BY CASE WHEN COALESCE(mode, 'active') = 'active' THEN 0 ELSE 1 END, created_at DESC
       LIMIT ?`,
    )
    .all(maxRows) as unknown as Array<{ id: string; market_id: string }>;

  if (rows.length === 0) {
    return { checked: 0, marketsQueried: 0, backfilled: 0, stillUnresolved: 0 };
  }

  const uniqueMarkets: string[] = [];
  const seen = new Set<string>();
  for (const r of rows) {
    if (!r.market_id || seen.has(r.market_id)) continue;
    seen.add(r.market_id);
    uniqueMarkets.push(r.market_id);
    if (uniqueMarkets.length >= maxMarkets) break;
  }

  const resolutions = new Map<string, MarketResolution>();
  await Promise.allSettled(
    uniqueMarkets.map(async (marketId) => {
      const res = await fetcher(marketId);
      if (res && (res.outcome === 'YES' || res.outcome === 'NO')) {
        resolutions.set(marketId, res);
      }
    }),
  );

  let backfilled = 0;
  let stillUnresolved = 0;
  const queriedSet = new Set(uniqueMarkets);
  for (const r of rows) {
    if (!queriedSet.has(r.market_id)) continue;
    const res = resolutions.get(r.market_id);
    if (!res) {
      stillUnresolved++;
      continue;
    }
    if (store.backfillResolvedOutcome(r.id, { outcome: res.outcome, resolutionSource })) {
      backfilled++;
    }
  }

  if (backfilled > 0) {
    logger.info('[PaperRecorder] Backfilled resolved_outcome on closed trades', {
      backfilled,
      marketsQueried: uniqueMarkets.length,
    });
  }

  return {
    checked: rows.length,
    marketsQueried: uniqueMarkets.length,
    backfilled,
    stillUnresolved,
  };
}

/**
 * Settle every open trade whose market has resolved. Trades whose markets are
 * still open (or whose lookup failed) stay open. Idempotent: already-closed
 * trades are never re-settled.
 */
export async function resolveOpenPaperTrades(
  store: SqlitePaperStore,
  opts: ResolveOptions = {}
): Promise<ResolutionReport> {
  const fetcher = opts.fetcher ?? clobResolutionFetcher;
  const resolutionSource = opts.resolutionSource ?? 'clob-api';
  const now = opts.now ?? Date.now();

  // Collect ALL open trades page by page — a single capped page would silently
  // starve the oldest trades once the ledger holds more than one page.
  const PAGE_SIZE = 1000;
  const MAX_PAGES = 50; // safety cap: 50k open trades per pass
  const openTrades: PaperTradeRow[] = [];
  for (let page = 0; page < MAX_PAGES; page++) {
    const batch = store.list({ status: 'open', mode: 'all', limit: PAGE_SIZE, offset: openTrades.length });
    if (batch.length === 0) break;
    openTrades.push(...batch);
    if (batch.length < PAGE_SIZE) break;
    if (page === MAX_PAGES - 1) {
      logger.warn('[PaperRecorder] Resolve pass hit the page cap; remaining open trades wait for the next pass');
    }
  }

  const report: ResolutionReport = { checked: openTrades.length, resolved: 0, stillOpen: 0, details: [] };
  if (openTrades.length === 0) {
    if (opts.backfillClosed !== false) {
      const bf = await backfillClosedTradeResolutions(store, {
        fetcher,
        resolutionSource,
        maxMarkets: opts.backfillMaxMarkets ?? 25,
      });
      report.backfilledClosed = bf.backfilled;
    }
    return report;
  }

  // One lookup per unique market — several trades may share a market
  const marketIds = Array.from(new Set(openTrades.map((t) => t.market_id)));
  const resolutions = new Map<string, MarketResolution>();
  await Promise.allSettled(
    marketIds.map(async (marketId) => {
      const res = await fetcher(marketId);
      if (res) resolutions.set(marketId, res);
    })
  );

  for (const trade of openTrades) {
    const res = resolutions.get(trade.market_id);
    if (!res) {
      report.stillOpen++;
      report.details.push({ id: trade.id, marketId: trade.market_id, outcome: null, pnl: null });
      continue;
    }
    let math: ResolutionMath;
    try {
      math = computeResolution(trade.side, trade.entry_price, trade.size_usd, res.outcome);
    } catch (err) {
      logger.warn('[PaperRecorder] Skipping trade with invalid ledger values', {
        id: trade.id,
        err: (err as Error).message,
      });
      report.stillOpen++;
      report.details.push({ id: trade.id, marketId: trade.market_id, outcome: null, pnl: null });
      continue;
    }
    const updated = store.markResolved(trade.id, {
      exitPrice: math.exitPrice,
      pnl: math.pnl,
      outcome: res.outcome,
      resolutionSource,
      resolvedAt: res.settledAt || now,
    });
    if (updated) {
      report.resolved++;
      report.details.push({ id: trade.id, marketId: trade.market_id, outcome: res.outcome, pnl: math.pnl });
      logger.info('[PaperRecorder] Trade resolved', {
        id: trade.id,
        market: trade.market_id,
        side: trade.side,
        outcome: res.outcome,
        won: math.won,
        pnl: math.pnl.toFixed(4),
      });
    }
  }

  if (opts.backfillClosed !== false) {
    const bf = await backfillClosedTradeResolutions(store, {
      fetcher,
      resolutionSource,
      maxMarkets: opts.backfillMaxMarkets ?? 25,
    });
    report.backfilledClosed = bf.backfilled;
  }

  return report;
}

/** Type guard helper reused by CLI output formatting. */
export function isResolvedRow(row: PaperTradeRow): boolean {
  return row.status === 'closed';
}