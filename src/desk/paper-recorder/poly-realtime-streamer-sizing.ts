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
  return baseMinEdge;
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
  return clamp(minTradeUsd, Math.min(maxTradeUsd, shGuard.maxStakeUsd), round2(rawTarget));
}