/**
 * Empirical Evaluator — bridges QuantConnect/Lean-ported analytics
 * (src/shared/analytics/) and PolyKit binary Brier/CLV scoring
 * (src/signal/insights/insight-score-functions.ts) into HarnessProbeMetrics.
 */

import {
  buildPortfolioStatistics,
  buildTradeStatistics,
  type ClosedTrade,
  type EquityPoint,
} from '../../shared/analytics';
import { BinaryMarketBrierClvScorer } from '../../signal/insights/insight-score-functions';
import type { Insight } from '../../signal/insights/insight-types';
import type { HarnessProbeMetrics } from './harness-config-schema';

export interface BinaryInsightObservation {
  insight: Insight;
  closePrice: number;
  nowMs: number;
}

export interface EmpiricalEvaluationInput {
  trades: readonly ClosedTrade[];
  equityCurve?: readonly EquityPoint[];
  binaryInsights?: readonly BinaryInsightObservation[];
}

const brierClvScorer = new BinaryMarketBrierClvScorer();

function finiteOr(value: number | null | undefined, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback;
}

/**
 * Compute deterministic empirical metrics for a candidate harness or strategy:
 * - Sharpe (portfolio Sharpe when equity curve >= 2 points, else per-trade Sharpe)
 * - Win rate & max drawdown from real closed trades / equity curve
 * - Mean Brier score (lower is better) & CLV bps from BinaryMarketBrierClvScorer
 * - Composite empiricalScore = sharpe - 1.5 * maxDrawdown + (1 - brierScore) * 0.5 + clvBonus
 */
export function evaluateTradesEmpirically(
  input: EmpiricalEvaluationInput,
): HarnessProbeMetrics {
  const trades = input.trades.filter((t) => Number.isFinite(t.netPnl));
  const tradeStats = buildTradeStatistics(trades);

  let sharpe = finiteOr(tradeStats.sharpePerTrade, 0);
  let maxDrawdown = 0;

  if (input.equityCurve && input.equityCurve.length >= 2) {
    const portStats = buildPortfolioStatistics([...input.equityCurve]);
    sharpe = finiteOr(portStats.sharpeRatio, sharpe);
    maxDrawdown = Math.min(1, Math.max(0, finiteOr(portStats.maxDrawdown, 0)));
  } else if (trades.length > 0) {
    // Derive peak-to-trough relative drawdown clamped to [0, 1] when no equity curve supplied
    let equity = 1000;
    let peak = equity;
    for (const t of trades) {
      equity += t.netPnl;
      if (equity > peak) peak = equity;
      if (peak > 0) {
        const dd = Math.min(1, Math.max(0, (peak - equity) / peak));
        if (dd > maxDrawdown) maxDrawdown = dd;
      }
    }
  }

  let brierScore: number | undefined;
  let clv: number | undefined;
  if (input.binaryInsights && input.binaryInsights.length > 0) {
    let brierSum = 0;
    let clvSum = 0;
    let count = 0;
    for (const obs of input.binaryInsights) {
      if (!Number.isFinite(obs.closePrice)) continue;
      const scored = brierClvScorer.score(obs.insight, obs.closePrice, obs.nowMs);
      if (scored.brierScore !== null && Number.isFinite(scored.brierScore)) {
        brierSum += scored.brierScore;
        clvSum += finiteOr(scored.clvBps, 0);
        count++;
      }
    }
    if (count > 0) {
      brierScore = Number((brierSum / count).toFixed(6));
      clv = Number((clvSum / count).toFixed(2));
    }
  }

  const brierBonus = brierScore !== undefined ? (1 - Math.min(1, Math.max(0, brierScore))) * 0.5 : 0;
  const clvBonus = clv !== undefined ? Math.max(-0.5, Math.min(0.5, clv / 1000)) : 0;
  const empiricalScore =
    trades.length === 0 && brierScore === undefined
      ? 0
      : Number((sharpe - 1.5 * maxDrawdown + brierBonus + clvBonus).toFixed(6));

  return {
    empiricalScore,
    sharpe: Number(sharpe.toFixed(6)),
    brierScore,
    clv,
    winRate: Number(finiteOr(tradeStats.winRate, 0).toFixed(6)),
    maxDrawdown: Number(maxDrawdown.toFixed(6)),
    sampleCount: trades.length,
  };
}
