/**
 * Quant primitives for the PolyKit real-time streamer family: PM-03 short-horizon
 * barrier guard constants/resolver, expiry-hours helper, normal CDF, crypto
 * barrier spec parsing and first-passage probability, plus shared numeric
 * clamp/round helpers. Extracted verbatim from poly-realtime-streamer.ts
 * (EVERGREEN-MOD-POLY-REALTIME-STREAMER). Pure math — no I/O.
 */
import {
  BGK_CONTINUITY_BETA,
  computeAnchoredAnnualizedVol,
  studentT5Cdf,
  type AnchoredVolInput,
} from './poly-barrier-vol-anchor';
import type {
  CryptoBarrierSpec,
  EntryCandidate,
  ShortHorizonBarrierGuard,
} from './poly-realtime-streamer-types';

/**
 * PM-03 guard: hard stake cap for short-horizon (<24h) barrier entries.
 * Zero-drift Brownian `sigma1m` first-passage math overestimates OTM barrier
 * touch probability under <24h horizons because it ignores fat-tail jump risk
 * (the `2l96a` ETH $1500/15.7h trade sized $41.41 -> -$24.60). Cap short-horizon
 * stakes at $20 so a single jump cannot breach the daily drawdown halt.
 */
export const SHORT_HORIZON_BARRIER_MAX_USD = 20;

/** Horizon (hours) below which a barrier entry is treated as jump-risk dominated. */
export const SHORT_HORIZON_BARRIER_HOURS = 24;

/**
 * Fat-tail edge haircut applied to short-horizon barrier candidates.
 * `computeCryptoBarrierProbYes` assumes continuous zero-drift Brownian motion;
 * real crypto exhibits jump risk that inflates the true touch probability of
 * OTM barriers. Shrink the modelled edge by this fraction before sizing so the
 * Kelly stake reflects residual (post-jump) edge rather than raw model edge.
 */
export const SHORT_HORIZON_BARRIER_EDGE_HAIRCUT = 0.5;

/**
 * PM-LIVE-EEAM1 guard: horizon (hours) at or above which a barrier entry is treated as
 * long-horizon with unreliable Brownian motion model probabilities.
 * Zero-drift assumption breaks down over >=48h horizons where:
 *   - Low sigma1m (0.051%) underestimates true jump risk accumulation
 *   - Model uncertainty compounds over longer time windows
 *   - The `paper-1797033637125-eeam1` NO entry at 0.6433 (53h left) stopped at -1133bps CLV
 * Long-horizon barriers get a 50% edge haircut (symmetric to PM-03 short-horizon guard)
 * to account for model unreliability over extended timeframes.
 *
 * PM-LIVE-WVEOD fix: the threshold is inclusive (`>= 48`, not `> 48`) AND carries
 * a 0.05h (3-minute) tolerance band. The `paper-1797051698231-wveod` NO entry at
 * 0.6218 reported "48.0h left" via `toFixed(1)` while its true remaining time was
 * 47.9727h (endDate 2026-12-14T05:00:00Z from Gamma) — inside the old strict
 * `> 48` boundary it could never be guarded, so the full 8.1% raw model edge
 * passed the 6.5% gate uncut and the position was stopped at -518bps CLV (-$3.25).
 * A point-exact `>= 48` would still miss 47.97h; the tolerance band guarantees any
 * horizon that ROUNDS to >=48.0h at one decimal is guarded. The band is far below
 * the 24h short-horizon threshold, so no candidate can satisfy both guards.
 */
export const LONG_HORIZON_BARRIER_HOURS = 48;

/**
 * PM-LIVE-WVEOD tolerance (hours) subtracted from the long-horizon threshold so a
 * candidate whose hoursLeft rounds to 48.0h at one decimal (thesis display format)
 * is guarded even when its true value sits a few minutes below the boundary.
 */
export const LONG_HORIZON_BARRIER_TOLERANCE_HOURS = 0.05;

/**
 * PM-LIVE-EEAM1 guard: edge haircut applied to long-horizon (>=48h) barrier candidates.
 * Symmetric to SHORT_HORIZON_BARRIER_EDGE_HAIRCUT (0.5) — shrinks modelled edge by 50%
 * before sizing/gating so the Kelly stake reflects residual (post-model-error) edge.
 * The `paper-1797033637125-eeam1` trade had 12.4% raw edge; after 50% haircut = 6.2%,
 * which falls below the 6.5% standard threshold and would have been blocked.
 */
export const LONG_HORIZON_BARRIER_EDGE_HAIRCUT = 0.5;

/**
 * PM-LIVE-R9N34 guard: horizon (hours) at or above which a barrier entry enters the
 * "mid-horizon dead zone" — the band between the short-horizon (<24h) guard and the
 * long-horizon (>=48h) guard that previously carried NO model-error haircut at all.
 *
 * Ledger evidence: `paper-1797078251960-r9n34` (barrier-vol-quant, NO @ 0.5834, 40.6h
 * left, ETH spot $1465.36, sigma1m 0.032%, barrier $1500 ABOVE) passed the 6.5% tick
 * gate on a 9.0% raw model edge with edgeMultiplier = 1 (neither guard fired), then
 * stopped at -784bps CLV (-$3.52). At 40.6h the zero-drift Brownian first-passage
 * probability is still dominated by model error: sigma1m is a 180-minute realized
 * sample that cannot see regime jumps, and the 0.35 annual-vol floor understates
 * true 40h+ jump risk. A 50% haircut (symmetric to both existing guards) drops the
 * 9.0% raw edge to 4.5%, below the 6.5% gate — the entry is correctly blocked.
 */
export const MID_HORIZON_BARRIER_HOURS = 24;

/**
 * PM-LIVE-R9N34 edge haircut applied to mid-horizon (24h <= hoursLeft < 47.95h)
 * barrier candidates. Symmetric to the short/long-horizon haircuts (0.5) so the
 * entire barrier horizon spectrum is guarded, not just the two extremes.
 */
export const MID_HORIZON_BARRIER_EDGE_HAIRCUT = 0.5;

/**
 * Resolve remaining hours-to-expiry for an entry candidate from `endDateIso`.
 * Returns null when the date is missing/unparseable (guard stays inactive).
 */
export function candidateHoursLeft(endDateIso: string | null, now: number): number | null {
  if (!endDateIso) return null;
  const endMs = Date.parse(endDateIso);
  if (!Number.isFinite(endMs)) return null;
  return (endMs - now) / 3_600_000;
}

/**
 * Resolve the PM-03 short-horizon barrier guard for a candidate.
 * A candidate is short-horizon when its strategy arm is `barrier-vol-quant`
 * (or trigger source `ws-barrier-quant`) AND `hoursLeft < 24`.
 *
 * PM-LIVE-EEAM1 extension: also exposes `isLongHorizon` flag for barriers >=48h
 * where Brownian motion model probabilities become unreliable. Long-horizon barriers
 * get a 50% edge haircut (symmetric to short-horizon guard) to account for model error.
 * PM-LIVE-WVEOD: the long-horizon comparison is inclusive (`>=`) with a 0.05h
 * tolerance band, so a candidate at 47.97h (which displays as "48.0h" via
 * toFixed(1)) is guarded identically to 48.1h — the strict `>` boundary let
 * `paper-1797051698231-wveod` slip through uncut and stop at -518bps CLV.
 *
 * PM-LIVE-R9N34: adds `isMidHorizon` for the 24h <= hoursLeft < 47.95h band that
 * neither existing guard covered. `paper-1797078251960-r9n34` (40.6h, 9.0% raw
 * edge, edgeMultiplier = 1) passed the tick gate uncut and stopped at -784bps CLV.
 * The mid-horizon guard applies the same 50% haircut, dropping that edge to 4.5%
 * (below the 6.5% gate) so the losing pattern can no longer re-enter.
 */
export function resolveShortHorizonBarrierGuard(
  candidate: EntryCandidate,
  now: number,
): ShortHorizonBarrierGuard {
  const isBarrier =
    candidate.strategyArm.trim().toLowerCase() === 'barrier-vol-quant' ||
    candidate.triggerSource === 'ws-barrier-quant';
  const hoursLeft = candidateHoursLeft(candidate.endDateIso, now);
  const isShortHorizon = isBarrier && hoursLeft !== null && hoursLeft < SHORT_HORIZON_BARRIER_HOURS;
  const isLongHorizon =
    isBarrier &&
    hoursLeft !== null &&
    hoursLeft >= LONG_HORIZON_BARRIER_HOURS - LONG_HORIZON_BARRIER_TOLERANCE_HOURS;
  // PM-LIVE-R9N34: mid-horizon = barrier, not short, not long, hoursLeft known.
  // Equivalent to 24h <= hoursLeft < 47.95h given the two guards above.
  const isMidHorizon =
    isBarrier &&
    hoursLeft !== null &&
    !isShortHorizon &&
    !isLongHorizon;

  // PM-03: short-horizon gets 50% haircut + $20 stake cap
  // PM-LIVE-EEAM1: long-horizon gets 50% haircut (no stake cap, but reduced edge)
  // PM-LIVE-R9N34: mid-horizon gets 50% haircut (closes the dead zone)
  let edgeMultiplier = 1;
  if (isShortHorizon) {
    edgeMultiplier = 1 - SHORT_HORIZON_BARRIER_EDGE_HAIRCUT;
  } else if (isLongHorizon) {
    edgeMultiplier = 1 - LONG_HORIZON_BARRIER_EDGE_HAIRCUT;
  } else if (isMidHorizon) {
    edgeMultiplier = 1 - MID_HORIZON_BARRIER_EDGE_HAIRCUT;
  }

  return {
    isShortHorizon,
    isLongHorizon,
    isMidHorizon,
    hoursLeft,
    edgeMultiplier,
    maxStakeUsd: isShortHorizon ? SHORT_HORIZON_BARRIER_MAX_USD : Number.POSITIVE_INFINITY,
  };
}

/** Standard normal CDF via Abramowitz & Stegun rational approximation (|err| < 7.5e-8). */
export function normCdf(x: number): number {
  const sign = x < 0 ? -1 : 1;
  const ax = Math.abs(x) / Math.SQRT2;
  const t = 1 / (1 + 0.3275911 * ax);
  const poly =
    (((((1.061405429 * t - 1.453152027) * t + 1.421413741) * t - 0.284496736) * t + 0.254829592) *
      t);
  const erf = 1 - poly * Math.exp(-ax * ax);
  return 0.5 * (1 + sign * erf);
}

/** Parse unambiguous single-asset BTC/ETH/SOL barrier or expiry price-target markets. */
export function parseCryptoBarrierSpec(
  question: string,
  description: string,
  endDateIso: string | null,
  nowMs = Date.now(),
): CryptoBarrierSpec | null {
  if (!endDateIso) return null;
  const endMs = Date.parse(endDateIso);
  if (!Number.isFinite(endMs) || endMs <= nowMs + 15 * 60_000) return null;
  const hoursLeft = (endMs - nowMs) / 3_600_000;
  if (hoursLeft > 45 * 24) return null;

  const qLower = question.toLowerCase();
  if (/\b(etf|microstrategy|strategy inc|mstr|dominance|market cap|all-time high|ath|flippen)\b/i.test(qLower)) {
    return null;
  }

  const hasBtc = /\b(bitcoin|btc)\b/i.test(qLower);
  const hasEth = /\b(ethereum|eth)\b/i.test(qLower);
  const hasSol = /\b(solana|sol)\b/i.test(qLower);
  const matchCount = Number(hasBtc) + Number(hasEth) + Number(hasSol);
  if (matchCount !== 1) return null;
  const asset: 'BTC' | 'ETH' | 'SOL' = hasBtc ? 'BTC' : hasEth ? 'ETH' : 'SOL';

  const priceMatch = question.match(/\$\s*([0-9][0-9,]*(?:\.[0-9]+)?)\s*([kK])?/);
  if (!priceMatch) return null;
  const rawNum = Number(priceMatch[1].replace(/,/g, ''));
  if (!Number.isFinite(rawNum) || rawNum <= 0) return null;
  const strike = priceMatch[2] ? rawNum * 1000 : rawNum;

  const sanityBounds: Record<'BTC' | 'ETH' | 'SOL', [number, number]> = {
    BTC: [5_000, 500_000],
    ETH: [200, 30_000],
    SOL: [5, 2_500],
  };
  const [minS, maxS] = sanityBounds[asset];
  if (strike < minS || strike > maxS) return null;

  const isBelow = /\b(below|under|dip to|drop to|fall below|less than|<=|<)\b/i.test(qLower);
  const isAbove = /\b(above|over|reach|hit|exceed|greater than|at least|>=|>)\b/i.test(qLower);
  if (isBelow === isAbove) return null;

  const combined = `${question}\n${description}`;
  const isTouchBarrier = /\b(reach|hit|dip to|drop to|1[- ]minute candle|any candle|1m)\b/i.test(combined);

  return {
    asset,
    strike,
    direction: isAbove ? 'ABOVE' : 'BELOW',
    hoursLeft,
    isTouchBarrier,
  };
}

/**
 * Compute real-time first-passage barrier or terminal expiry YES probability from
 * live spot price and 1-minute realized volatility. Returns null if spot has already
 * touched the barrier (deferring to Qwen 4 + historical candle audit).
 */
export function computeCryptoBarrierProbYes(
  spec: CryptoBarrierSpec,
  spotPrice: number,
  sigma1m: number,
  volAnchor?: Omit<AnchoredVolInput, 'sigma1m'>,
): number | null {
  if (!(spotPrice > 0) || !(spec.strike > 0) || !(sigma1m > 0) || !(spec.hoursLeft > 0)) {
    return null;
  }

  const anchored = volAnchor ? computeAnchoredAnnualizedVol({ sigma1m, ...volAnchor }) : null;
  // When volAnchor is active, use exact Student-t (dof=5) CDF on the variance-matched
  // blended base volatility (avoiding multiply-clamp-divide distortion) + BGK 1m continuity shift.
  const baseAnnualVol = anchored
    ? anchored.blendedBaseAnnualVol
    : Math.min(1.5, Math.max(0.35, sigma1m * Math.sqrt(525_600)));
  const sigmaT = baseAnnualVol * Math.sqrt(spec.hoursLeft / 8_760);
  if (!(sigmaT > 0.002)) return null;

  const tailCdf = (z: number): number =>
    anchored ? studentT5Cdf(z * Math.sqrt(5 / 3)) : normCdf(z);

  if (spec.isTouchBarrier) {
    if (
      (spec.direction === 'ABOVE' && spotPrice >= spec.strike) ||
      (spec.direction === 'BELOW' && spotPrice <= spec.strike)
    ) {
      return null;
    }
    const rawLogDist = Math.abs(Math.log(spotPrice / spec.strike));
    // Broadie-Glasserman-Kou discrete 1m monitoring continuity shift: beta * sigma * sqrt(dt)
    const bgkShift = anchored ? BGK_CONTINUITY_BETA * (baseAnnualVol / Math.sqrt(525_600)) : 0;
    const logDist = rawLogDist + bgkShift;
    const pTouch = 2 * tailCdf(-logDist / sigmaT);
    return Number(Math.min(0.95, Math.max(0.05, pTouch)).toFixed(4));
  }

  const d2 = (Math.log(spotPrice / spec.strike) - 0.5 * sigmaT * sigmaT) / sigmaT;
  const pAbove = tailCdf(d2);
  const pYes = spec.direction === 'ABOVE' ? pAbove : 1 - pAbove;
  return Number(Math.min(0.95, Math.max(0.05, pYes)).toFixed(4));
}

export function clamp(minVal: number, maxVal: number, val: number): number {
  return Math.min(maxVal, Math.max(minVal, val));
}

export function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

export function round4(n: number): number {
  return Math.round(n * 10_000) / 10_000;
}
