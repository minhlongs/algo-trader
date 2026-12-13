/**
 * SQLite Paper Store Validation Guards
 *
 * Fail-fast guards for trade records, resolutions, and early-exit payloads.
 * These prevent corrupted economics from entering the ledger.
 */

import type { PaperTradeRecordInput, PaperTradeResolution } from './sqlite-paper-store-types';

/**
 * Validate a trade record before INSERT.
 * Throws on invalid side, market_id, entry_price, size_usd, confidence, or est_prob.
 */
export function validateTradeRecord(trade: PaperTradeRecordInput): void {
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
}

/**
 * Validate a resolution payload before markResolved UPDATE.
 * Throws on invalid exit_price, pnl, resolvedAt, or outcome.
 */
export function validateResolution(id: string, res: PaperTradeResolution): void {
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
}

/**
 * Validate an early-exit payload before closeEarly UPDATE.
 * Throws on invalid exit_price, pnl, or closedAt.
 */
export function validateEarlyExit(
  id: string,
  payload: { exitPrice: number; pnl: number; closedAt: number },
): void {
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
}