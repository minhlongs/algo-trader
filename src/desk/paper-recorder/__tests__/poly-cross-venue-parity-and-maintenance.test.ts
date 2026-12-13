/**
 * poly-cross-venue-parity-and-maintenance.test.ts — Engine B (Structural Parity) & Engine C (Maker Maintenance) unit tests.
 * Deterministic, no live DB, no candles. Covers all branching paths and edge cases.
 */
import { describe, it, expect } from 'vitest';
import {
  evaluateCrossVenueParity,
  evaluateMakerQuoteMaintenance,
} from '../poly-cross-venue-parity-and-maintenance';

describe('Engine B: evaluateCrossVenueParity', () => {
  describe('COMPLEMENTARY_SUM', () => {
    it('detects violation when poly + ref < 1 minus buffer', () => {
      // polyPrice=0.30, refPriceA=0.40 → sum=0.70, shortfall=0.30 = 3000bps
      // With default buffer (60+40)/10000 = 0.01, net edge = (1-0.30-0.40-0.01)*10000 = 2900bps
      const result = evaluateCrossVenueParity({
        kind: 'COMPLEMENTARY_SUM',
        polyPrice: 0.30,
        refPriceA: 0.40,
      });
      expect(result.violated).toBe(true);
      expect(result.side).toBe('YES');
      expect(result.edgeBps).toBe(2900);
      expect(result.basisBufferBps).toBe(40);
      expect(result.reason).toContain('Complementary sum < 1');
    });

    it('no violation when sum >= 1 minus buffer', () => {
      // polyPrice=0.60, refPriceA=0.45 → sum=1.05, excess=0.05 → edge negative
      const result = evaluateCrossVenueParity({
        kind: 'COMPLEMENTARY_SUM',
        polyPrice: 0.60,
        refPriceA: 0.45,
      });
      expect(result.violated).toBe(false);
      expect(result.side).toBeNull();
      expect(result.edgeBps).toBe(0);
      expect(result.reason).toBe('No complementary parity violation');
    });

    it('respects custom feeBufferBps and basisBufferBps', () => {
      // polyPrice=0.50, refPriceA=0.45 → sum=0.95, shortfall=0.05
      // With feeBps=100, basisBps=50 → totalBuf=0.015, net edge = (1-0.50-0.45-0.015)*10000 = 350bps
      const result = evaluateCrossVenueParity({
        kind: 'COMPLEMENTARY_SUM',
        polyPrice: 0.50,
        refPriceA: 0.45,
        feeBufferBps: 100,
        basisBufferBps: 50,
      });
      expect(result.violated).toBe(true);
      expect(result.edgeBps).toBe(350);
      expect(result.basisBufferBps).toBe(50);
    });

    it('edge case: zero prices', () => {
      // polyPrice=0, refPriceA=0 → sum=0, shortfall=1 → edge = (1-0-0-0.01)*10000 = 9900bps
      const result = evaluateCrossVenueParity({
        kind: 'COMPLEMENTARY_SUM',
        polyPrice: 0,
        refPriceA: 0,
      });
      expect(result.violated).toBe(true);
      expect(result.edgeBps).toBe(9900);
    });
  });

  describe('MONOTONIC_LADDER', () => {
    it('detects ladder inversion when high-strike poly > low-strike ref + buffer', () => {
      // polyPrice=0.60, refPriceA=0.50 → edge = (0.60-0.50-0.01)*10000 = 900bps
      const result = evaluateCrossVenueParity({
        kind: 'MONOTONIC_LADDER',
        polyPrice: 0.60,
        refPriceA: 0.50,
      });
      expect(result.violated).toBe(true);
      expect(result.side).toBe('NO');
      expect(result.edgeBps).toBe(900);
      expect(result.reason).toContain('Monotonic ladder inversion');
    });

    it('no violation when poly <= ref + buffer', () => {
      // polyPrice=0.40, refPriceA=0.50 → edge = (0.40-0.50-0.01)*10000 = -1100bps → clamped to 0
      const result = evaluateCrossVenueParity({
        kind: 'MONOTONIC_LADDER',
        polyPrice: 0.40,
        refPriceA: 0.50,
      });
      expect(result.violated).toBe(false);
      expect(result.side).toBeNull();
      expect(result.edgeBps).toBe(0);
      expect(result.reason).toBe('Ladder monotonic');
    });

    it('respects custom buffers', () => {
      // polyPrice=0.55, refPriceA=0.50 → edge = (0.55-0.50-0.02)*10000 = 300bps
      const result = evaluateCrossVenueParity({
        kind: 'MONOTONIC_LADDER',
        polyPrice: 0.55,
        refPriceA: 0.50,
        feeBufferBps: 150,
        basisBufferBps: 50,
      });
      expect(result.violated).toBe(true);
      expect(result.edgeBps).toBe(300);
    });
  });

  describe('FRECHET_CONJUNCTION', () => {
    it('detects violation above upper bound (min of refA, refB)', () => {
      // polyPrice=0.70, refPriceA=0.60, refPriceB=0.80 → upperBound=0.60, edge = (0.70-0.60-0.01)*10000 = 900bps
      const result = evaluateCrossVenueParity({
        kind: 'FRECHET_CONJUNCTION',
        polyPrice: 0.70,
        refPriceA: 0.60,
        refPriceB: 0.80,
      });
      expect(result.violated).toBe(true);
      expect(result.side).toBe('NO');
      expect(result.edgeBps).toBe(900);
      expect(result.reason).toContain('Above Frechet upper bound');
    });

    it('detects violation below lower bound (max(0, refA+refB-1))', () => {
      // refA=0.70, refB=0.80 → lowerBound = max(0, 0.70+0.80-1) = 0.50
      // polyPrice=0.40 < 0.50 - 0.01 = 0.49 → edge = (0.50-0.40-0.01)*10000 = 900bps
      const result = evaluateCrossVenueParity({
        kind: 'FRECHET_CONJUNCTION',
        polyPrice: 0.40,
        refPriceA: 0.70,
        refPriceB: 0.80,
      });
      expect(result.violated).toBe(true);
      expect(result.side).toBe('YES');
      expect(result.edgeBps).toBe(900);
      expect(result.reason).toContain('Below Frechet lower bound');
    });

    it('no violation when within bounds', () => {
      // polyPrice=0.50, refPriceA=0.60, refPriceB=0.70 → upper=0.60, lower=max(0,0.60+0.70-1)=0.30
      // 0.50 is within [0.30, 0.60] + buffer
      const result = evaluateCrossVenueParity({
        kind: 'FRECHET_CONJUNCTION',
        polyPrice: 0.50,
        refPriceA: 0.60,
        refPriceB: 0.70,
      });
      expect(result.violated).toBe(false);
      expect(result.side).toBeNull();
      expect(result.edgeBps).toBe(0);
      expect(result.reason).toBe('Within Frechet bounds');
    });

    it('defaults refPriceB to 1 when omitted', () => {
      // polyPrice=0.90, refPriceA=0.80, refPriceB omitted (defaults to 1) → upper=min(0.80,1)=0.80
      // edge = (0.90-0.80-0.01)*10000 = 900bps
      const result = evaluateCrossVenueParity({
        kind: 'FRECHET_CONJUNCTION',
        polyPrice: 0.90,
        refPriceA: 0.80,
      });
      expect(result.violated).toBe(true);
      expect(result.edgeBps).toBe(900);
    });

    it('lower bound clamps to 0 when refA+refB < 1', () => {
      // refA=0.30, refB=0.40 → lower=max(0,0.30+0.40-1)=0
      // polyPrice=0 → within bounds (0 >= 0 - buffer)
      const result = evaluateCrossVenueParity({
        kind: 'FRECHET_CONJUNCTION',
        polyPrice: 0,
        refPriceA: 0.30,
        refPriceB: 0.40,
      });
      expect(result.violated).toBe(false);
    });
  });
});

describe('Engine C: evaluateMakerQuoteMaintenance', () => {
  const baseInput = {
    side: 'YES' as const,
    restingLimitPrice: 0.50,
    initialEdgeBps: 200,
    currentFairProbYes: 0.55,
    basisBufferBps: 50,
    refQuoteAgeMs: 30_000,
    toxicityScore: 0.3,
  };

  it('returns KEEP when edge is intact (> 80% of initial)', () => {
    // sideFair=0.55, remainingEdge = round((0.55-0.50)*10000) - 50 = 500-50 = 450bps
    // 450 > 200*0.8=160 → KEEP
    const result = evaluateMakerQuoteMaintenance(baseInput);
    expect(result.decision).toBe('KEEP');
    expect(result.remainingEdgeBps).toBe(450);
    expect(result.suggestedLimitPrice).toBe(0.50);
    expect(result.reason).toBe('Resting maker edge intact');
  });

  it('returns REPRICE when edge eroded to 50-80% of initial', () => {
    // sideFair=0.52, remainingEdge = round((0.52-0.50)*10000) - 50 = 200-50 = 150bps
    // 150 < 200*0.8=160 but 150 >= 200*0.5=100 → REPRICE
    const result = evaluateMakerQuoteMaintenance({ ...baseInput, currentFairProbYes: 0.52 });
    expect(result.decision).toBe('REPRICE');
    expect(result.remainingEdgeBps).toBe(150);
    expect(result.suggestedLimitPrice).toBeCloseTo(0.495, 3); // clamp(0.52 - (200+50)/10000, 0.02, 0.96) = 0.495
    expect(result.reason).toContain('Reprice maker bid');
  });

  it('returns CANCEL_ADVERSE when edge < 50% of initial', () => {
    // sideFair=0.51, remainingEdge = round((0.51-0.50)*10000) - 50 = 100-50 = 50bps
    // 50 < 200*0.5=100 → CANCEL_ADVERSE
    const result = evaluateMakerQuoteMaintenance({ ...baseInput, currentFairProbYes: 0.51 });
    expect(result.decision).toBe('CANCEL_ADVERSE');
    expect(result.remainingEdgeBps).toBe(50);
    expect(result.suggestedLimitPrice).toBeNull();
    expect(result.reason).toContain('Edge eroded');
  });

  it('returns CANCEL_ADVERSE when remainingEdge < minEdge threshold', () => {
    // sideFair=0.505, remainingEdge = round((0.505-0.50)*10000) - 50 = 50-50 = 0bps
    // 0 < 80 (default minEdge) → CANCEL_ADVERSE
    const result = evaluateMakerQuoteMaintenance({ ...baseInput, currentFairProbYes: 0.505 });
    expect(result.decision).toBe('CANCEL_ADVERSE');
    expect(result.remainingEdgeBps).toBe(0);
  });

  it('respects custom minRemainingEdgeBps', () => {
    // sideFair=0.506, remainingEdge = round((0.506-0.50)*10000) - 50 = 60-50 = 10bps
    // With minEdge=5 and initialEdge=15: 10 >= 5, 10 > 15*0.5=7.5, 10 < 15*0.8=12 → REPRICE
    const result = evaluateMakerQuoteMaintenance({
      ...baseInput,
      currentFairProbYes: 0.506,
      initialEdgeBps: 15,
      minRemainingEdgeBps: 5,
    });
    expect(result.decision).toBe('REPRICE');
  });

  it('handles NO side correctly', () => {
    // side=NO, sideFair = 1 - 0.55 = 0.45
    // remainingEdge = round((0.45-0.50)*10000) - 50 = -500-50 = -550bps → CANCEL_ADVERSE
    const result = evaluateMakerQuoteMaintenance({ ...baseInput, side: 'NO' });
    expect(result.decision).toBe('CANCEL_ADVERSE');
    expect(result.remainingEdgeBps).toBe(-550);
  });

  it('returns CANCEL_ADVERSE when currentFairProbYes is null', () => {
    const result = evaluateMakerQuoteMaintenance({ ...baseInput, currentFairProbYes: null });
    expect(result.decision).toBe('CANCEL_ADVERSE');
    expect(result.remainingEdgeBps).toBe(0);
    expect(result.suggestedLimitPrice).toBeNull();
    expect(result.reason).toContain('stale or non-finite');
  });

  it('returns CANCEL_ADVERSE when refQuoteAgeMs exceeds maxQuoteAgeMs', () => {
    const result = evaluateMakerQuoteMaintenance({ ...baseInput, refQuoteAgeMs: 100_000 });
    expect(result.decision).toBe('CANCEL_ADVERSE');
    expect(result.reason).toContain('stale or non-finite');
  });

  it('respects custom maxQuoteAgeMs', () => {
    const result = evaluateMakerQuoteMaintenance({ ...baseInput, refQuoteAgeMs: 60_000, maxQuoteAgeMs: 50_000 });
    expect(result.decision).toBe('CANCEL_ADVERSE');
  });

  it('returns CANCEL_ADVERSE when toxicityScore >= 0.7', () => {
    const result = evaluateMakerQuoteMaintenance({ ...baseInput, toxicityScore: 0.75 });
    expect(result.decision).toBe('CANCEL_ADVERSE');
    expect(result.remainingEdgeBps).toBe(0);
    expect(result.reason).toContain('High adverse toxicity');
  });

  it('returns CANCEL_ADVERSE for non-finite inputs', () => {
    expect(evaluateMakerQuoteMaintenance({ ...baseInput, restingLimitPrice: NaN }).decision).toBe('CANCEL_ADVERSE');
    expect(evaluateMakerQuoteMaintenance({ ...baseInput, initialEdgeBps: Infinity }).decision).toBe('CANCEL_ADVERSE');
    expect(evaluateMakerQuoteMaintenance({ ...baseInput, basisBufferBps: NaN }).decision).toBe('CANCEL_ADVERSE');
    expect(evaluateMakerQuoteMaintenance({ ...baseInput, refQuoteAgeMs: NaN }).decision).toBe('CANCEL_ADVERSE');
    expect(evaluateMakerQuoteMaintenance({ ...baseInput, toxicityScore: NaN }).decision).toBe('CANCEL_ADVERSE');
  });

  it('clamps suggestedLimitPrice upper bound to 0.96', () => {
    // sideFair=0.973, initialEdge=100, basis=0 → remainingEdge = round((0.973-0.97)*10000) - 0 = 30bps
    // 30 < 100*0.8=80 but >= 100*0.5=50? No, 30 < 50 → CANCEL_ADVERSE
    // Use initialEdge=50: 30 < 50*0.8=40 but >= 50*0.5=25 → REPRICE
    // repriced = clamp(0.973 - (50+0)/10000, 0.02, 0.96) = clamp(0.968, 0.02, 0.96) = 0.96
    const result = evaluateMakerQuoteMaintenance({
      side: 'YES',
      restingLimitPrice: 0.97,
      initialEdgeBps: 50,
      currentFairProbYes: 0.973,
      basisBufferBps: 0,
      refQuoteAgeMs: 10_000,
      toxicityScore: 0.2,
      minRemainingEdgeBps: 10,
    });
    expect(result.decision).toBe('REPRICE');
    expect(result.suggestedLimitPrice).toBe(0.96); // clamped to upper bound
  });

  it('clamps suggestedLimitPrice lower bound to 0.02', () => {
    // sideFair=0.018, initialEdge=200, basis=0 → remainingEdge = round((0.018-0.005)*10000) - 0 = 130bps
    // 130 < 200*0.8=160 but >= 200*0.5=100 → REPRICE
    // repriced = clamp(0.018 - (200+0)/10000, 0.02, 0.96) = clamp(-0.002, 0.02, 0.96) = 0.02
    const result = evaluateMakerQuoteMaintenance({
      side: 'YES',
      restingLimitPrice: 0.005,
      initialEdgeBps: 200,
      currentFairProbYes: 0.018,
      basisBufferBps: 0,
      refQuoteAgeMs: 10_000,
      toxicityScore: 0.2,
      minRemainingEdgeBps: 10,
    });
    expect(result.decision).toBe('REPRICE');
    expect(result.suggestedLimitPrice).toBe(0.02); // clamped to lower bound
  });

  it('exact boundary: toxicityScore === 0.7 triggers CANCEL_ADVERSE', () => {
    const result = evaluateMakerQuoteMaintenance({ ...baseInput, toxicityScore: 0.7 });
    expect(result.decision).toBe('CANCEL_ADVERSE');
    expect(result.reason).toContain('High adverse toxicity');
  });

  it('exact boundary: refQuoteAgeMs === maxQuoteAgeMs is NOT stale', () => {
    // age=90_000, maxAge=90_000 (default) → not > maxAge, so proceeds to edge check
    const result = evaluateMakerQuoteMaintenance({ ...baseInput, refQuoteAgeMs: 90_000 });
    expect(result.reason).not.toContain('stale');
  });

  it('exact boundary: remainingEdge === minEdge passes minEdge check', () => {
    // sideFair=0.508, remainingEdge = round((0.508-0.50)*10000) - 50 = 80-50 = 30bps
    // With minEdge=30, initialEdge=50: 30 >= 30 (passes minEdge), 30 > 25 (0.5×), 30 < 40 (0.8×) → REPRICE
    const result = evaluateMakerQuoteMaintenance({
      ...baseInput,
      currentFairProbYes: 0.508,
      initialEdgeBps: 50,
      minRemainingEdgeBps: 30,
    });
    expect(result.decision).toBe('REPRICE');
    expect(result.remainingEdgeBps).toBe(30);
  });

  it('exact boundary: remainingEdge === 0.5*initialEdge triggers CANCEL_ADVERSE', () => {
    // sideFair=0.51, remainingEdge = round((0.51-0.50)*10000) - 50 = 100-50 = 50bps
    // initialEdge=100: 50 <= 100*0.5=50 → CANCEL_ADVERSE (via <=)
    const result = evaluateMakerQuoteMaintenance({
      ...baseInput,
      currentFairProbYes: 0.51,
      initialEdgeBps: 100,
    });
    expect(result.decision).toBe('CANCEL_ADVERSE');
    expect(result.remainingEdgeBps).toBe(50);
  });

  it('exact boundary: remainingEdge === 0.8*initialEdge triggers KEEP', () => {
    // sideFair=0.516, remainingEdge = round((0.516-0.50)*10000) - 50 = 160-50 = 110bps
    // initialEdge=137.5: 110 < 137.5*0.8=110 is false (strict <) → KEEP
    const result = evaluateMakerQuoteMaintenance({
      ...baseInput,
      currentFairProbYes: 0.516,
      initialEdgeBps: 137.5,
    });
    expect(result.decision).toBe('KEEP');
    expect(result.remainingEdgeBps).toBe(110);
  });
});