/**
 * poly-cross-venue-parity-and-maintenance.invariant.test.ts — Invariant & property tests for cross-venue parity & maker maintenance.
 *
 * Locks implicit invariants:
 *   1. COMPLEMENTARY_SUM: polyPrice + refPriceA + totalBuf ≤ 1 ⇒ no violation
 *   2. MONOTONIC_LADDER: polyPrice ≤ refPriceA + totalBuf ⇒ no violation
 *   3. FRÉCHET_BOUNDS: max(0, refA + refB - 1) ≤ polyPrice ≤ min(refA, refB) ⇒ no violation
 *   4. edgeBps ≥ 0 (never negative)
 *   5. MAINTENANCE: remainingEdgeBps finite, sideFair ∈ [0,1], suggestedLimitPrice ∈ [0.02, 0.96]
 *   6. STALE QUOTE: refQuoteAgeMs > maxAge ⇒ CANCEL_ADVERSE
 *   7. TOXICITY: toxicityScore ≥ 0.7 ⇒ CANCEL_ADVERSE
 *   8. EDGE EROSION: remainingEdgeBps ≤ initialEdgeBps * 0.5 ⇒ CANCEL_ADVERSE
 *   9. REPRICE CLAMP: suggestedLimitPrice ∈ [0.02, 0.96] after clamp()
 *  10. NaN/Infinity/out-of-bounds inputs ⇒ fail-closed
 */

import { describe, it, expect } from 'vitest';
import { evaluateCrossVenueParity, evaluateMakerQuoteMaintenance } from '../poly-cross-venue-parity-and-maintenance';

describe('evaluateCrossVenueParity — Invariants', () => {
  describe('COMPLEMENTARY_SUM invariant: 1 - polyPrice - refPriceA - totalBuf ≤ 0 ⇒ no violation', () => {
    it('should not violate when sum ≥ 1 with buffer (no arbitrage)', () => {
      const result = evaluateCrossVenueParity({
        kind: 'COMPLEMENTARY_SUM',
        polyPrice: 0.6,
        refPriceA: 0.5,
        feeBufferBps: 60,
        basisBufferBps: 40,
      });
      expect(result.violated).toBe(false);
      expect(result.edgeBps).toBe(0);
      expect(result.side).toBeNull();
    });

    it('should violate when sum < 1 (arbitrage opportunity)', () => {
      const result = evaluateCrossVenueParity({
        kind: 'COMPLEMENTARY_SUM',
        polyPrice: 0.4,
        refPriceA: 0.5,
        feeBufferBps: 60,
        basisBufferBps: 40,
      });
      expect(result.violated).toBe(true);
      expect(result.side).toBe('YES');
      expect(result.edgeBps).toBeGreaterThan(0);
    });

    it('should handle boundary case sum = 1 exactly', () => {
      const result = evaluateCrossVenueParity({
        kind: 'COMPLEMENTARY_SUM',
        polyPrice: 0.5,
        refPriceA: 0.5,
        feeBufferBps: 0,
        basisBufferBps: 0,
      });
      expect(result.violated).toBe(false);
      expect(result.edgeBps).toBe(0);
    });
  });

  describe('MONOTONIC_LADDER invariant: polyPrice ≤ refPriceA + totalBuf ⇒ no violation', () => {
    it('should not violate when polyPrice ≤ refPriceA + buffer', () => {
      const result = evaluateCrossVenueParity({
        kind: 'MONOTONIC_LADDER',
        polyPrice: 0.5,
        refPriceA: 0.6,
        feeBufferBps: 60,
        basisBufferBps: 40,
      });
      expect(result.violated).toBe(false);
      expect(result.edgeBps).toBe(0);
      expect(result.side).toBeNull();
    });

    it('should violate when polyPrice > refPriceA + buffer (ladder inversion)', () => {
      const result = evaluateCrossVenueParity({
        kind: 'MONOTONIC_LADDER',
        polyPrice: 0.7,
        refPriceA: 0.6,
        feeBufferBps: 60,
        basisBufferBps: 40,
      });
      expect(result.violated).toBe(true);
      expect(result.side).toBe('NO');
      expect(result.edgeBps).toBeGreaterThan(0);
    });

    it('should handle boundary case polyPrice = refPriceA + buffer', () => {
      const result = evaluateCrossVenueParity({
        kind: 'MONOTONIC_LADDER',
        polyPrice: 0.61,
        refPriceA: 0.6,
        feeBufferBps: 60,
        basisBufferBps: 40,
      });
      expect(result.violated).toBe(false);
      expect(result.edgeBps).toBe(0);
    });
  });

  describe('FRÉCHET_BOUNDS invariant: max(0, refA + refB - 1) ≤ polyPrice ≤ min(refA, refB)', () => {
    it('should not violate when polyPrice within Fréchet bounds', () => {
      const result = evaluateCrossVenueParity({
        kind: 'FRECHET_CONJUNCTION',
        polyPrice: 0.5,
        refPriceA: 0.6,
        refPriceB: 0.7,
        feeBufferBps: 60,
        basisBufferBps: 40,
      });
      expect(result.violated).toBe(false);
      expect(result.edgeBps).toBe(0);
    });

    it('should violate when polyPrice > upper bound (min(refA, refB))', () => {
      const result = evaluateCrossVenueParity({
        kind: 'FRECHET_CONJUNCTION',
        polyPrice: 0.8,
        refPriceA: 0.6,
        refPriceB: 0.7,
        feeBufferBps: 60,
        basisBufferBps: 40,
      });
      expect(result.violated).toBe(true);
      expect(result.side).toBe('NO');
      expect(result.edgeBps).toBeGreaterThan(0);
    });

    it('should violate when polyPrice < lower bound (max(0, refA + refB - 1))', () => {
      const result = evaluateCrossVenueParity({
        kind: 'FRECHET_CONJUNCTION',
        polyPrice: 0.2,
        refPriceA: 0.6,
        refPriceB: 0.7,
        feeBufferBps: 60,
        basisBufferBps: 40,
      });
      expect(result.violated).toBe(true);
      expect(result.side).toBe('YES');
      expect(result.edgeBps).toBeGreaterThan(0);
    });

    it('should handle default refPriceB = 1 when not provided (lowerBound = refA)', () => {
      // When refB=1, lowerBound = max(0, refA + 1 - 1) = refA
      // So poly < refA - buf violates (below lower bound)
      const result = evaluateCrossVenueParity({
        kind: 'FRECHET_CONJUNCTION',
        polyPrice: 0.5,
        refPriceA: 0.6,
        feeBufferBps: 60,
        basisBufferBps: 40,
      });
      expect(result.violated).toBe(true);
      expect(result.side).toBe('YES');
    });
  });

  describe('Invariant 4: edgeBps ≥ 0 (never negative)', () => {
    it('should clamp edgeBps to 0 when calculation yields negative', () => {
      const result = evaluateCrossVenueParity({
        kind: 'COMPLEMENTARY_SUM',
        polyPrice: 0.3,
        refPriceA: 0.4,
        feeBufferBps: 60,
        basisBufferBps: 40,
      });
      expect(result.edgeBps).toBeGreaterThanOrEqual(0);
    });

    it('should clamp edgeBps to 0 for MONOTONIC_LADDER when no violation', () => {
      const result = evaluateCrossVenueParity({
        kind: 'MONOTONIC_LADDER',
        polyPrice: 0.4,
        refPriceA: 0.5,
        feeBufferBps: 60,
        basisBufferBps: 40,
      });
      expect(result.edgeBps).toBe(0);
    });
  });

  describe('Invariant 10: NaN/Infinity/out-of-bounds inputs ⇒ fail-closed', () => {
    it('should fail-closed on NaN polyPrice', () => {
      const result = evaluateCrossVenueParity({
        kind: 'COMPLEMENTARY_SUM',
        polyPrice: NaN,
        refPriceA: 0.5,
        feeBufferBps: 60,
        basisBufferBps: 40,
      });
      expect(result.violated).toBe(false);
      expect(result.edgeBps).toBe(0);
      expect(result.reason).toContain('Invalid input');
    });

    it('should fail-closed on Infinity polyPrice', () => {
      const result = evaluateCrossVenueParity({
        kind: 'COMPLEMENTARY_SUM',
        polyPrice: Infinity,
        refPriceA: 0.5,
        feeBufferBps: 60,
        basisBufferBps: 40,
      });
      expect(result.violated).toBe(false);
      expect(result.edgeBps).toBe(0);
      expect(result.reason).toContain('Invalid input');
    });

    it('should fail-closed on polyPrice > 1', () => {
      const result = evaluateCrossVenueParity({
        kind: 'COMPLEMENTARY_SUM',
        polyPrice: 1.5,
        refPriceA: 0.5,
        feeBufferBps: 60,
        basisBufferBps: 40,
      });
      expect(result.violated).toBe(false);
      expect(result.edgeBps).toBe(0);
      expect(result.reason).toContain('Invalid input');
    });

    it('should fail-closed on polyPrice < 0', () => {
      const result = evaluateCrossVenueParity({
        kind: 'COMPLEMENTARY_SUM',
        polyPrice: -0.1,
        refPriceA: 0.5,
        feeBufferBps: 60,
        basisBufferBps: 40,
      });
      expect(result.violated).toBe(false);
      expect(result.edgeBps).toBe(0);
      expect(result.reason).toContain('Invalid input');
    });

    it('should fail-closed on NaN refPriceA', () => {
      const result = evaluateCrossVenueParity({
        kind: 'COMPLEMENTARY_SUM',
        polyPrice: 0.5,
        refPriceA: NaN,
        feeBufferBps: 60,
        basisBufferBps: 40,
      });
      expect(result.violated).toBe(false);
      expect(result.edgeBps).toBe(0);
      expect(result.reason).toContain('Invalid input');
    });

    it('should fail-closed on refPriceA > 1', () => {
      const result = evaluateCrossVenueParity({
        kind: 'COMPLEMENTARY_SUM',
        polyPrice: 0.5,
        refPriceA: 1.5,
        feeBufferBps: 60,
        basisBufferBps: 40,
      });
      expect(result.violated).toBe(false);
      expect(result.edgeBps).toBe(0);
      expect(result.reason).toContain('Invalid input');
    });

    it('should fail-closed on negative feeBufferBps', () => {
      const result = evaluateCrossVenueParity({
        kind: 'MONOTONIC_LADDER',
        polyPrice: 0.5,
        refPriceA: 0.6,
        feeBufferBps: -100,
        basisBufferBps: 40,
      });
      expect(result.violated).toBe(false);
      expect(result.edgeBps).toBe(0);
      expect(result.reason).toContain('Invalid input');
    });

    it('should fail-closed on negative basisBufferBps', () => {
      const result = evaluateCrossVenueParity({
        kind: 'MONOTONIC_LADDER',
        polyPrice: 0.5,
        refPriceA: 0.6,
        feeBufferBps: 60,
        basisBufferBps: -50,
      });
      expect(result.violated).toBe(false);
      expect(result.edgeBps).toBe(0);
      expect(result.reason).toContain('Invalid input');
    });

    it('should fail-closed on NaN refPriceB in FRECHET_CONJUNCTION', () => {
      const result = evaluateCrossVenueParity({
        kind: 'FRECHET_CONJUNCTION',
        polyPrice: 0.5,
        refPriceA: 0.6,
        refPriceB: NaN,
        feeBufferBps: 60,
        basisBufferBps: 40,
      });
      expect(result.violated).toBe(false);
      expect(result.edgeBps).toBe(0);
      expect(result.reason).toContain('Invalid input');
    });

    it('should fail-closed on refPriceB > 1 in FRECHET_CONJUNCTION', () => {
      const result = evaluateCrossVenueParity({
        kind: 'FRECHET_CONJUNCTION',
        polyPrice: 0.5,
        refPriceA: 0.6,
        refPriceB: 1.5,
        feeBufferBps: 60,
        basisBufferBps: 40,
      });
      expect(result.violated).toBe(false);
      expect(result.edgeBps).toBe(0);
      expect(result.reason).toContain('Invalid input');
    });

    it('should produce finite output fields on fail-closed path (H2 fix)', () => {
      // Input with NaN basisBufferBps should not echo NaN in output
      const result = evaluateCrossVenueParity({
        kind: 'COMPLEMENTARY_SUM',
        polyPrice: NaN,
        refPriceA: 0.5,
        basisBufferBps: NaN,
      });
      expect(result.violated).toBe(false);
      expect(Number.isFinite(result.edgeBps)).toBe(true);
      expect(Number.isFinite(result.basisBufferBps)).toBe(true);
      expect(result.basisBufferBps).toBe(40); // Should fall back to default
    });
  });
});

describe('evaluateMakerQuoteMaintenance — Invariants', () => {
  describe('Invariant 5: remainingEdgeBps finite, sideFair ∈ [0,1], suggestedLimitPrice ∈ [0.02, 0.96]', () => {
    it('should produce finite remainingEdgeBps for valid inputs', () => {
      const result = evaluateMakerQuoteMaintenance({
        side: 'YES',
        restingLimitPrice: 0.5,
        initialEdgeBps: 100,
        currentFairProbYes: 0.55,
        basisBufferBps: 40,
        refQuoteAgeMs: 1000,
        toxicityScore: 0.3,
      });
      expect(Number.isFinite(result.remainingEdgeBps)).toBe(true);
    });

    it('should clamp suggestedLimitPrice to [0.02, 0.96] on REPRICE', () => {
      // Use inputs that provably REPRICE: initialEdge=200, fair=0.519 => remainingEdge=150 (80 <= 150 < 160)
      const result = evaluateMakerQuoteMaintenance({
        side: 'YES',
        restingLimitPrice: 0.5,
        initialEdgeBps: 200,
        currentFairProbYes: 0.519,
        basisBufferBps: 40,
        refQuoteAgeMs: 1000,
        toxicityScore: 0.3,
      });
      expect(result.decision).toBe('REPRICE');
      expect(result.suggestedLimitPrice).not.toBeNull();
      expect(result.suggestedLimitPrice).toBeGreaterThanOrEqual(0.02);
      expect(result.suggestedLimitPrice).toBeLessThanOrEqual(0.96);
    });

    it('should handle NO side correctly (sideFair = 1 - currentFairProbYes)', () => {
      const result = evaluateMakerQuoteMaintenance({
        side: 'NO',
        restingLimitPrice: 0.4,
        initialEdgeBps: 100,
        currentFairProbYes: 0.6,
        basisBufferBps: 40,
        refQuoteAgeMs: 1000,
        toxicityScore: 0.3,
      });
      expect(Number.isFinite(result.remainingEdgeBps)).toBe(true);
    });
  });

  describe('Invariant 6: STALE QUOTE — refQuoteAgeMs > maxAge ⇒ CANCEL_ADVERSE', () => {
    it('should cancel when quote age exceeds default maxAge (90s)', () => {
      const result = evaluateMakerQuoteMaintenance({
        side: 'YES',
        restingLimitPrice: 0.5,
        initialEdgeBps: 100,
        currentFairProbYes: 0.55,
        basisBufferBps: 40,
        refQuoteAgeMs: 100_000,
        toxicityScore: 0.3,
      });
      expect(result.decision).toBe('CANCEL_ADVERSE');
      expect(result.reason).toContain('stale');
    });

    it('should cancel when quote age exceeds custom maxAge', () => {
      const result = evaluateMakerQuoteMaintenance({
        side: 'YES',
        restingLimitPrice: 0.5,
        initialEdgeBps: 100,
        currentFairProbYes: 0.55,
        basisBufferBps: 40,
        refQuoteAgeMs: 60_000,
        toxicityScore: 0.3,
        maxQuoteAgeMs: 30_000,
      });
      expect(result.decision).toBe('CANCEL_ADVERSE');
    });

    it('should keep when quote age within maxAge', () => {
      const result = evaluateMakerQuoteMaintenance({
        side: 'YES',
        restingLimitPrice: 0.5,
        initialEdgeBps: 100,
        currentFairProbYes: 0.55,
        basisBufferBps: 40,
        refQuoteAgeMs: 10_000,
        toxicityScore: 0.3,
      });
      expect(result.decision).not.toBe('CANCEL_ADVERSE');
    });
  });

  describe('Invariant 7: TOXICITY — toxicityScore ≥ 0.7 ⇒ CANCEL_ADVERSE', () => {
    it('should cancel when toxicityScore ≥ 0.7', () => {
      const result = evaluateMakerQuoteMaintenance({
        side: 'YES',
        restingLimitPrice: 0.5,
        initialEdgeBps: 100,
        currentFairProbYes: 0.55,
        basisBufferBps: 40,
        refQuoteAgeMs: 1000,
        toxicityScore: 0.75,
      });
      expect(result.decision).toBe('CANCEL_ADVERSE');
      expect(result.reason).toContain('toxicity');
    });

    it('should cancel when toxicityScore = 0.7 exactly', () => {
      const result = evaluateMakerQuoteMaintenance({
        side: 'YES',
        restingLimitPrice: 0.5,
        initialEdgeBps: 100,
        currentFairProbYes: 0.55,
        basisBufferBps: 40,
        refQuoteAgeMs: 1000,
        toxicityScore: 0.7,
      });
      expect(result.decision).toBe('CANCEL_ADVERSE');
    });

    it('should not cancel when toxicityScore < 0.7', () => {
      const result = evaluateMakerQuoteMaintenance({
        side: 'YES',
        restingLimitPrice: 0.5,
        initialEdgeBps: 100,
        currentFairProbYes: 0.55,
        basisBufferBps: 40,
        refQuoteAgeMs: 1000,
        toxicityScore: 0.65,
      });
      expect(result.decision).not.toBe('CANCEL_ADVERSE');
    });
  });

  describe('Invariant 8: EDGE EROSION — remainingEdgeBps ≤ initialEdgeBps * 0.5 ⇒ CANCEL_ADVERSE', () => {
    it('should cancel when edge eroded to ≤ 50% of initial', () => {
      const result = evaluateMakerQuoteMaintenance({
        side: 'YES',
        restingLimitPrice: 0.5,
        initialEdgeBps: 100,
        currentFairProbYes: 0.51,
        basisBufferBps: 40,
        refQuoteAgeMs: 1000,
        toxicityScore: 0.3,
      });
      expect(result.decision).toBe('CANCEL_ADVERSE');
      expect(result.reason).toContain('eroded');
    });

    it('should cancel when edge eroded to exactly 50% of initial', () => {
      const result = evaluateMakerQuoteMaintenance({
        side: 'YES',
        restingLimitPrice: 0.5,
        initialEdgeBps: 100,
        currentFairProbYes: 0.505,
        basisBufferBps: 40,
        refQuoteAgeMs: 1000,
        toxicityScore: 0.3,
      });
      expect(result.decision).toBe('CANCEL_ADVERSE');
    });

    it('should not cancel when edge > 50% of initial', () => {
      const result = evaluateMakerQuoteMaintenance({
        side: 'YES',
        restingLimitPrice: 0.5,
        initialEdgeBps: 100,
        currentFairProbYes: 0.55,
        basisBufferBps: 40,
        refQuoteAgeMs: 1000,
        toxicityScore: 0.3,
      });
      expect(result.decision).not.toBe('CANCEL_ADVERSE');
    });
  });

  describe('Invariant 10: NaN/Infinity/out-of-bounds inputs ⇒ fail-closed', () => {
    it('should fail-closed on NaN currentFairProbYes', () => {
      const result = evaluateMakerQuoteMaintenance({
        side: 'YES',
        restingLimitPrice: 0.5,
        initialEdgeBps: 100,
        currentFairProbYes: NaN,
        basisBufferBps: 40,
        refQuoteAgeMs: 1000,
        toxicityScore: 0.3,
      });
      expect(result.decision).toBe('CANCEL_ADVERSE');
      expect(result.reason).toContain('non-finite');
    });

    it('should fail-closed on currentFairProbYes > 1', () => {
      const result = evaluateMakerQuoteMaintenance({
        side: 'YES',
        restingLimitPrice: 0.5,
        initialEdgeBps: 100,
        currentFairProbYes: 1.5,
        basisBufferBps: 40,
        refQuoteAgeMs: 1000,
        toxicityScore: 0.3,
      });
      expect(result.decision).toBe('CANCEL_ADVERSE');
    });

    it('should fail-closed on currentFairProbYes < 0', () => {
      const result = evaluateMakerQuoteMaintenance({
        side: 'YES',
        restingLimitPrice: 0.5,
        initialEdgeBps: 100,
        currentFairProbYes: -0.1,
        basisBufferBps: 40,
        refQuoteAgeMs: 1000,
        toxicityScore: 0.3,
      });
      expect(result.decision).toBe('CANCEL_ADVERSE');
    });

    it('should fail-closed on NaN refQuoteAgeMs', () => {
      const result = evaluateMakerQuoteMaintenance({
        side: 'YES',
        restingLimitPrice: 0.5,
        initialEdgeBps: 100,
        currentFairProbYes: 0.55,
        basisBufferBps: 40,
        refQuoteAgeMs: NaN,
        toxicityScore: 0.3,
      });
      expect(result.decision).toBe('CANCEL_ADVERSE');
    });

    it('should fail-closed on negative refQuoteAgeMs', () => {
      const result = evaluateMakerQuoteMaintenance({
        side: 'YES',
        restingLimitPrice: 0.5,
        initialEdgeBps: 100,
        currentFairProbYes: 0.55,
        basisBufferBps: 40,
        refQuoteAgeMs: -1000,
        toxicityScore: 0.3,
      });
      expect(result.decision).toBe('CANCEL_ADVERSE');
    });

    it('should fail-closed on NaN toxicityScore', () => {
      const result = evaluateMakerQuoteMaintenance({
        side: 'YES',
        restingLimitPrice: 0.5,
        initialEdgeBps: 100,
        currentFairProbYes: 0.55,
        basisBufferBps: 40,
        refQuoteAgeMs: 1000,
        toxicityScore: NaN,
      });
      expect(result.decision).toBe('CANCEL_ADVERSE');
    });

    it('should fail-closed on NaN restingLimitPrice', () => {
      const result = evaluateMakerQuoteMaintenance({
        side: 'YES',
        restingLimitPrice: NaN,
        initialEdgeBps: 100,
        currentFairProbYes: 0.55,
        basisBufferBps: 40,
        refQuoteAgeMs: 1000,
        toxicityScore: 0.3,
      });
      expect(result.decision).toBe('CANCEL_ADVERSE');
    });

    it('should fail-closed on restingLimitPrice > 1', () => {
      const result = evaluateMakerQuoteMaintenance({
        side: 'YES',
        restingLimitPrice: 1.5,
        initialEdgeBps: 100,
        currentFairProbYes: 0.55,
        basisBufferBps: 40,
        refQuoteAgeMs: 1000,
        toxicityScore: 0.3,
      });
      expect(result.decision).toBe('CANCEL_ADVERSE');
    });

    it('should fail-closed on negative basisBufferBps', () => {
      const result = evaluateMakerQuoteMaintenance({
        side: 'YES',
        restingLimitPrice: 0.5,
        initialEdgeBps: 100,
        currentFairProbYes: 0.55,
        basisBufferBps: -50,
        refQuoteAgeMs: 1000,
        toxicityScore: 0.3,
      });
      expect(result.decision).toBe('CANCEL_ADVERSE');
    });

    it('should fail-closed on negative initialEdgeBps', () => {
      const result = evaluateMakerQuoteMaintenance({
        side: 'YES',
        restingLimitPrice: 0.5,
        initialEdgeBps: -100,
        currentFairProbYes: 0.55,
        basisBufferBps: 40,
        refQuoteAgeMs: 1000,
        toxicityScore: 0.3,
      });
      expect(result.decision).toBe('CANCEL_ADVERSE');
    });

    it('should fail-closed on null currentFairProbYes', () => {
      const result = evaluateMakerQuoteMaintenance({
        side: 'YES',
        restingLimitPrice: 0.5,
        initialEdgeBps: 100,
        currentFairProbYes: null,
        basisBufferBps: 40,
        refQuoteAgeMs: 1000,
        toxicityScore: 0.3,
      });
      expect(result.decision).toBe('CANCEL_ADVERSE');
    });

    it('should fail-closed on NaN maxQuoteAgeMs (H1 fix)', () => {
      const result = evaluateMakerQuoteMaintenance({
        side: 'YES',
        restingLimitPrice: 0.5,
        initialEdgeBps: 100,
        currentFairProbYes: 0.55,
        basisBufferBps: 40,
        refQuoteAgeMs: 864_000_000, // 10-day-old quote
        toxicityScore: 0.3,
        maxQuoteAgeMs: NaN,
      });
      expect(result.decision).toBe('CANCEL_ADVERSE');
    });

    it('should fail-closed on Infinity maxQuoteAgeMs (H1 fix)', () => {
      const result = evaluateMakerQuoteMaintenance({
        side: 'YES',
        restingLimitPrice: 0.5,
        initialEdgeBps: 100,
        currentFairProbYes: 0.55,
        basisBufferBps: 40,
        refQuoteAgeMs: 1e12,
        toxicityScore: 0.3,
        maxQuoteAgeMs: Infinity,
      });
      expect(result.decision).toBe('CANCEL_ADVERSE');
    });

    it('should fail-closed on NaN minRemainingEdgeBps (H1 fix)', () => {
      const result = evaluateMakerQuoteMaintenance({
        side: 'YES',
        restingLimitPrice: 0.5,
        initialEdgeBps: 100,
        currentFairProbYes: 0.55,
        basisBufferBps: 40,
        refQuoteAgeMs: 1000,
        toxicityScore: 0.3,
        minRemainingEdgeBps: NaN,
      });
      expect(result.decision).toBe('CANCEL_ADVERSE');
    });

    it('should fail-closed on negative toxicityScore (M1 fix)', () => {
      const result = evaluateMakerQuoteMaintenance({
        side: 'YES',
        restingLimitPrice: 0.5,
        initialEdgeBps: 100,
        currentFairProbYes: 0.55,
        basisBufferBps: 40,
        refQuoteAgeMs: 1000,
        toxicityScore: -5,
      });
      expect(result.decision).toBe('CANCEL_ADVERSE');
    });
  });

  describe('REPRICE decision logic', () => {
    it('should REPRICE when edge < 80% of initial but ≥ minEdge and > 50%', () => {
      // Logic: CANCEL if (remainingEdge < minEdge OR remainingEdge <= initialEdge * 0.5)
      //        REPRICE if remainingEdge < initialEdge * 0.8
      //        KEEP otherwise
      // With initialEdge=200, minEdge=80: need 80 <= remainingEdge < 160
      // fair=0.519, limit=0.5, buf=40 => remainingEdge = 190 - 40 = 150 (in range)
      const result = evaluateMakerQuoteMaintenance({
        side: 'YES',
        restingLimitPrice: 0.5,
        initialEdgeBps: 200,
        currentFairProbYes: 0.519,
        basisBufferBps: 40,
        refQuoteAgeMs: 1000,
        toxicityScore: 0.3,
      });
      expect(result.decision).toBe('REPRICE');
      expect(result.suggestedLimitPrice).not.toBeNull();
    });

    it('should KEEP when edge ≥ 80% of initial', () => {
      // fair=0.53, limit=0.5, buf=40, initialEdge=100 => remainingEdge = 300 - 40 = 260 (≥ 80)
      const result = evaluateMakerQuoteMaintenance({
        side: 'YES',
        restingLimitPrice: 0.5,
        initialEdgeBps: 100,
        currentFairProbYes: 0.53,
        basisBufferBps: 40,
        refQuoteAgeMs: 1000,
        toxicityScore: 0.3,
      });
      expect(result.decision).toBe('KEEP');
      expect(result.suggestedLimitPrice).toBe(0.5);
    });
  });
});