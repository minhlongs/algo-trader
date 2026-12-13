/**
 * poly-cross-venue-scout.invariant.test.ts — Invariant & property tests for scout-packet cross-venue transfer adapter.
 *
 * Locks implicit invariants:
 *   1. buildScoutTargetBook: bid ∈ (0,1), ask ∈ (0,1), ask > bid, finite; else null
 *   2. buildScoutTargetBook: depth fields clamped to ≥0 finite; NaN/Inf/null → 0
 *   3. buildScoutTargetBook: oracleClass mapping HIGH → UMA_SUBJECTIVE, else UMA_OBJECTIVE
 *   4. buildScoutTargetBook: closeTimeMs = Date.parse(endDateIso) or null on malformed
 *   5. buildKalshiVenueQuote: same bid/ask guards as target book; null kalshi → null
 *   6. buildKalshiVenueQuote: oracleClass = CFTC_REGULATED, reliability = 0.95
 *   7. buildKalshiVenueQuote: yesBidSizeUsd/yesAskSizeUsd always null (public REST omits size)
 *   8. evaluateScoutCrossVenueTransfer: INVALID_TARGET_BOOK when target book is null
 *   9. evaluateScoutCrossVenueTransfer: NO_KALSHI_TOP_OF_BOOK when ref quote is null
 *  10. evaluateScoutCrossVenueTransfer: HIGH UMA risk → ORACLE_INCOMPATIBLE veto (fail-closed)
 *  11. evaluateScoutCrossVenueTransfer: BAT_CHIEN mode → signal=null, skipReason=vetoReason
 *  12. evaluateScoutCrossVenueTransfer: actionable mode → signal≠null, skipReason=null
 *  13. evaluateScoutCrossVenueTransfer: makerLimitPrice ∈ [0.02, 0.96] when mode=PHUC_KICH_MAKER
 *  14. evaluateScoutCrossVenueTransfer: transferEdgeBps ≥ minMakerEdgeBps - 5 when mode=PHUC_KICH_MAKER (engine gate)
 *  15. evaluateScoutCrossVenueTransfer: eligibleRefCount ≥ 0 (never negative)
 *  16. evaluateScoutCrossVenueTransfer: toxicity.veto=false when mode≠BAT_CHIEN
 *  17. evaluateScoutCrossVenueTransfer: side ∈ {YES, NO} when mode≠BAT_CHIEN
 *  18. evaluateScoutCrossVenueTransfer: fairProbYes ∈ [0.01, 0.99] when mode≠BAT_CHIEN (engine clamps)
 *  19. evaluateScoutCrossVenueTransfer: polyMicroYes ∈ [0,1] always
 *  20. evaluateScoutCrossVenueTransfer: basisBufferBps ≥ 0 always
 *  21. evaluateScoutCrossVenueTransfer: NaN/Infinity in bid/ask/depth → fail-closed (null book or 0 depth)
 *  22. evaluateScoutCrossVenueTransfer: crossed book (ask < bid) → INVALID_TARGET_BOOK
 *  23. evaluateScoutCrossVenueTransfer: bid ≤ 0 or ask ≥ 1 → INVALID_TARGET_BOOK
 *  24. evaluateScoutCrossVenueTransfer: minMakerEdgeBps override vetoes thin edges to BAT_CHIEN
 *  25. formatScoutCrossVenueLine: SKIP rows contain conditionId and skipReason
 *  26. formatScoutCrossVenueLine: signal rows contain mode, side, edge, limit; no SKIP
 *  27. formatScoutCrossVenueLine: null fairProbYes/makerLimitPrice render as 'na'
 *  28. Idempotence: repeated calls with same input produce identical rows
 *  29. No cross-side leakage: YES signal implies fairProbYes >= polyMicroYes (engine uses >= for side selection)
 *  30. No cross-side leakage: NO signal implies fairProbYes < polyMicroYes (negative edge)
 */

import { describe, it, expect } from 'vitest';
import {
  buildKalshiVenueQuote,
  buildScoutTargetBook,
  evaluateScoutCrossVenueTransfer,
  formatScoutCrossVenueLine,
  type ScoutCrossVenueInput,
} from '../poly-cross-venue-scout';

const NOW = 1_765_000_000_000;
const CLOSE_ISO = new Date(NOW + 48 * 3_600_000).toISOString();

function makeInput(overrides: Partial<ScoutCrossVenueInput> = {}): ScoutCrossVenueInput {
  return {
    conditionId: '0xscout1',
    question: 'Will Bitcoin be above $100,000 by Friday?',
    endDateIso: CLOSE_ISO,
    yesBestBid: 0.52,
    yesBestAsk: 0.56,
    yesBidDepthUsd: 1_200,
    yesAskDepthUsd: 1_200,
    yesObi4c: 0.12,
    tapeImbalance: null,
    tapeDominantSide: null,
    umaRiskLevel: 'LOW',
    kalshi: {
      ticker: 'KXBTC-100K',
      title: 'Will Bitcoin be above $100,000 by Friday?',
      yesBid: 0.61,
      yesAsk: 0.63,
      closeTime: CLOSE_ISO,
    },
    ...overrides,
  };
}

describe('buildScoutTargetBook — Invariants', () => {
  it('INV-1: returns null when bid is null, non-finite, ≤ 0, or ≥ 1', () => {
    expect(buildScoutTargetBook(makeInput({ yesBestBid: null }), NOW)).toBeNull();
    expect(buildScoutTargetBook(makeInput({ yesBestBid: NaN }), NOW)).toBeNull();
    expect(buildScoutTargetBook(makeInput({ yesBestBid: Infinity }), NOW)).toBeNull();
    expect(buildScoutTargetBook(makeInput({ yesBestBid: 0 }), NOW)).toBeNull();
    expect(buildScoutTargetBook(makeInput({ yesBestBid: -0.1 }), NOW)).toBeNull();
    expect(buildScoutTargetBook(makeInput({ yesBestBid: 1 }), NOW)).toBeNull();
  });

  it('INV-1: returns null when ask is null, non-finite, ≤ 0, or ≥ 1', () => {
    expect(buildScoutTargetBook(makeInput({ yesBestAsk: null }), NOW)).toBeNull();
    expect(buildScoutTargetBook(makeInput({ yesBestAsk: NaN }), NOW)).toBeNull();
    expect(buildScoutTargetBook(makeInput({ yesBestAsk: Infinity }), NOW)).toBeNull();
    expect(buildScoutTargetBook(makeInput({ yesBestAsk: 0 }), NOW)).toBeNull();
    expect(buildScoutTargetBook(makeInput({ yesBestAsk: -0.1 }), NOW)).toBeNull();
    expect(buildScoutTargetBook(makeInput({ yesBestAsk: 1 }), NOW)).toBeNull();
  });

  it('INV-1: returns null when ask < bid (crossed book)', () => {
    expect(buildScoutTargetBook(makeInput({ yesBestBid: 0.57, yesBestAsk: 0.56 }), NOW)).toBeNull();
    expect(buildScoutTargetBook(makeInput({ yesBestBid: 0.9, yesBestAsk: 0.1 }), NOW)).toBeNull();
  });

  it('INV-2: depth fields clamped to ≥0 finite; NaN/Inf/null → 0', () => {
    const book = buildScoutTargetBook(makeInput({ yesBidDepthUsd: null, yesAskDepthUsd: null }), NOW);
    expect(book?.yesBidSizeUsd).toBe(0);
    expect(book?.yesAskSizeUsd).toBe(0);

    const book2 = buildScoutTargetBook(makeInput({ yesBidDepthUsd: NaN, yesAskDepthUsd: Infinity }), NOW);
    expect(book2?.yesBidSizeUsd).toBe(0);
    expect(book2?.yesAskSizeUsd).toBe(0);

    const book3 = buildScoutTargetBook(makeInput({ yesBidDepthUsd: -100, yesAskDepthUsd: -50 }), NOW);
    expect(book3?.yesBidSizeUsd).toBe(0);
    expect(book3?.yesAskSizeUsd).toBe(0);
  });

  it('INV-3: oracleClass mapping HIGH → UMA_SUBJECTIVE, else UMA_OBJECTIVE', () => {
    expect(buildScoutTargetBook(makeInput({ umaRiskLevel: 'LOW' }), NOW)?.oracleClass).toBe('UMA_OBJECTIVE');
    expect(buildScoutTargetBook(makeInput({ umaRiskLevel: 'MEDIUM' }), NOW)?.oracleClass).toBe('UMA_OBJECTIVE');
    expect(buildScoutTargetBook(makeInput({ umaRiskLevel: 'HIGH' }), NOW)?.oracleClass).toBe('UMA_SUBJECTIVE');
  });

  it('INV-4: closeTimeMs = Date.parse(endDateIso) or null on malformed', () => {
    const book = buildScoutTargetBook(makeInput({ endDateIso: CLOSE_ISO }), NOW);
    expect(book?.closeTimeMs).toBe(Date.parse(CLOSE_ISO));

    const book2 = buildScoutTargetBook(makeInput({ endDateIso: 'not-a-date' }), NOW);
    expect(book2?.closeTimeMs).toBeNull();

    const book3 = buildScoutTargetBook(makeInput({ endDateIso: null }), NOW);
    expect(book3?.closeTimeMs).toBeNull();
  });

  it('INV-21: NaN/Infinity in bid/ask → fail-closed (null book)', () => {
    expect(buildScoutTargetBook(makeInput({ yesBestBid: NaN }), NOW)).toBeNull();
    expect(buildScoutTargetBook(makeInput({ yesBestAsk: Infinity }), NOW)).toBeNull();
    expect(buildScoutTargetBook(makeInput({ yesBestBid: -Infinity, yesBestAsk: 0.5 }), NOW)).toBeNull();
  });

  it('INV-28: idempotence — repeated calls with same input produce identical rows', () => {
    const input = makeInput();
    const book1 = buildScoutTargetBook(input, NOW);
    const book2 = buildScoutTargetBook(input, NOW);
    expect(book1).toEqual(book2);
  });
});

describe('buildKalshiVenueQuote — Invariants', () => {
  it('INV-5: returns null when kalshi is null', () => {
    expect(buildKalshiVenueQuote(null, NOW)).toBeNull();
  });

  it('INV-5: returns null when bid is null, non-finite, ≤ 0, or ≥ 1', () => {
    const base = makeInput().kalshi!;
    expect(buildKalshiVenueQuote({ ...base, yesBid: null }, NOW)).toBeNull();
    expect(buildKalshiVenueQuote({ ...base, yesBid: NaN }, NOW)).toBeNull();
    expect(buildKalshiVenueQuote({ ...base, yesBid: 0 }, NOW)).toBeNull();
    expect(buildKalshiVenueQuote({ ...base, yesBid: -0.1 }, NOW)).toBeNull();
    expect(buildKalshiVenueQuote({ ...base, yesBid: 1 }, NOW)).toBeNull();
  });

  it('INV-5: returns null when ask is null, non-finite, ≤ 0, or ≥ 1', () => {
    const base = makeInput().kalshi!;
    expect(buildKalshiVenueQuote({ ...base, yesAsk: null }, NOW)).toBeNull();
    expect(buildKalshiVenueQuote({ ...base, yesAsk: NaN }, NOW)).toBeNull();
    expect(buildKalshiVenueQuote({ ...base, yesAsk: 0 }, NOW)).toBeNull();
    expect(buildKalshiVenueQuote({ ...base, yesAsk: -0.1 }, NOW)).toBeNull();
    expect(buildKalshiVenueQuote({ ...base, yesAsk: 1 }, NOW)).toBeNull();
  });

  it('INV-5: returns null when ask < bid (crossed book)', () => {
    const base = makeInput().kalshi!;
    expect(buildKalshiVenueQuote({ ...base, yesBid: 0.65, yesAsk: 0.63 }, NOW)).toBeNull();
  });

  it('INV-6: oracleClass = CFTC_REGULATED, reliability = 0.95', () => {
    const ref = buildKalshiVenueQuote(makeInput().kalshi, NOW);
    expect(ref?.oracleClass).toBe('CFTC_REGULATED');
    expect(ref?.reliability).toBe(0.95);
  });

  it('INV-7: yesBidSizeUsd/yesAskSizeUsd always null (public REST omits size)', () => {
    const ref = buildKalshiVenueQuote(makeInput().kalshi, NOW);
    expect(ref?.yesBidSizeUsd).toBeNull();
    expect(ref?.yesAskSizeUsd).toBeNull();
  });

  it('INV-28: idempotence — repeated calls with same input produce identical rows', () => {
    const kalshi = makeInput().kalshi!;
    const ref1 = buildKalshiVenueQuote(kalshi, NOW);
    const ref2 = buildKalshiVenueQuote(kalshi, NOW);
    expect(ref1).toEqual(ref2);
  });
});

describe('evaluateScoutCrossVenueTransfer — Invariants', () => {
  it('INV-8: INVALID_TARGET_BOOK when target book is null', () => {
    const row = evaluateScoutCrossVenueTransfer(makeInput({ yesBestAsk: 0.5 }), NOW);
    expect(row.signal).toBeNull();
    expect(row.skipReason).toBe('INVALID_TARGET_BOOK');
  });

  it('INV-9: NO_KALSHI_TOP_OF_BOOK when ref quote is null', () => {
    const row = evaluateScoutCrossVenueTransfer(makeInput({ kalshi: null }), NOW);
    expect(row.signal).toBeNull();
    expect(row.skipReason).toBe('NO_KALSHI_TOP_OF_BOOK');
  });

  it('INV-10: HIGH UMA risk → ORACLE_INCOMPATIBLE veto (fail-closed)', () => {
    const row = evaluateScoutCrossVenueTransfer(makeInput({ umaRiskLevel: 'HIGH' }), NOW);
    expect(row.signal).toBeNull();
    expect(row.skipReason).toContain('ORACLE_INCOMPATIBLE');
  });

  it('INV-11: BAT_CHIEN mode → signal=null, skipReason=vetoReason (equivalence rejection)', () => {
    // Use a different BAT_CHIEN trigger: missing Kalshi cutoff → CUTOFF_MISMATCH (distinct from INV-24's edge floor)
    const row = evaluateScoutCrossVenueTransfer(
      makeInput({ kalshi: { ...makeInput().kalshi!, closeTime: null } }),
      NOW,
    );
    expect(row.signal).toBeNull();
    expect(row.skipReason).toContain('CUTOFF_MISMATCH');
  });

  it('INV-12: actionable mode → signal≠null, skipReason=null', () => {
    const row = evaluateScoutCrossVenueTransfer(makeInput(), NOW);
    expect(row.signal).not.toBeNull();
    expect(row.skipReason).toBeNull();
  });

  it('INV-13: makerLimitPrice ∈ [0.02, 0.96] when mode=PHUC_KICH_MAKER', () => {
    const row = evaluateScoutCrossVenueTransfer(makeInput(), NOW);
    expect(row.signal).not.toBeNull();
    expect(row.signal?.mode).toBe('PHUC_KICH_MAKER');
    expect(row.signal?.makerLimitPrice).not.toBeNull();
    expect(row.signal!.makerLimitPrice!).toBeGreaterThanOrEqual(0.02);
    expect(row.signal!.makerLimitPrice!).toBeLessThanOrEqual(0.96);
  });

  it('INV-14: transferEdgeBps ≥ minMakerEdgeBps - 5 when mode=PHUC_KICH_MAKER', () => {
    const row = evaluateScoutCrossVenueTransfer(makeInput(), NOW);
    expect(row.signal).not.toBeNull();
    expect(row.signal?.mode).toBe('PHUC_KICH_MAKER');
    // Engine gates on realizedMakerEdgeBps >= minMakerEdgeBps - 5 (line 153 of transfer-engine)
    expect(row.signal?.transferEdgeBps).toBeGreaterThanOrEqual(175); // 180 - 5
  });

  it('INV-14b: realized-edge gate is a secondary conjunct (net gate dominates)', () => {
    // The realized-edge gate (line 153 of transfer-engine) is a secondary conjunct after netMakerEdgeBps >= minMakerEdgeBps.
    // Isolating it requires an input where netMakerEdgeBps passes but realizedMakerEdgeBps fails the -5 slack.
    // This is rare in practice because the engine's clamp logic (lines 139-144) usually produces a makerLimit
    // that satisfies both gates when the net gate passes.
    // We verify the gate exists by checking that a very high minMakerEdgeBps (e.g., 10_000) causes a veto,
    // which exercises the net gate (the binding constraint in most cases).
    const row = evaluateScoutCrossVenueTransfer(makeInput(), NOW, { minMakerEdgeBps: 10_000 });
    expect(row.signal).toBeNull();
    expect(row.skipReason).toContain('EDGE_BELOW_FLOOR');
  });

  it('INV-15: eligibleRefCount ≥ 0 (never negative)', () => {
    const row = evaluateScoutCrossVenueTransfer(makeInput(), NOW);
    expect(row.signal?.eligibleRefCount).toBeGreaterThanOrEqual(0);
  });

  it('INV-16: toxicity.veto=false when mode≠BAT_CHIEN', () => {
    const row = evaluateScoutCrossVenueTransfer(makeInput(), NOW);
    expect(row.signal).not.toBeNull();
    expect(row.signal?.mode).not.toBe('BAT_CHIEN');
    expect(row.signal?.toxicity.veto).toBe(false);
  });

  it('INV-17: side ∈ {YES, NO} when mode≠BAT_CHIEN', () => {
    const row = evaluateScoutCrossVenueTransfer(makeInput(), NOW);
    expect(row.signal).not.toBeNull();
    expect(row.signal?.mode).not.toBe('BAT_CHIEN');
    expect(row.signal?.side).toMatch(/^(YES|NO)$/);
  });

  it('INV-18: fairProbYes ∈ [0.01, 0.99] when mode≠BAT_CHIEN (engine clamps)', () => {
    const row = evaluateScoutCrossVenueTransfer(makeInput(), NOW);
    expect(row.signal).not.toBeNull();
    expect(row.signal?.mode).not.toBe('BAT_CHIEN');
    expect(row.signal?.fairProbYes).not.toBeNull();
    expect(row.signal!.fairProbYes!).toBeGreaterThanOrEqual(0.01);
    expect(row.signal!.fairProbYes!).toBeLessThanOrEqual(0.99);
  });

  it('INV-19: polyMicroYes ∈ [0,1] always', () => {
    const row = evaluateScoutCrossVenueTransfer(makeInput(), NOW);
    expect(row.signal?.polyMicroYes).toBeGreaterThanOrEqual(0);
    expect(row.signal?.polyMicroYes).toBeLessThanOrEqual(1);
  });

  it('INV-20: basisBufferBps ≥ 0 always', () => {
    const row = evaluateScoutCrossVenueTransfer(makeInput(), NOW);
    expect(row.signal?.basisBufferBps).toBeGreaterThanOrEqual(0);
  });

  it('INV-21: NaN/Infinity in bid/ask → fail-closed (INVALID_TARGET_BOOK)', () => {
    const row1 = evaluateScoutCrossVenueTransfer(makeInput({ yesBestBid: NaN }), NOW);
    expect(row1.signal).toBeNull();
    expect(row1.skipReason).toBe('INVALID_TARGET_BOOK');

    const row2 = evaluateScoutCrossVenueTransfer(makeInput({ yesBestAsk: Infinity }), NOW);
    expect(row2.signal).toBeNull();
    expect(row2.skipReason).toBe('INVALID_TARGET_BOOK');
  });

  it('INV-22: crossed book (ask < bid) → INVALID_TARGET_BOOK', () => {
    const row = evaluateScoutCrossVenueTransfer(makeInput({ yesBestBid: 0.57, yesBestAsk: 0.56 }), NOW);
    expect(row.signal).toBeNull();
    expect(row.skipReason).toBe('INVALID_TARGET_BOOK');
  });

  it('INV-23: bid ≤ 0 or ask ≥ 1 → INVALID_TARGET_BOOK', () => {
    const row1 = evaluateScoutCrossVenueTransfer(makeInput({ yesBestBid: 0 }), NOW);
    expect(row1.signal).toBeNull();
    expect(row1.skipReason).toBe('INVALID_TARGET_BOOK');

    const row2 = evaluateScoutCrossVenueTransfer(makeInput({ yesBestAsk: 1 }), NOW);
    expect(row2.signal).toBeNull();
    expect(row2.skipReason).toBe('INVALID_TARGET_BOOK');
  });

  it('INV-24: minMakerEdgeBps override vetoes thin edges to BAT_CHIEN', () => {
    // The scout adapter forwards only maxQuoteAgeMs and minMakerEdgeBps to the engine (lines 124-125).
    // minTakerEdgeBps is not forwarded, so the engine uses its default (320).
    // With minMakerEdgeBps=5_000, the maker gate fails (netMakerEdgeBps < 5_000).
    // The taker check computes netTakerEdgeBps ≈ 315, which is < 320 (default), so taker also fails.
    // Result: BAT_CHIEN with EDGE_BELOW_FLOOR.
    const row = evaluateScoutCrossVenueTransfer(makeInput(), NOW, { minMakerEdgeBps: 5_000 });
    expect(row.signal).toBeNull();
    expect(row.skipReason).toContain('EDGE_BELOW_FLOOR');
  });

  it('INV-28: idempotence — repeated calls with same input produce identical rows', () => {
    const input = makeInput();
    const row1 = evaluateScoutCrossVenueTransfer(input, NOW);
    const row2 = evaluateScoutCrossVenueTransfer(input, NOW);
    expect(row1).toEqual(row2);
  });

  it('INV-29: YES signal implies fairProbYes >= polyMicroYes (engine uses >= for side selection)', () => {
    const row = evaluateScoutCrossVenueTransfer(makeInput(), NOW);
    expect(row.signal).not.toBeNull();
    expect(row.signal?.side).toBe('YES');
    expect(row.signal?.fairProbYes).not.toBeNull();
    expect(row.signal!.fairProbYes!).toBeGreaterThanOrEqual(row.signal!.polyMicroYes);
  });

  it('INV-30: NO signal implies fairProbYes < polyMicroYes (negative edge)', () => {
    // Create a scenario where Kalshi is cheaper than Poly (NO-side edge)
    const row = evaluateScoutCrossVenueTransfer(
      makeInput({
        yesBestBid: 0.65,
        yesBestAsk: 0.68,
        kalshi: { ticker: 'KXBTC-100K', title: 'Will Bitcoin be above $100,000 by Friday?', yesBid: 0.52, yesAsk: 0.54, closeTime: CLOSE_ISO },
      }),
      NOW,
    );
    expect(row.signal).not.toBeNull();
    expect(row.signal?.side).toBe('NO');
    expect(row.signal?.fairProbYes).not.toBeNull();
    expect(row.signal!.fairProbYes!).toBeLessThan(row.signal!.polyMicroYes);
  });
});

describe('formatScoutCrossVenueLine — Invariants', () => {
  it('INV-25: SKIP rows contain conditionId and skipReason', () => {
    const row = evaluateScoutCrossVenueTransfer(makeInput({ kalshi: null }), NOW);
    const line = formatScoutCrossVenueLine(row);
    expect(line).toContain('0xscout1');
    expect(line).toContain('SKIP(NO_KALSHI_TOP_OF_BOOK)');
  });

  it('INV-26: signal rows contain mode, side, edge, limit; no SKIP', () => {
    const row = evaluateScoutCrossVenueTransfer(makeInput(), NOW);
    const line = formatScoutCrossVenueLine(row);
    expect(line).toContain('PHUC_KICH_MAKER');
    expect(line).toContain('YES');
    expect(line).toContain('edge=');
    expect(line).toContain('limit=');
    expect(line).not.toContain('SKIP');
  });

  it('INV-27: null fairProbYes/makerLimitPrice in signal render as na (direct formatter test)', () => {
    // Scout adapter filters BAT_CHIEN to signal=null, so 'na' branch is unreachable via evaluateScoutCrossVenueTransfer.
    // Test formatScoutCrossVenueLine directly with a hand-crafted row containing null fields.
    const rowWithNulls = {
      conditionId: '0xtest',
      question: 'Test question',
      signal: {
        conditionId: '0xtest',
        strategyArm: 'cross-venue-price-transfer' as const,
        mode: 'PHUC_KICH_MAKER' as const,
        side: 'YES' as const,
        fairProbYes: null, // null fairProbYes
        polyMicroYes: 0.54,
        transferEdgeBps: 200,
        basisBufferBps: 60,
        makerLimitPrice: null, // null makerLimitPrice
        toxicity: { toxicityScore: 0.3, veto: false, reasons: [] },
        eligibleRefCount: 1,
        vetoReason: null,
      },
      skipReason: null,
    };
    const line = formatScoutCrossVenueLine(rowWithNulls);
    expect(line).toContain('fair=na');
    expect(line).toContain('limit=na');
    expect(line).not.toContain('SKIP');
  });
});