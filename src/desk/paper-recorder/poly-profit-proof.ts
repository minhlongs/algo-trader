/**
 * PolyKit profit-proof auditor orchestrator.
 *
 * Modularized per EVERGREEN-MOD-POLY-PROFIT-PROOF (489 → <320 LOC):
 * - `poly-profit-proof-types.ts`: shared contracts, thresholds, helpers.
 * - `poly-profit-proof-io.ts`: ledger paging + L2 coverage scan.
 * - `poly-profit-proof-arm-buckets.ts`: single-pass trade aggregation.
 * - `poly-profit-proof-format.ts`: CLI text formatter.
 *
 * This file keeps `evaluatePolyProfitProof` (verdict + reasons + report
 * assembly) and re-exports the ENTIRE previous public API, so callers
 * (`src/desk/cli/poly-proof-commands.ts`) and tests are unaffected.
 */
import type { PaperTradeRow } from './sqlite-paper-store';
import {
  PROOF_MIN_DECIDED_TRADES,
  PROOF_MIN_L2_DAYS,
  PROOF_MIN_STATISTICAL_N,
  round2,
  type PolyProfitProofReport,
} from './poly-profit-proof-types';
import { loadAllTradesFromStore, scanObservedL2Coverage } from './poly-profit-proof-io';
import { aggregateProofTrades } from './poly-profit-proof-arm-buckets';

// Re-export the untouched public API surface from the original module path.
export {
  PROOF_MIN_DECIDED_TRADES,
  PROOF_MIN_STATISTICAL_N,
  PROOF_MIN_L2_DAYS,
  type PolyProfitProofVerdict,
  type StrategyArmProofSummary,
  type PolyProfitProofReport,
} from './poly-profit-proof-types';
export { loadAllTradesFromStore, scanObservedL2Coverage } from './poly-profit-proof-io';
export { formatPolyProfitProofReport } from './poly-profit-proof-format';

export function evaluatePolyProfitProof(params: {
  readonly trades: readonly PaperTradeRow[];
  readonly dbPath: string;
  readonly l2Dir: string;
  readonly l2Coverage?: { readonly l2FileCount: number; readonly l2DistinctDays: number };
}): PolyProfitProofReport {
  const { trades, dbPath, l2Dir } = params;
  const { l2FileCount, l2DistinctDays } = params.l2Coverage ?? scanObservedL2Coverage(l2Dir);

  const agg = aggregateProofTrades(trades);

  const modernClosedCount = agg.modernClosedPnls.length;
  const modernCombinedPnl = agg.modernClosedPnl + agg.modernOpenMtm;
  let meanModernClosedPnlUsd: number | null = null;
  let modernClosedLower95Usd: number | null = null;

  if (modernClosedCount > 0) {
    const mean = agg.modernClosedPnl / modernClosedCount;
    meanModernClosedPnlUsd = round2(mean);
    if (modernClosedCount >= PROOF_MIN_STATISTICAL_N) {
      const variance =
        agg.modernClosedPnls.reduce((acc, x) => acc + (x - mean) ** 2, 0) / (modernClosedCount - 1);
      const stdErr = Math.sqrt(variance / modernClosedCount);
      modernClosedLower95Usd = round2(mean - 1.96 * stdErr);
    }
  }

  const reasons: string[] = [];
  if (modernClosedCount < PROOF_MIN_DECIDED_TRADES) {
    reasons.push(
      `Closed PolyKit v3/v4 sample=${modernClosedCount} < ${PROOF_MIN_DECIDED_TRADES} (#POLY-G10.5 resolved OOS floor)`,
    );
  }
  if (l2DistinctDays < PROOF_MIN_L2_DAYS) {
    reasons.push(`Observed L2 coverage=${l2DistinctDays}d (${l2FileCount} file(s)) < ${PROOF_MIN_L2_DAYS}d floor`);
  }
  if (agg.modernUnpricedClosedCount > 0) {
    reasons.push(
      `UNPRICED_CLOSED_TRADES: ${agg.modernUnpricedClosedCount} closed PolyKit trade(s) had null/non-finite pnl and were excluded from statistical variance`,
    );
  }
  if (agg.modernClosedPnl <= 0) {
    reasons.push(`Realized closed PolyKit v3/v4 PnL is $${round2(agg.modernClosedPnl).toFixed(2)}`);
  }
  if (modernCombinedPnl <= 0 && agg.modernClosedPnl > 0) {
    reasons.push(
      `Combined equity (closed $${round2(agg.modernClosedPnl).toFixed(2)} + open MTM $${round2(agg.modernOpenMtm).toFixed(2)}) is $${round2(modernCombinedPnl).toFixed(2)} <= 0`,
    );
  }
  if (
    modernClosedCount >= PROOF_MIN_STATISTICAL_N &&
    agg.modernClosedPnl > 0 &&
    modernClosedLower95Usd !== null &&
    modernClosedLower95Usd <= 0
  ) {
    reasons.push(
      `95% normal CI lower bound per closed trade is $${modernClosedLower95Usd.toFixed(2)} <= $0.00 (edge not statistically distinguishable from zero)`,
    );
  }
  if (agg.modernOpenWithClvCount > 0) {
    reasons.push(
      `Open PolyKit CLV signal: ${agg.modernOpenPositiveClvCount}/${agg.modernOpenWithClvCount} open trades hold positive CLV (MTM $${round2(agg.modernOpenMtm).toFixed(2)})`,
    );
  }
  if (agg.lowEntryEarlyStopLossCount > 0) {
    reasons.push(
      `Diagnostic: ${agg.lowEntryEarlyStopLossCount} closed low-prob (<0.30) tickets exited early before resolution for $${round2(agg.lowEntryEarlyStopLossPnl).toFixed(2)}`,
    );
  }

  let verdict: PolyProfitProofReport['verdict'];
  if (
    modernClosedCount >= PROOF_MIN_DECIDED_TRADES &&
    l2DistinctDays >= PROOF_MIN_L2_DAYS &&
    agg.modernClosedPnl > 0 &&
    modernCombinedPnl > 0 &&
    modernClosedLower95Usd !== null &&
    modernClosedLower95Usd > 0
  ) {
    verdict = 'PROVEN_PROFITABLE';
  } else if (
    (modernClosedCount >= PROOF_MIN_STATISTICAL_N && agg.modernClosedPnl <= 0) ||
    (modernClosedCount >= PROOF_MIN_DECIDED_TRADES && modernCombinedPnl <= 0)
  ) {
    verdict = 'NET_NEGATIVE_STOP_AND_RECALIBRATE';
  } else if (
    modernClosedCount < PROOF_MIN_DECIDED_TRADES &&
    agg.modernClosedPnl > 0 &&
    modernCombinedPnl > 0
  ) {
    verdict = 'EARLY_POSITIVE_UNPROVEN';
  } else {
    verdict = 'INSUFFICIENT_SAMPLE_NOT_YET_PROVEN';
  }

  return {
    dbPath,
    l2Dir,
    l2FileCount,
    l2DistinctDays,
    verdict,
    allActiveClosed: agg.allActiveClosed,
    allActiveUnpricedClosed: agg.allActiveUnpricedClosed,
    allActiveWins: agg.allActiveWins,
    allActiveLosses: agg.allActiveLosses,
    allActiveBreakevens: agg.allActiveBreakevens,
    allActiveClosedPnlUsd: round2(agg.allActiveClosedPnl),
    allActiveOpen: agg.allActiveOpen,
    allActiveOpenMtmPnlUsd: round2(agg.allActiveOpenMtm),
    allActiveCombinedPnlUsd: round2(agg.allActiveClosedPnl + agg.allActiveOpenMtm),
    shadowCount: agg.shadowCount,
    otherModeCount: agg.otherModeCount,
    legacyClosedCount: agg.legacyClosedCount,
    legacyClosedPnlUsd: round2(agg.legacyClosedPnl),
    modernClosedCount,
    modernUnpricedClosedCount: agg.modernUnpricedClosedCount,
    modernWins: agg.modernWins,
    modernLosses: agg.modernLosses,
    modernBreakevens: agg.modernBreakevens,
    modernClosedPnlUsd: round2(agg.modernClosedPnl),
    modernOpenMtmPnlUsd: round2(agg.modernOpenMtm),
    modernCombinedPnlUsd: round2(modernCombinedPnl),
    modernOpenWithClvCount: agg.modernOpenWithClvCount,
    modernOpenPositiveClvCount: agg.modernOpenPositiveClvCount,
    meanModernClosedPnlUsd,
    modernClosedLower95Usd,
    lowEntryEarlyStopLossCount: agg.lowEntryEarlyStopLossCount,
    lowEntryEarlyStopLossPnlUsd: round2(agg.lowEntryEarlyStopLossPnl),
    byStrategy: agg.byStrategy,
    reasons,
  };
}