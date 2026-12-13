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
  // Fail-closed NaN guard: clamp(NaN, ...) = NaN (Math.min/max propagate NaN), which would
  // leak null/NaN microYes & spread into the transfer engine's edge math. NaN price → 0.5
  // neutral anchor on BOTH sides (symmetric: a missing ask must not ride the bid at full weight).
  const safeBid = clamp(Number.isFinite(bid) ? bid : 0.5, 0.005, 0.995);
  // Crossed book (ask < bid) collapses to ask == bid (spread 0) — preserves the
  // pre-existing conservative repair; only the NaN-ask anchor changed (0.5, not bid).
  const safeAsk = clamp(Math.max(Number.isFinite(ask) ? ask : 0.5, safeBid), 0.005, 0.995);
  const spread = r4(safeAsk - safeBid);
  // Clamp sizes at coercion: huge finite sizes (1e308) overflow the micro numerator
  // (bid*qAsk + ask*qBid → Infinity; Infinity/Infinity → NaN) and the depth sum.
  const sizeCap = Number.MAX_SAFE_INTEGER;
  const qBid =
    Number.isFinite(Number(bidSizeUsd)) && Number(bidSizeUsd) > 0
      ? Math.min(Number(bidSizeUsd), sizeCap)
      : 0;
  const qAsk =
    Number.isFinite(Number(askSizeUsd)) && Number(askSizeUsd) > 0
      ? Math.min(Number(askSizeUsd), sizeCap)
      : 0;

  if (qBid > 0 && qAsk > 0) {
    const micro = (safeBid * qAsk + safeAsk * qBid) / (qBid + qAsk);
    return {
      microYes: r4(clamp(micro, safeBid, safeAsk)),
      spread,
      // Sizes are pre-clamped to sizeCap, but the sum can still overflow to Infinity;
      // floor the reported depth at Number.MAX_SAFE_INTEGER (JSON-safe).
      depthUsd: Math.min(qBid + qAsk, sizeCap),
      spreadPenaltyBps: 0,
      usedFallbackMid: false,
    };
  }

  return {
    microYes: r4((safeBid + safeAsk) / 2),
    spread,
    depthUsd: Math.min(Math.max(100, qBid + qAsk), sizeCap),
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

  // Math.max(5000, NaN) = NaN → every freshness factor NaN → all weights NaN → fairProbYes null.
  // Non-finite halfLifeMs falls back to the 30s default (fail-open on config, never on data).
  const requestedHalfLife = opts.halfLifeMs ?? 30_000;
  const halfLifeMs = Math.max(5_000, Number.isFinite(requestedHalfLife) ? requestedHalfLife : 30_000);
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
    // NaN basisBuffer would poison the running max (Math.max propagates NaN → JSON null),
    // silently disabling the basis-buffer safety floor downstream. Non-finite → 0.
    maxBasisBufferBps = Math.max(
      maxBasisBufferBps,
      Number.isFinite(verdict.basisBufferBps) ? verdict.basisBufferBps : 0,
    );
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
  // NaN threshold made `score >= NaN` always false → veto silently disabled. Non-finite → default.
  const requestedThreshold = opts.vetoThreshold ?? 0.65;
  const vetoThreshold = Number.isFinite(requestedThreshold) ? requestedThreshold : 0.65;
  const rawObi = Number.isFinite(target.yesObi4c) ? target.yesObi4c : 0;
  const rawVel = Number.isFinite(refVelocityBpsPerMin) ? refVelocityBpsPerMin : 0;
  const sideObi = side === 'YES' ? rawObi : -rawObi;
  const sideRefVel = side === 'YES' ? rawVel : -rawVel;
  // NaN/Infinity spread or size would poison the thin-wide trigger (NaN comparisons false →
  // trigger silently skipped; Infinity depth → phantom-safe). Non-finite spread → 0 disables
  // the spread leg (spread > 0.04 false); non-finite/negative sizes → 0 keep depth < 400 true,
  // so a corrupted book with a valid wide spread still fires the trigger fail-closed.
  const spread = Number.isFinite(target.yesAsk) && Number.isFinite(target.yesBid)
    ? Math.max(0, target.yesAsk - target.yesBid)
    : 0;
  const depth =
    (Number.isFinite(target.yesBidSizeUsd) ? Math.max(0, target.yesBidSizeUsd) : 0) +
    (Number.isFinite(target.yesAskSizeUsd) ? Math.max(0, target.yesAskSizeUsd) : 0);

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
