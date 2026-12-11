/**
 * poly-cross-venue-microprice.ts — Pure Non-Candle L2 Microprice & Toxicity Math (< 150 LOC).
 *
 * Computes volume-weighted L2 microprice, liquidity/freshness-weighted cross-venue composite
 * fair probability, and microstructure adverse-selection toxicity without OHLCV/candles.
 */

import type {
  EquivalenceVerdict,
  MicrostructureToxicityReport,
  PolymarketTargetBook,
  VenueL2Quote,
} from './poly-cross-venue-types';

const clamp = (v: number, lo: number, hi: number): number => Math.max(lo, Math.min(hi, v));
const r4 = (v: number): number => Math.round(v * 10_000) / 10_000;

export interface MicropriceQuoteResult {
  microYes: number;
  spread: number;
  depthUsd: number;
  spreadPenaltyBps: number;
  usedFallbackMid: boolean;
}

/**
 * Volume-weighted L2 microprice: (P_bid * Q_ask + P_ask * Q_bid) / (Q_bid + Q_ask).
 * Falls back to midpoint with explicit spread penalty when public REST omits top-of-book size.
 */
export function computeVenueMicroprice(
  bid: number,
  ask: number,
  bidSizeUsd?: number | null,
  askSizeUsd?: number | null,
): MicropriceQuoteResult {
  const safeBid = clamp(bid, 0.005, 0.995);
  const safeAsk = clamp(Math.max(ask, safeBid), 0.005, 0.995);
  const spread = r4(safeAsk - safeBid);
  const qBid = Number.isFinite(Number(bidSizeUsd)) && Number(bidSizeUsd) > 0 ? Number(bidSizeUsd) : 0;
  const qAsk = Number.isFinite(Number(askSizeUsd)) && Number(askSizeUsd) > 0 ? Number(askSizeUsd) : 0;

  if (qBid > 0 && qAsk > 0) {
    const micro = (safeBid * qAsk + safeAsk * qBid) / (qBid + qAsk);
    return {
      microYes: r4(clamp(micro, safeBid, safeAsk)),
      spread,
      depthUsd: qBid + qAsk,
      spreadPenaltyBps: 0,
      usedFallbackMid: false,
    };
  }

  return {
    microYes: r4((safeBid + safeAsk) / 2),
    spread,
    depthUsd: Math.max(100, qBid + qAsk),
    spreadPenaltyBps: Math.round(spread * 5_000),
    usedFallbackMid: true,
  };
}

export interface VerifiedReferenceInput {
  quote: VenueL2Quote;
  verdict: EquivalenceVerdict;
}

/**
 * Liquidity- & freshness-weighted composite fair probability across verified reference venues:
 *   w_i = (depthUsd_i / max(spread_i, 0.005)) * exp(-ageMs_i / halfLifeMs) * reliability_i
 */
export function computeCompositeFairValue(
  verifiedRefs: readonly VerifiedReferenceInput[],
  nowMs: number,
  opts: { halfLifeMs?: number } = {},
): {
  fairProbYes: number | null;
  maxBasisBufferBps: number;
  weightedVelocityBpsPerMin: number;
  totalSpreadPenaltyBps: number;
} {
  if (verifiedRefs.length === 0) {
    return { fairProbYes: null, maxBasisBufferBps: 0, weightedVelocityBpsPerMin: 0, totalSpreadPenaltyBps: 0 };
  }

  const halfLifeMs = Math.max(5_000, opts.halfLifeMs ?? 30_000);
  let wSum = 0;
  let probWeighted = 0;
  let velWeighted = 0;
  let penaltyWeighted = 0;
  let maxBasisBufferBps = 0;

  for (const { quote, verdict } of verifiedRefs) {
    if (!verdict.equivalent) continue;
    const mp = computeVenueMicroprice(quote.yesBid, quote.yesAsk, quote.yesBidSizeUsd, quote.yesAskSizeUsd);
    const ageMs = Math.max(0, nowMs - quote.observedAtMs);
    const freshness = Math.exp(-ageMs / halfLifeMs);
    const reliability = clamp(quote.reliability ?? 0.9, 0.1, 1.0);
    const weight = (mp.depthUsd / Math.max(mp.spread, 0.005)) * freshness * reliability;
    if (weight <= 0 || !Number.isFinite(weight)) continue;

    const safeVel = Number.isFinite(Number(quote.velocityBpsPerMin)) ? Number(quote.velocityBpsPerMin) : 0;
    wSum += weight;
    probWeighted += weight * mp.microYes;
    velWeighted += weight * safeVel;
    penaltyWeighted += weight * mp.spreadPenaltyBps;
    maxBasisBufferBps = Math.max(maxBasisBufferBps, verdict.basisBufferBps);
  }

  if (wSum <= 0) {
    return { fairProbYes: null, maxBasisBufferBps: 0, weightedVelocityBpsPerMin: 0, totalSpreadPenaltyBps: 0 };
  }

  return {
    fairProbYes: r4(clamp(probWeighted / wSum, 0.01, 0.99)),
    maxBasisBufferBps,
    weightedVelocityBpsPerMin: Math.round((velWeighted / wSum) * 10) / 10,
    totalSpreadPenaltyBps: Math.round(penaltyWeighted / wSum),
  };
}

/**
 * Deterministic non-candle adverse-selection toxicity score in [0, 1].
 * Vetoes entry when >= vetoThreshold (default 0.65) to avoid toxic pick-offs.
 */
export function computeMicrostructureToxicity(
  target: PolymarketTargetBook,
  side: 'YES' | 'NO',
  refVelocityBpsPerMin: number,
  opts: { vetoThreshold?: number } = {},
): MicrostructureToxicityReport {
  const vetoThreshold = opts.vetoThreshold ?? 0.65;
  const rawObi = Number.isFinite(target.yesObi4c) ? target.yesObi4c : 0;
  const rawVel = Number.isFinite(refVelocityBpsPerMin) ? refVelocityBpsPerMin : 0;
  const sideObi = side === 'YES' ? rawObi : -rawObi;
  const sideRefVel = side === 'YES' ? rawVel : -rawVel;
  const spread = Math.max(0, target.yesAsk - target.yesBid);
  const depth = target.yesBidSizeUsd + target.yesAskSizeUsd;

  let score = 0;
  const reasons: string[] = [];

  if (sideObi <= -0.35) {
    score += 0.35;
    reasons.push(`adverse_obi(${sideObi.toFixed(2)})`);
  }
  if (
    target.tapeDominantSide &&
    target.tapeDominantSide !== 'NEUTRAL' &&
    target.tapeDominantSide !== side &&
    Math.abs(target.tapeImbalance ?? 0) >= 0.3
  ) {
    score += 0.3;
    reasons.push(`adverse_tape(${target.tapeDominantSide}:${(target.tapeImbalance ?? 0).toFixed(2)})`);
  }
  if (sideRefVel <= -40) {
    score += 0.35;
    reasons.push(`ref_reversing(${sideRefVel.toFixed(1)}bps/m)`);
  }
  if (spread > 0.04 && depth < 400) {
    score += 0.2;
    reasons.push(`thin_wide_spread(${(spread * 100).toFixed(1)}c/$${Math.round(depth)})`);
  }

  const toxicityScore = Math.round(clamp(score, 0, 1) * 100) / 100;
  return {
    toxicityScore,
    veto: toxicityScore >= vetoThreshold,
    reasons,
  };
}
