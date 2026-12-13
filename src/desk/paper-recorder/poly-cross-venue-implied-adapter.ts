/**
 * poly-cross-venue-implied-adapter.ts — Non-Candle Implied-Probability Reference Adapter (< 190 LOC).
 *
 * Normalizes Deribit implied volatility and CEX barrier options into VenueL2Quote format
 * for cross-venue price-transfer engine. Zero OHLCV/candle/technical-indicator dependencies.
 */

import type { VenueL2Quote } from './poly-cross-venue-types';

const r4 = (v: number): number => Math.round(v * 10_000) / 10_000;

/** Finite non-negative depth or null (aligns with finitePositiveDepth convention in poly-cross-venue-scout.ts). */
const finiteNonNegativeSize = (v: number | null | undefined): number | null =>
  Number.isFinite(v as number) && (v as number) >= 0 ? (v as number) : null;

/** Finite close time or null (NaN/undefined closeTimeMs must not leak into VenueL2Quote). */
const finiteCloseTime = (v: number | null | undefined): number | null =>
  Number.isFinite(v as number) ? (v as number) : null;

/** Finite velocity or 0 default (NaN must not propagate into drift consumers). */
const finiteVelocity = (v: number | undefined): number =>
  Number.isFinite(v as number) ? (v as number) : 0;

/**
 * Deribit implied volatility option pricing input (no candles, pure Greeks).
 */
export interface DeribitImpliedInput {
  /** Deribit instrument symbol, e.g. "BTC_USDC-31DEC25-100000-C". */
  symbol: string;
  /** Market title matching Polymarket contract description. */
  title: string;
  /** Implied probability of finishing in-the-money (0..1). */
  impliedProbYes: number;
  /** Bid price for YES outcome (0..1). */
  yesBid: number;
  /** Ask price for YES outcome (0..1). */
  yesAsk: number;
  /** Top-of-book YES bid depth in USD. */
  yesBidSizeUsd?: number | null;
  /** Top-of-book YES ask depth in USD. */
  yesAskSizeUsd?: number | null;
  /** Timestamp when quote was observed (epoch ms). */
  observedAtMs: number;
  /** Scheduled market close / settlement cutoff (epoch ms). */
  closeTimeMs: number | null;
  /** Recent reference-venue microprice drift in bps/min (+ = moving toward YES). */
  velocityBpsPerMin?: number;
}

/**
 * CEX barrier option pricing input (no candles, pure Greeks).
 */
export interface CexBarrierImpliedInput {
  /** CEX instrument identifier, e.g. "BINANCE_BTCUSD_BARRIER_100K_APR25". */
  symbol: string;
  /** Market title matching Polymarket contract description. */
  title: string;
  /** Barrier probability from CEX pricing engine (0..1). */
  barrierProbYes: number;
  /** Bid price for YES outcome (0..1). */
  yesBid: number;
  /** Ask price for YES outcome (0..1). */
  yesAsk: number;
  /** Top-of-book YES bid depth in USD. */
  yesBidSizeUsd?: number | null;
  /** Top-of-book YES ask depth in USD. */
  yesAskSizeUsd?: number | null;
  /** Timestamp when quote was observed (epoch ms). */
  observedAtMs: number;
  /** Scheduled market close / settlement cutoff (epoch ms). */
  closeTimeMs: number | null;
  /** Recent reference-venue microprice drift in bps/min (+ = moving toward YES). */
  velocityBpsPerMin?: number;
}

/**
 * Normalizes Deribit implied volatility into VenueL2Quote format.
 * Enforces strict freshness validation (rejects quotes older than 120s).
 * Note: impliedProbYes is validated for sanity but not surfaced in VenueL2Quote (bid/ask passthrough).
 */
export function normalizeDeribitImplied(
  input: DeribitImpliedInput,
  nowMs: number,
  maxQuoteAgeMs: number = 120_000,
): VenueL2Quote | null {
  if (!Number.isFinite(nowMs) || !Number.isFinite(input.observedAtMs) || !Number.isFinite(maxQuoteAgeMs) || maxQuoteAgeMs <= 0) {
    return null;
  }
  const ageMs = nowMs - input.observedAtMs;
  if (ageMs < 0 || ageMs > maxQuoteAgeMs) return null;

  if (
    !Number.isFinite(input.impliedProbYes) ||
    input.impliedProbYes <= 0 ||
    input.impliedProbYes >= 1 ||
    !Number.isFinite(input.yesBid) ||
    !Number.isFinite(input.yesAsk) ||
    input.yesBid <= 0 ||
    input.yesAsk >= 1 ||
    input.yesAsk < input.yesBid
  ) {
    return null;
  }

  // Post-r4 re-validation: 4-decimal rounding can push yesAsk to 1.0, round
  // yesBid down to 0, or collapse the book onto a crossed/zero-spread quote.
  // Reject rather than emit an invalid book.
  const yesBid = r4(input.yesBid);
  const yesAsk = r4(input.yesAsk);
  if (yesBid <= 0 || yesAsk >= 1 || yesAsk <= yesBid) return null;

  return {
    venue: 'deribit_implied',
    contractId: input.symbol,
    title: input.title,
    yesBid,
    yesAsk,
    yesBidSizeUsd: finiteNonNegativeSize(input.yesBidSizeUsd),
    yesAskSizeUsd: finiteNonNegativeSize(input.yesAskSizeUsd),
    observedAtMs: input.observedAtMs,
    closeTimeMs: finiteCloseTime(input.closeTimeMs),
    oracleClass: 'EXCHANGE_INDEX',
    reliability: 0.9,
    velocityBpsPerMin: finiteVelocity(input.velocityBpsPerMin),
  };
}

/**
 * Normalizes CEX barrier option pricing into VenueL2Quote format.
 * Enforces strict freshness validation (rejects quotes older than 120s).
 * Note: barrierProbYes is validated for sanity but not surfaced in VenueL2Quote (bid/ask passthrough).
 */
export function normalizeCexBarrierImplied(
  input: CexBarrierImpliedInput,
  nowMs: number,
  maxQuoteAgeMs: number = 120_000,
): VenueL2Quote | null {
  if (!Number.isFinite(nowMs) || !Number.isFinite(input.observedAtMs) || !Number.isFinite(maxQuoteAgeMs) || maxQuoteAgeMs <= 0) {
    return null;
  }
  const ageMs = nowMs - input.observedAtMs;
  if (ageMs < 0 || ageMs > maxQuoteAgeMs) return null;

  if (
    !Number.isFinite(input.barrierProbYes) ||
    input.barrierProbYes <= 0 ||
    input.barrierProbYes >= 1 ||
    !Number.isFinite(input.yesBid) ||
    !Number.isFinite(input.yesAsk) ||
    input.yesBid <= 0 ||
    input.yesAsk >= 1 ||
    input.yesAsk < input.yesBid
  ) {
    return null;
  }

  // Post-r4 re-validation (mirrors Deribit path): reject books that round to
  // yesBid <= 0, yesAsk >= 1, or a crossed/zero-spread quote.
  const yesBid = r4(input.yesBid);
  const yesAsk = r4(input.yesAsk);
  if (yesBid <= 0 || yesAsk >= 1 || yesAsk <= yesBid) return null;

  return {
    venue: 'cex_barrier_implied',
    contractId: input.symbol,
    title: input.title,
    yesBid,
    yesAsk,
    yesBidSizeUsd: finiteNonNegativeSize(input.yesBidSizeUsd),
    yesAskSizeUsd: finiteNonNegativeSize(input.yesAskSizeUsd),
    observedAtMs: input.observedAtMs,
    closeTimeMs: finiteCloseTime(input.closeTimeMs),
    oracleClass: 'EXCHANGE_INDEX',
    reliability: 0.85,
    velocityBpsPerMin: finiteVelocity(input.velocityBpsPerMin),
  };
}

/**
 * Batch normalizes a mixed list of Deribit and CEX barrier implied inputs into VenueL2Quote array.
 * Rejects stale or invalid quotes silently; caller receives only eligible references.
 */
export function normalizeImpliedRefs(
  inputs: ReadonlyArray<DeribitImpliedInput | CexBarrierImpliedInput>,
  nowMs: number,
  maxQuoteAgeMs: number = 120_000,
): VenueL2Quote[] {
  const refs: VenueL2Quote[] = [];
  for (const input of inputs) {
    // Discriminate by field *value*, not key presence: a CEX input carrying an
    // explicit `impliedProbYes: undefined` would misroute via `'in'` and the
    // Deribit validator (which rejects NaN/undefined probs) would silently drop it.
    const normalized =
      Number.isFinite((input as DeribitImpliedInput).impliedProbYes)
        ? normalizeDeribitImplied(input as DeribitImpliedInput, nowMs, maxQuoteAgeMs)
        : normalizeCexBarrierImplied(input as CexBarrierImpliedInput, nowMs, maxQuoteAgeMs);
    if (normalized !== null) refs.push(normalized);
  }
  return refs;
}