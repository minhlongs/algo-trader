/**
 * Deterministic sizing + edge-floor helpers for the PolyKit real-time streamer
 * entry gate: per-arm minimum-edge floors (macro-consensus-arb 7%, catalyst-news-lag /
 * barrier-vol-quant 6%, smart-money-flow 5.5%) and the PM-03/PM-LIVE-EEAM1 stake
 * sizing (full Kelly, edge-haircut for short/long-horizon barriers, clamped to
 * [minTradeUsd, min(maxTradeUsd, shGuard.maxStakeUsd)]).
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
  if (strategyArm === 'catalyst-news-lag' || strategyArm === 'barrier-vol-quant') {
    return Math.max(baseMinEdge, 0.06);
  }
  if (strategyArm === 'smart-money-flow') return Math.max(baseMinEdge, 0.055);
  return baseMinEdge;
}

/**
 * PM-03 + PM-LIVE-EEAM1 stake sizing for an ACTIVE entry.
 * Computes full Kelly from (pWin - entryPrice) / (1 - entryPrice), applies the
 * short/long-horizon barrier edge haircut to the Kelly when the guard flags it,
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
  const effectiveKelly =
    shGuard.isShortHorizon || shGuard.isLongHorizon ? fullKelly * shGuard.edgeMultiplier : fullKelly;
  const rawTarget = bankrollUsd * 0.25 * banditMult * effectiveKelly;
  return clamp(minTradeUsd, Math.min(maxTradeUsd, shGuard.maxStakeUsd), round2(rawTarget));
}