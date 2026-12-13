/**
 * poly-cross-venue-parity-and-maintenance.ts — Engine B (Structural Parity) & Engine C (Maker Maintenance) (< 115 LOC).
 *
 * Pure, model-free cross-venue no-arbitrage bounds (complementary sum, monotonic strike/calendar ladder,
 * Frechet conjunction bounds) and resting 0%-fee Maker auto-cancel/reprice logic. Zero candles/OHLCV.
 */

import type { CrossVenueParitySignal, MakerMaintenanceReport } from './poly-cross-venue-types';

const clamp = (v: number, lo: number, hi: number): number => Math.max(lo, Math.min(hi, v));
const r4 = (v: number): number => Math.round(v * 10_000) / 10_000;

/**
 * Engine B: Model-free cross-venue structural no-arbitrage parity checks.
 */
export function evaluateCrossVenueParity(input: {
  kind: CrossVenueParitySignal['kind'];
  polyPrice: number;
  refPriceA: number;
  refPriceB?: number;
  feeBufferBps?: number;
  basisBufferBps?: number;
}): CrossVenueParitySignal {
  // Fail-closed validation: reject NaN, Infinity, out-of-bounds probabilities, negative buffers
  if (
    !Number.isFinite(input.polyPrice) ||
    !Number.isFinite(input.refPriceA) ||
    input.polyPrice < 0 ||
    input.polyPrice > 1 ||
    input.refPriceA < 0 ||
    input.refPriceA > 1 ||
    (input.refPriceB !== undefined && (!Number.isFinite(input.refPriceB) || input.refPriceB < 0 || input.refPriceB > 1)) ||
    (input.feeBufferBps !== undefined && (!Number.isFinite(input.feeBufferBps) || input.feeBufferBps < 0)) ||
    (input.basisBufferBps !== undefined && (!Number.isFinite(input.basisBufferBps) || input.basisBufferBps < 0))
  ) {
    return {
      kind: input.kind,
      violated: false,
      side: null,
      edgeBps: 0,
      basisBufferBps: input.basisBufferBps !== undefined && Number.isFinite(input.basisBufferBps) ? input.basisBufferBps : 40,
      reason: 'Invalid input: non-finite or out-of-bounds',
    };
  }

  const feeBps = input.feeBufferBps ?? 60;
  const basisBps = input.basisBufferBps ?? 40;
  const totalBuf = (feeBps + basisBps) / 10_000;

  if (input.kind === 'COMPLEMENTARY_SUM') {
    const edgeBps = Math.round((1 - input.polyPrice - input.refPriceA - totalBuf) * 10_000);
    return {
      kind: input.kind,
      violated: edgeBps > 0,
      side: edgeBps > 0 ? 'YES' : null,
      edgeBps: Math.max(0, edgeBps),
      basisBufferBps: basisBps,
      reason: edgeBps > 0 ? `Complementary sum < 1 (${edgeBps}bps net)` : 'No complementary parity violation',
    };
  }

  if (input.kind === 'MONOTONIC_LADDER') {
    // Expect P_poly(highStrike) <= P_ref(lowStrike) + buffer
    const edgeBps = Math.round((input.polyPrice - input.refPriceA - totalBuf) * 10_000);
    return {
      kind: input.kind,
      violated: edgeBps > 0,
      side: edgeBps > 0 ? 'NO' : null,
      edgeBps: Math.max(0, edgeBps),
      basisBufferBps: basisBps,
      reason: edgeBps > 0 ? `Monotonic ladder inversion (${edgeBps}bps net)` : 'Ladder monotonic',
    };
  }

  const pB = input.refPriceB ?? 1;
  const upperBound = Math.min(input.refPriceA, pB);
  const lowerBound = Math.max(0, input.refPriceA + pB - 1);
  if (input.polyPrice > upperBound + totalBuf) {
    const edgeBps = Math.round((input.polyPrice - upperBound - totalBuf) * 10_000);
    return { kind: input.kind, violated: true, side: 'NO', edgeBps, basisBufferBps: basisBps, reason: `Above Frechet upper bound (${edgeBps}bps)` };
  }
  if (input.polyPrice < lowerBound - totalBuf) {
    const edgeBps = Math.round((lowerBound - input.polyPrice - totalBuf) * 10_000);
    return { kind: input.kind, violated: true, side: 'YES', edgeBps, basisBufferBps: basisBps, reason: `Below Frechet lower bound (${edgeBps}bps)` };
  }
  return { kind: input.kind, violated: false, side: null, edgeBps: 0, basisBufferBps: basisBps, reason: 'Within Frechet bounds' };
}

/**
 * Engine C: Auto-cancel / reprice contract for resting 0%-fee Maker ambushes when reference venue ticks back.
 */
export function evaluateMakerQuoteMaintenance(input: {
  side: 'YES' | 'NO';
  restingLimitPrice: number;
  initialEdgeBps: number;
  currentFairProbYes: number | null;
  basisBufferBps: number;
  refQuoteAgeMs: number;
  toxicityScore: number;
  maxQuoteAgeMs?: number;
  minRemainingEdgeBps?: number;
}): MakerMaintenanceReport {
  const maxAge = input.maxQuoteAgeMs ?? 90_000;
  const minEdge = input.minRemainingEdgeBps ?? 80;

  // Fail-closed validation: reject NaN, Infinity, out-of-bounds, negative age/buffers
  if (
    input.currentFairProbYes === null ||
    !Number.isFinite(input.currentFairProbYes) ||
    input.currentFairProbYes < 0 ||
    input.currentFairProbYes > 1 ||
    !Number.isFinite(input.refQuoteAgeMs) ||
    input.refQuoteAgeMs < 0 ||
    !Number.isFinite(input.toxicityScore) ||
    input.toxicityScore < 0 ||
    !Number.isFinite(input.restingLimitPrice) ||
    input.restingLimitPrice < 0 ||
    input.restingLimitPrice > 1 ||
    !Number.isFinite(input.basisBufferBps) ||
    input.basisBufferBps < 0 ||
    !Number.isFinite(input.initialEdgeBps) ||
    input.initialEdgeBps < 0 ||
    (input.maxQuoteAgeMs !== undefined && (!Number.isFinite(input.maxQuoteAgeMs) || input.maxQuoteAgeMs <= 0)) ||
    (input.minRemainingEdgeBps !== undefined && !Number.isFinite(input.minRemainingEdgeBps)) ||
    input.refQuoteAgeMs > maxAge
  ) {
    return { decision: 'CANCEL_ADVERSE', remainingEdgeBps: 0, suggestedLimitPrice: null, reason: 'Reference quote stale or non-finite' };
  }
  if (input.toxicityScore >= 0.7) {
    return { decision: 'CANCEL_ADVERSE', remainingEdgeBps: 0, suggestedLimitPrice: null, reason: `High adverse toxicity (${input.toxicityScore})` };
  }

  const sideFair = input.side === 'YES' ? input.currentFairProbYes : 1 - input.currentFairProbYes;
  const remainingEdgeBps = Math.round((sideFair - input.restingLimitPrice) * 10_000) - input.basisBufferBps;

  if (remainingEdgeBps < minEdge || remainingEdgeBps <= input.initialEdgeBps * 0.5) {
    return {
      decision: 'CANCEL_ADVERSE',
      remainingEdgeBps,
      suggestedLimitPrice: null,
      reason: `Edge eroded to ${remainingEdgeBps}bps (initial ${input.initialEdgeBps}bps)`,
    };
  }
  if (remainingEdgeBps < input.initialEdgeBps * 0.8) {
    const repriced = r4(clamp(sideFair - (input.initialEdgeBps + input.basisBufferBps) / 10_000, 0.02, 0.96));
    return { decision: 'REPRICE', remainingEdgeBps, suggestedLimitPrice: repriced, reason: `Reprice maker bid to ${repriced}` };
  }
  return { decision: 'KEEP', remainingEdgeBps, suggestedLimitPrice: input.restingLimitPrice, reason: 'Resting maker edge intact' };
}
