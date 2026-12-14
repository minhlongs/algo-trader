/**
 * Deterministic sizing + edge-floor helpers for the PolyKit real-time streamer
 * entry gate: per-arm minimum-edge floors (macro-consensus-arb 7%, catalyst-news-lag 6%,
 * barrier-vol-quant 6.5%, smart-money-flow 5.5%) and the PM-03/PM-LIVE-EEAM1/R9N34
 * stake sizing (full Kelly, edge-haircut for short/mid/long-horizon barriers,
 * clamped to [minTradeUsd, min(maxTradeUsd, shGuard.maxStakeUsd)]).
 * Extracted verbatim from poly-realtime-streamer-entry-gate.ts
 * (EVERGREEN-MOD-POLY-REALTIME-STREAMER-ENTRY). Zero LLM, zero network — pure math.
 */
import { clamp, round2 } from './poly-realtime-streamer-quant';
import type { ShortHorizonBarrierGuard } from './poly-realtime-streamer-types';

/**
 * Per-strategy-arm minimum raw-edge floor. Arms with structurally thinner alpha
 * (macro consensus arb, catalyst/news lag, barrier vol quant, smart money flow)
 * require a higher edge than the base floor before an entry is allowed.
 */
export function armMinEdgeFloor(strategyArm: string, baseMinEdge: number): number {
  if (strategyArm === 'macro-consensus-arb') return Math.max(baseMinEdge, 0.07);
  if (strategyArm === 'catalyst-news-lag') return Math.max(baseMinEdge, 0.06);
  // PM-LIVE-WKSF6: barrier-vol-quant floor raised from 6.0% to 6.5% to match the tick gate
  // threshold. The tick gate (engine-tick.ts:236) checks `nEdge * edgeMultiplier < 0.065`
  // using best-ask prices, but the entry gate (entry-gate.ts:251) previously only required
  // 6.0% using VWAP prices. This 0.5pp gap allowed trades with thin edges (6.0-6.5%) to slip
  // through when best-ask edge at tick time was higher than VWAP edge at entry time.
  // `paper-1797096373785-wksf6` (35.6h, NO @ 0.789, 6.0% VWAP edge) passed both gates and
  // stopped at -790bps CLV (-$3.50). Aligning both gates to 6.5% closes this gap.
  // Note: this floor is only binding when the horizon guard is inactive (hoursLeft === null,
  // i.e. unparseable endDate). For guarded barriers (short/mid/long horizon), the 0.5 edge
  // haircut already enforces a 13% raw edge requirement, making the 6.0->6.5 tightening moot.
  if (strategyArm === 'barrier-vol-quant') return Math.max(baseMinEdge, 0.065);
  if (strategyArm === 'smart-money-flow') return Math.max(baseMinEdge, 0.055);
  // PM-LIVE-PQ412: overreaction-fade had no dedicated per-arm edge floor (fell back to
  // bare baseMinEdge=4%), letting `paper-1797227904952-pq412` (overreaction-fade, NO @ 0.749,
  // pYes=0.17, raw edge 8.1%, confidence 0.68, ETH>1500 Dec14 candle-close) enter at full $40
  // and stop out at -1040bps CLV (-$6.60) in 16m. Fading tape moves without a primary oracle
  // is structurally thin alpha (0/2 live); align its floor with macro-consensus-arb (7.0%) so
  // marginal-confidence fades (0.68 -> +2.8% confidence premium -> 9.8% bar) are blocked.
  if (strategyArm === 'overreaction-fade') return Math.max(baseMinEdge, 0.07);
  return baseMinEdge;
}

/**
 * PM-LIVE-F5P2J: fraction of an arm's own edge floor added on top when a signal sits at
 * the bare `minConfidence` bar, ramping linearly to 0 as confidence -> 1.
 *
 * Expressed as a SCALE-FREE RATIO of the arm floor (not an absolute bps constant) so it
 * inherits each arm's existing calibration instead of re-tuning it: catalyst-news-lag
 * 6.0% -> 9.0% at minimum confidence, macro-consensus-arb 7.0% -> 10.5%, etc.
 */
export const CONFIDENCE_EDGE_PREMIUM_AT_MIN = 0.5;

/**
 * PM-LIVE-F5P2J: confidence-scaled edge premium, in probability units (0.03 = 300bps).
 *
 * ROOT CAUSE of `paper-1797180954467-f5p2j` (catalyst-news-lag, NO @ 0.497, stop-loss,
 * pnl -$2.90, clv -370bps): `attemptLiveOrderbookEntry` validates `candidate.confidence`
 * against `minConfidence` and then THROWS IT AWAY — it never influences `requiredEdge` or
 * `targetUsd`. Every other risk dimension in that gate is scaled by a measured quantity
 * (bandit kelly -> stake, horizon guard -> edge haircut, war posture -> minNetEdge,
 * subjective wording -> 9% floor); the single most direct measure of signal quality was the
 * only one with no effect on the bar. The trade carried a marginal-conviction signal (its
 * thesis recorded "3/5 spies", the minimum Sun-Tzu threshold for a taker) plus only 230bps
 * of margin over the 6.0% arm floor, and the entire 830bps modelled edge was consumed by
 * adverse CLV before the exit ladder could act on it: PM-05 early-warning sits at -500bps
 * and `MIN_STOP_LOSS_HOLD_MS` (30m) forbids a stop-loss earlier unless the move is already
 * extreme (-1200bps CLV AND -25% loss ratio).
 *
 * STRUCTURAL MISMATCH: the entry edge floor (600bps) was SMALLER than the adverse CLV the
 * exit ladder forces a position to absorb before any exit is permitted. A signal at the
 * bare confidence bar has, by construction, the largest model-error budget, so it must
 * demand proportionally more edge to compensate.
 *
 * Shape: linear ramp on normalized confidence over [minConfidence, 1].
 *   premium(armFloor, minConfidence) = armFloor * CONFIDENCE_EDGE_PREMIUM_AT_MIN  (max)
 *   premium(armFloor, 1)             = 0                                          (no-op)
 * Monotonically tightening for every confidence >= minConfidence; never loosens.
 *
 * FAIL-CLOSED: a non-finite confidence (unreachable from the live gate, which rejects it
 * earlier) yields the MAXIMUM premium rather than 0, so a corrupted signal can never buy
 * its way past a raised bar.
 */
export function computeConfidenceEdgePremium(
  armFloor: number,
  confidence: number,
  minConfidence: number,
): number {
  if (!Number.isFinite(armFloor) || armFloor <= 0) return 0;
  const lo = Number.isFinite(minConfidence) ? minConfidence : 0.6;
  const span = 1 - lo;
  if (!(span > 0)) return armFloor * CONFIDENCE_EDGE_PREMIUM_AT_MIN;
  const maxPremium = armFloor * CONFIDENCE_EDGE_PREMIUM_AT_MIN;
  if (!Number.isFinite(confidence)) return maxPremium;
  const normalized = clamp(0, 1, (confidence - lo) / span);
  const premium = maxPremium * (1 - normalized);
  return Number.isFinite(premium) && premium > 0 ? premium : 0;
}

/**
 * PM-03 + PM-LIVE-EEAM1 + PM-LIVE-R9N34 stake sizing for an ACTIVE entry.
 * Computes full Kelly from (pWin - entryPrice) / (1 - entryPrice), applies the
 * short/mid/long-horizon barrier edge haircut to the Kelly when the guard flags it,
 * then clamps the stake into [minTradeUsd, min(maxTradeUsd, shGuard.maxStakeUsd)].
 * Returns null when Kelly is non-positive (caller rejects with 'non-positive Kelly').
 */
export function computeActiveSizingUsd(args: {
  pWin: number;
  entryPrice: number;
  bankrollUsd: number;
  banditMult: number;
  minTradeUsd: number;
  maxTradeUsd: number;
  shGuard: ShortHorizonBarrierGuard;
}): number | null {
  const { pWin, entryPrice, bankrollUsd, banditMult, minTradeUsd, maxTradeUsd, shGuard } = args;
  const fullKelly = (pWin - entryPrice) / (1 - entryPrice);
  if (!(fullKelly > 0)) return null;
  // PM-LIVE-R9N34: apply the haircut whenever ANY horizon guard fired (short, mid or
  // long). The previous two-flag check silently skipped the mid-horizon band, so a
  // 40.6h barrier sized on uncut Kelly. edgeMultiplier is already 1 when no guard fired.
  const effectiveKelly =
    shGuard.isShortHorizon || shGuard.isLongHorizon || shGuard.isMidHorizon
      ? fullKelly * shGuard.edgeMultiplier
      : fullKelly;
  const rawTarget = bankrollUsd * 0.25 * banditMult * effectiveKelly;
  // FAIL-CLOSED (EVERGREEN-INVARIANT-POLY-REALTIME-STREAMER-SIZIN): a non-finite bankroll
  // (or banditMult) previously propagated NaN through clamp() — or, for Infinity, an
  // unintentionally uncapped stake — and the caller would size the trade with targetUsd=NaN.
  // Same philosophy as computeConfidenceEdgePremium: a corrupted input must never buy its
  // way past the bar — reject with null ('non-positive Kelly' path at the entry gate).
  if (!Number.isFinite(rawTarget)) return null;
  // Reviewer M-1: clamp bounds must be finite too — a NaN minTradeUsd/maxTradeUsd/
  // maxStakeUsd would leak NaN through clamp() even with a finite rawTarget. maxStakeUsd
  // may legitimately be Infinity (no short-horizon cap), so the cap is accepted when
  // finite OR +Infinity; NaN fails closed.
  const cap = Math.min(maxTradeUsd, shGuard.maxStakeUsd);
  if (!Number.isFinite(minTradeUsd) || !(Number.isFinite(cap) || cap === Infinity)) return null;
  return clamp(minTradeUsd, cap, round2(rawTarget));
}