/**
 * SQLite Paper Store — Trade Insert Module
 *
 * Extracted from sqlite-paper-store.ts to reduce LOC and improve separation of
 * concerns. Owns the write path that puts a NEW trade into the ledger: input
 * normalization (theme/thesis/venue/mode casing + absent-value coercion) and
 * the idempotent INSERT OR IGNORE statement.
 *
 * Deliberately NOT merged into sqlite-paper-store-mutations.ts: mutations operate
 * on rows that already exist (resolution, MTM, early exit), while this module is
 * the only place a row's economics are first bound. Keeping them apart preserves
 * the audit boundary — every field a caller controls enters the ledger here, and
 * nowhere else.
 */

import { DatabaseSync } from 'node:sqlite';
import type { PaperTradeRecordInput } from './sqlite-paper-store-types';
import { validateTradeRecord } from './sqlite-paper-store-validation';

/**
 * Normalize a caller-supplied trade record into ledger-safe column values.
 *
 * Casing rules are load-bearing, not cosmetic: `theme` is the correlation
 * bucket key read by countOpenForTheme/getOpenByTheme (which lowercase their
 * lookup argument), and `venue` is grouped by the desk cockpit. A raw
 * 'BTC' theme would split one bucket into two and defeat theme saturation
 * lockouts. Absent/blank values collapse to SQL NULL rather than ''.
 */
export function normalizeTradeRecordInput(trade: PaperTradeRecordInput): {
  normTheme: string | null;
  normThesis: string | null;
  estProb: number | null;
  takerFee: number | null;
  slippageBps: number | null;
  venue: string;
  mode: 'active' | 'shadow';
  createdAt: number;
} {
  const normTheme =
    typeof trade.theme === 'string' && trade.theme.trim()
      ? trade.theme.trim().toLowerCase()
      : null;
  const normThesis =
    typeof trade.thesis === 'string' && trade.thesis.trim() ? trade.thesis.trim() : null;
  // Range already validated by validateTradeRecord; normalize absent/null to SQL NULL.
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
  return {
    normTheme,
    normThesis,
    estProb,
    takerFee,
    slippageBps,
    venue,
    mode,
    createdAt: trade.createdAt ?? Date.now(),
  };
}

/**
 * Insert a trade as open. Idempotent on id (INSERT OR IGNORE).
 *
 * Source-side fail-fast guard: rejects non-finite or non-positive entryPrice/
 * sizeUsd BEFORE the INSERT, so corrupted economics never enter the ledger.
 * Counterpart to the close-time guard in closeTradeEarlyLive (wave 27) —
 * without this, a bad row silently poisons exposure math, P&L and
 * shares = size_usd / entry_price downstream.
 */
export function insertTrade(db: DatabaseSync, trade: PaperTradeRecordInput): void {
  validateTradeRecord(trade);
  const n = normalizeTradeRecordInput(trade);

  db.prepare(
    `INSERT OR IGNORE INTO paper_trades_v3
     (id, market_id, side, size_usd, entry_price, strategy, source, confidence, status, created_at,
      est_prob, thesis, theme, taker_fee, slippage_bps, venue, mode)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'open', ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    trade.id,
    trade.marketId,
    trade.side,
    trade.sizeUsd,
    trade.entryPrice,
    trade.strategy,
    trade.source,
    trade.confidence,
    n.createdAt,
    n.estProb,
    n.normThesis,
    n.normTheme,
    n.takerFee,
    n.slippageBps,
    n.venue,
    n.mode,
  );
}