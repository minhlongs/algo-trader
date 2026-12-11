/**
 * Shared types + thresholds for the PolyKit profit-proof auditor.
 *
 * Extracted from `poly-profit-proof.ts` (EVERGREEN-MOD-POLY-PROFIT-PROOF) so the
 * orchestrator, I/O loader, aggregation pass, and formatter can share contracts
 * without circular imports. Public API is unchanged: everything here is
 * re-exported from `poly-profit-proof.ts`.
 */
import type { PaperTradeRow } from './sqlite-paper-store';

/** Minimum closed modern trades for a PROVEN_PROFITABLE verdict (#POLY-G10.5 OOS floor). */
export const PROOF_MIN_DECIDED_TRADES = 150;
/** Minimum closed modern trades before a 95% normal CI lower bound is computed. */
export const PROOF_MIN_STATISTICAL_N = 30;
/** Minimum distinct observed L2 capture days for a PROVEN_PROFITABLE verdict. */
export const PROOF_MIN_L2_DAYS = 30;

/** Strategy names treated as pre-PolyKit legacy desk trades. */
export const LEGACY_STRATEGIES = new Set([
  'qwen4-cli-desk',
  'legacy',
  'endgame-v2',
  'qwen-calibration-v1',
]);

/** Page size used when paging the full paper-trade ledger out of SQLite. */
export const LEDGER_PAGE_SIZE = 10_000;

export type PolyProfitProofVerdict =
  | 'PROVEN_PROFITABLE'
  | 'EARLY_POSITIVE_UNPROVEN'
  | 'INSUFFICIENT_SAMPLE_NOT_YET_PROVEN'
  | 'NET_NEGATIVE_STOP_AND_RECALIBRATE';

/** Per-strategy-arm proof summary emitted in `PolyProfitProofReport.byStrategy`. */
export interface StrategyArmProofSummary {
  readonly strategy: string;
  readonly isLegacy: boolean;
  readonly total: number;
  readonly open: number;
  readonly closed: number;
  readonly unpricedClosed: number;
  readonly wins: number;
  readonly losses: number;
  readonly breakevens: number;
  readonly winRate: number;
  readonly closedPnlUsd: number;
  readonly openMtmPnlUsd: number;
  readonly combinedPnlUsd: number;
  readonly openWithClvCount: number;
  readonly openPositiveClvCount: number;
  readonly meanClvBps: number | null;
  readonly exitReasons: Record<string, number>;
}

/** Full honest-evidence audit report for the paper-trade ledger. */
export interface PolyProfitProofReport {
  readonly dbPath: string;
  readonly l2Dir: string;
  readonly l2FileCount: number;
  readonly l2DistinctDays: number;
  readonly verdict: PolyProfitProofVerdict;
  readonly allActiveClosed: number;
  readonly allActiveUnpricedClosed: number;
  readonly allActiveWins: number;
  readonly allActiveLosses: number;
  readonly allActiveBreakevens: number;
  readonly allActiveClosedPnlUsd: number;
  readonly allActiveOpen: number;
  readonly allActiveOpenMtmPnlUsd: number;
  readonly allActiveCombinedPnlUsd: number;
  readonly shadowCount: number;
  readonly otherModeCount: number;
  readonly legacyClosedCount: number;
  readonly legacyClosedPnlUsd: number;
  readonly modernClosedCount: number;
  readonly modernUnpricedClosedCount: number;
  readonly modernWins: number;
  readonly modernLosses: number;
  readonly modernBreakevens: number;
  readonly modernClosedPnlUsd: number;
  readonly modernOpenMtmPnlUsd: number;
  readonly modernCombinedPnlUsd: number;
  readonly modernOpenWithClvCount: number;
  readonly modernOpenPositiveClvCount: number;
  readonly meanModernClosedPnlUsd: number | null;
  readonly modernClosedLower95Usd: number | null;
  readonly lowEntryEarlyStopLossCount: number;
  readonly lowEntryEarlyStopLossPnlUsd: number;
  readonly byStrategy: readonly StrategyArmProofSummary[];
  readonly reasons: readonly string[];
}

/** Internal mutable accumulator for one strategy arm (aggregation-internal). */
export interface ArmBucket {
  isLegacy: boolean;
  total: number;
  open: number;
  closed: number;
  unpricedClosed: number;
  wins: number;
  losses: number;
  breakevens: number;
  closedPnl: number;
  openMtm: number;
  openWithClv: number;
  openPositiveClv: number;
  clvValues: number[];
  exitReasons: Record<string, number>;
}

/** Result of the aggregation pass consumed by `evaluatePolyProfitProof`. */
export interface PolyProfitProofAggregation {
  readonly activeTrades: PaperTradeRow[];
  readonly shadowCount: number;
  readonly otherModeCount: number;
  readonly allActiveClosed: number;
  readonly allActiveUnpricedClosed: number;
  readonly allActiveWins: number;
  readonly allActiveLosses: number;
  readonly allActiveBreakevens: number;
  readonly allActiveClosedPnl: number;
  readonly allActiveOpen: number;
  readonly allActiveOpenMtm: number;
  readonly legacyClosedCount: number;
  readonly legacyClosedPnl: number;
  readonly modernClosedPnls: number[];
  readonly modernUnpricedClosedCount: number;
  readonly modernWins: number;
  readonly modernLosses: number;
  readonly modernBreakevens: number;
  readonly modernClosedPnl: number;
  readonly modernOpenMtm: number;
  readonly modernOpenWithClvCount: number;
  readonly modernOpenPositiveClvCount: number;
  readonly lowEntryEarlyStopLossCount: number;
  readonly lowEntryEarlyStopLossPnl: number;
  readonly byStrategy: readonly StrategyArmProofSummary[];
}

/** Round to cents, normalizing `-0` to `0` so JSON output stays stable. */
export function round2(n: number): number {
  const rounded = Number(n.toFixed(2));
  return Object.is(rounded, -0) ? 0 : rounded;
}

/** A trade is legacy when its `source` is `legacy` or its strategy is in `LEGACY_STRATEGIES`. */
export function isLegacyTrade(row: PaperTradeRow): boolean {
  const source = typeof row.source === 'string' ? row.source.trim().toLowerCase() : '';
  const strategy = typeof row.strategy === 'string' ? row.strategy.trim().toLowerCase() : '';
  return source === 'legacy' || LEGACY_STRATEGIES.has(strategy);
}

/** Strict `YYYY-MM-DD` UTC calendar-date validation (rejects e.g. 2026-02-30). */
export function isValidIsoDate(dateStr: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(dateStr)) return false;
  const ms = Date.parse(`${dateStr}T00:00:00Z`);
  if (!Number.isFinite(ms)) return false;
  return new Date(ms).toISOString().slice(0, 10) === dateStr;
}