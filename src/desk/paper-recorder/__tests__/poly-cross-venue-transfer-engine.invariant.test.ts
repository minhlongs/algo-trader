/**
 * poly-cross-venue-transfer-engine.invariant.test.ts — Invariant & Property Tests for
 * the Non-Candle Cross-Venue Price-Transfer Engine (poly-cross-venue-transfer-engine.ts).
 *
 * EVERGREEN-INVARIANT-POLY-CROSS-VENUE-TRANSFER-EN: hunt implicit invariants & counterexamples.
 *
 * Locks down (code loci in poly-cross-venue-transfer-engine.ts):
 *  I1  Structural output hygiene: strategyArm always 'cross-venue-price-transfer'; conditionId
 *      mirrors the target; fairProbYes null-or-finite; polyMicroYes & basisBufferBps finite &
 *      >= 0; toxicity.toxicityScore finite in [0, 1]; eligibleRefCount a non-negative integer.
 *  I2  Mode contract (mutually exclusive, exhaustive): BAT_CHIEN => makerLimitPrice null +
 *      non-null vetoReason; PHUC_KICH_MAKER => makerLimitPrice non-null, vetoReason null,
 *      limit in [0.02, 0.96], limit < sideAsk, transferEdgeBps >= minMakerEdgeBps;
 *      HOA_CONG_TAKER => makerLimitPrice null, vetoReason null, transferEdgeBps >= minTakerEdgeBps.
 *      Maker-dominance is bounded, not absolute: for books with spread >= 1e-4 the maker fallback
 *      (sideBid <= maxMakerLimit => limit = sideBid) fires, so makerLimit is null only when
 *      fair < sideBid + buffer — which contradicts the taker's fair >= sideAsk + buffer + fees
 *      (sideAsk > sideBid), making HOA_CONG_TAKER unreachable there (locked by the spread >= 1e-4
 *      sweep). BUT for sub-tick / zero-spread books the r4() rounding collapses the side book
 *      (sideBid = r4(1 - yesAsk), sideAsk = r4(1 - yesBid) become equal), the fallback's
 *      sideBid < sideAsk guard fails, makerLimit goes null, and the taker branch DOES fire
 *      (locked by explicit counterexamples below). A taker signal on a normal-spread book would
 *      still imply an internal inconsistency.
 *  I3  Side determination: side === 'YES' iff composite fair >= poly microprice; NO-side maker
 *      limit derived from the complementary book (1 - yesAsk / 1 - yesBid), never leaking the
 *      YES-side price into a NO quote (cross-side leakage guard).
 *  I4  Target-book gate: non-finite bid/ask, yesBid <= 0, yesAsk >= 1, or crossed book
 *      (ask < bid) => BAT_CHIEN + INVALID_TARGET_BOOK (fail-closed, no partial signal).
 *  I5  Reference gate: empty / all-rejected refs => BAT_CHIEN + NO_ELIGIBLE_REF_QUOTES or
 *      EQUIVALENCE_REJECTED(<code>); eligibleRefCount equals the number of verified refs.
 *  I6  Toxicity veto precedence: a toxic book vetoes to BAT_CHIEN + TOXICITY_VETO(...) even
 *      when side & fairProbYes are populated (veto dominates edge/maker/taker paths).
 *  I7  Determinism: pure function — same input => deep-equal output (no clock/random/mutation).
 *  I8  Maker-limit placement: PHUC_KICH_MAKER limit always within the target spread
 *      (sideBid <= limit < sideAsk; the fallback path may place it exactly at sideBid), never
 *      at or beyond the ask (no self-cross / adverse pick-up), and clamped to [0.02, 0.96].
 */

import { describe, it, expect } from 'vitest';
import { evaluateCrossVenueTransfer } from '../poly-cross-venue-transfer-engine';
import type {
  CrossVenueTransferSignal,
  PolymarketTargetBook,
  VenueL2Quote,
} from '../poly-cross-venue-types';

const NOW = 1_765_000_000_000;
const CLOSE = NOW + 48 * 3_600_000;

function makePoly(overrides: Partial<PolymarketTargetBook> = {}): PolymarketTargetBook {
  return {
    conditionId: '0xcross-inv',
    title: 'Will Bitcoin be above $100,000 by Friday?',
    yesBid: 0.52,
    yesAsk: 0.56,
    yesBidSizeUsd: 1_200,
    yesAskSizeUsd: 1_200,
    closeTimeMs: CLOSE,
    oracleClass: 'EXCHANGE_INDEX',
    yesObi4c: 0.12,
    tapeImbalance: 0.15,
    tapeDominantSide: 'YES',
    observedAtMs: NOW,
    ...overrides,
  };
}

function makeRef(overrides: Partial<VenueL2Quote> = {}): VenueL2Quote {
  return {
    venue: 'kalshi',
    contractId: 'KXBTC-100K',
    title: 'Bitcoin above $100k at Friday close',
    yesBid: 0.61,
    yesAsk: 0.63,
    yesBidSizeUsd: 8_000,
    yesAskSizeUsd: 4_000,
    observedAtMs: NOW - 5_000,
    closeTimeMs: CLOSE + 2 * 3_600_000,
    oracleClass: 'CFTC_REGULATED',
    reliability: 0.95,
    velocityBpsPerMin: 12,
    ...overrides,
  };
}

/** Assert I1: structural output hygiene holds for ANY signal. */
function expectStructuralInvariants(sig: CrossVenueTransferSignal, target: PolymarketTargetBook): void {
  expect(sig.strategyArm).toBe('cross-venue-price-transfer');
  expect(sig.conditionId).toBe(target.conditionId);
  expect(sig.fairProbYes === null || Number.isFinite(sig.fairProbYes)).toBe(true);
  expect(Number.isFinite(sig.polyMicroYes)).toBe(true);
  expect(sig.polyMicroYes).toBeGreaterThanOrEqual(0);
  expect(Number.isFinite(sig.basisBufferBps)).toBe(true);
  expect(sig.basisBufferBps).toBeGreaterThanOrEqual(0);
  expect(Number.isFinite(sig.toxicity.toxicityScore)).toBe(true);
  expect(sig.toxicity.toxicityScore).toBeGreaterThanOrEqual(0);
  expect(sig.toxicity.toxicityScore).toBeLessThanOrEqual(1);
  expect(Number.isInteger(sig.eligibleRefCount)).toBe(true);
  expect(sig.eligibleRefCount).toBeGreaterThanOrEqual(0);
}

/** Assert I2: the mode-specific contract holds for ANY signal. */
function expectModeContract(sig: CrossVenueTransferSignal, minMaker: number, minTaker: number): void {
  if (sig.mode === 'BAT_CHIEN') {
    expect(sig.makerLimitPrice).toBeNull();
    expect(sig.vetoReason).not.toBeNull();
    return;
  }
  expect(sig.vetoReason).toBeNull();
  if (sig.mode === 'PHUC_KICH_MAKER') {
    expect(sig.makerLimitPrice).not.toBeNull();
    expect(sig.makerLimitPrice!).toBeGreaterThanOrEqual(0.02);
    expect(sig.makerLimitPrice!).toBeLessThanOrEqual(0.96);
    // Engine gate (poly-cross-venue-transfer-engine.ts:153) guarantees realizedMakerEdgeBps >=
    // minMakerEdgeBps - 5 (a 5bps tolerance), and reports that value as transferEdgeBps.
    expect(sig.transferEdgeBps).toBeGreaterThanOrEqual(minMaker - 5);
    return;
  }
  // HOA_CONG_TAKER
  expect(sig.makerLimitPrice).toBeNull();
  expect(sig.transferEdgeBps).toBeGreaterThanOrEqual(minTaker);
}

describe('poly-cross-venue-transfer-engine invariant: structural output hygiene (I1)', () => {
  it('holds across maker, taker, and every BAT_CHIEN branch', () => {
    const maker = evaluateCrossVenueTransfer(makePoly(), [makeRef()], { nowMs: NOW });
    expect(maker.mode).toBe('PHUC_KICH_MAKER');
    expectStructuralInvariants(maker, makePoly());

    const noSide = evaluateCrossVenueTransfer(makePoly(), [makeRef({ yesBid: 0.40, yesAsk: 0.42 })], { nowMs: NOW });
    expect(noSide.side).toBe('NO');
    expectStructuralInvariants(noSide, makePoly());

    const edgeFloor = evaluateCrossVenueTransfer(makePoly(), [makeRef({ yesBid: 0.52, yesAsk: 0.54 })], { nowMs: NOW });
    expect(edgeFloor.mode).toBe('BAT_CHIEN');
    expectStructuralInvariants(edgeFloor, makePoly());

    const invalid = evaluateCrossVenueTransfer(makePoly({ yesBid: Number.NaN }), [makeRef()], { nowMs: NOW });
    expect(invalid.mode).toBe('BAT_CHIEN');
    expectStructuralInvariants(invalid, makePoly({ yesBid: Number.NaN }));
  });

  it('keeps fairProbYes null-or-finite and toxicity score in [0,1] over a bid/ask sweep', () => {
    for (let bid = 0.30; bid <= 0.70; bid += 0.05) {
      const ask = bid + 0.04;
      const poly = makePoly({ yesBid: bid, yesAsk: ask });
      for (const refBid of [0.35, 0.5, 0.65, 0.8]) {
        const sig = evaluateCrossVenueTransfer(poly, [makeRef({ yesBid: refBid, yesAsk: refBid + 0.02 })], { nowMs: NOW });
        expectStructuralInvariants(sig, poly);
        if (sig.fairProbYes !== null) {
          expect(sig.fairProbYes).toBeGreaterThanOrEqual(0);
          expect(sig.fairProbYes).toBeLessThanOrEqual(1);
        }
      }
    }
  });
});

describe('poly-cross-venue-transfer-engine invariant: mode contract (I2)', () => {
  it('BAT_CHIEN never carries a maker limit and always carries a veto reason', () => {
    const cases: Array<[PolymarketTargetBook, VenueL2Quote[]]> = [
      [makePoly({ yesBid: Number.NaN }), [makeRef()]],
      [makePoly(), []],
      [makePoly(), [makeRef({ closeTimeMs: CLOSE + 36 * 3_600_000 })]],
      [makePoly(), [makeRef({ yesBid: 0.52, yesAsk: 0.54 })]],
    ];
    for (const [poly, refs] of cases) {
      const sig = evaluateCrossVenueTransfer(poly, refs, { nowMs: NOW });
      expect(sig.mode).toBe('BAT_CHIEN');
      expect(sig.makerLimitPrice).toBeNull();
      expect(sig.vetoReason).not.toBeNull();
    }
  });

  it('PHUC_KICH_MAKER carries a bounded in-spread limit with no veto', () => {
    const sig = evaluateCrossVenueTransfer(makePoly(), [makeRef()], { nowMs: NOW });
    expect(sig.mode).toBe('PHUC_KICH_MAKER');
    expectModeContract(sig, 180, 320);
    expect(sig.makerLimitPrice!).toBeLessThan(0.96);
    expect(sig.makerLimitPrice!).toBeGreaterThan(0.02);
  });

  it('is maker-dominant for normal-spread books: HOA_CONG_TAKER never fires when spread >= 1e-4', () => {
    // Bounded maker-dominance (poly-cross-venue-transfer-engine.ts:139-187): for spread >= 1e-4 the
    // maker fallback (sideBid < sideAsk && sideBid <= maxMakerLimit => makerLimit = sideBid) fires,
    // so makerLimit is null only when fair < sideBid + buffer — which contradicts the taker's
    // fair >= sideAsk + buffer + fees (sideAsk > sideBid). A taker signal on a normal-spread book
    // would imply an internal inconsistency.
    const poly = makePoly({ yesBid: 0.30, yesAsk: 0.34, yesBidSizeUsd: 200, yesAskSizeUsd: 200 });
    const sig = evaluateCrossVenueTransfer(poly, [makeRef({ yesBid: 0.72, yesAsk: 0.74 })], { nowMs: NOW });
    expect(sig.mode).not.toBe('HOA_CONG_TAKER');
  });

  it('never emits HOA_CONG_TAKER across a wide bid/ask x ref-fair sweep (spread >= 1e-4)', () => {
    let takerCount = 0;
    let liveCount = 0;
    for (let bid = 0.1; bid <= 0.9; bid += 0.05) {
      for (const spread of [0.002, 0.01, 0.04, 0.1]) {
        const ask = Math.min(bid + spread, 0.995);
        if (ask <= bid) continue;
        for (let refBid = 0.05; refBid <= 0.95; refBid += 0.05) {
          const poly = makePoly({ yesBid: bid, yesAsk: ask });
          const sig = evaluateCrossVenueTransfer(poly, [makeRef({ yesBid: refBid, yesAsk: refBid + 0.002 })], { nowMs: NOW });
          if (sig.mode === 'HOA_CONG_TAKER') takerCount++;
          if (sig.mode !== 'BAT_CHIEN') liveCount++;
        }
      }
    }
    expect(takerCount).toBe(0);
    // Sanity: the sweep actually exercised the live (non-veto) path (non-vacuous).
    expect(liveCount).toBeGreaterThan(0);
  });

  it('HOA_CONG_TAKER IS reachable for sub-tick / zero-spread books (r4 side-book collapse)', () => {
    // Counterexample (regression guard against the false "taker is unreachable" claim): when the
    // raw spread is below the r4() rounding granularity (1e-4), the side book collapses
    // (sideBid === sideAsk), the maker fallback's sideBid < sideAsk guard fails, makerLimit goes
    // null, and the taker branch fires. The I4 gate only rejects ask < bid, so a zero-spread book
    // (yesBid === yesAsk) is "valid" and reaches the same path.
    const subTick = evaluateCrossVenueTransfer(
      makePoly({ yesBid: 0.5, yesAsk: 0.50005 }),
      [makeRef({ yesBid: 0.06, yesAsk: 0.062 })],
      { nowMs: NOW },
    );
    expect(subTick.mode).toBe('HOA_CONG_TAKER');
    expect(subTick.side).toBe('NO');
    expect(subTick.makerLimitPrice).toBeNull();
    expect(subTick.vetoReason).toBeNull();
    expect(subTick.transferEdgeBps).toBeGreaterThanOrEqual(320);

    const zeroSpread = evaluateCrossVenueTransfer(
      makePoly({ yesBid: 0.5, yesAsk: 0.5 }),
      [makeRef({ yesBid: 0.91, yesAsk: 0.912 })],
      { nowMs: NOW },
    );
    expect(zeroSpread.mode).toBe('HOA_CONG_TAKER');
    expect(zeroSpread.side).toBe('YES');
    expect(zeroSpread.makerLimitPrice).toBeNull();
    expect(zeroSpread.vetoReason).toBeNull();
    expect(zeroSpread.transferEdgeBps).toBeGreaterThanOrEqual(320);
  });

  it('mode is exhaustive: every signal is one of the three documented modes', () => {
    const poly = makePoly();
    const refs = [makeRef(), makeRef({ venue: 'deribit_implied', yesBid: 0.66, yesAsk: 0.68 })];
    for (const sig of [
      evaluateCrossVenueTransfer(poly, refs, { nowMs: NOW }),
      evaluateCrossVenueTransfer(poly, [], { nowMs: NOW }),
      evaluateCrossVenueTransfer(makePoly({ yesAsk: 1.2 }), refs, { nowMs: NOW }),
    ]) {
      expect(['PHUC_KICH_MAKER', 'HOA_CONG_TAKER', 'BAT_CHIEN']).toContain(sig.mode);
    }
  });
});

describe('poly-cross-venue-transfer-engine invariant: side determination & cross-side leakage (I3)', () => {
  it('side is YES when the composite fair sits above the poly microprice', () => {
    const sig = evaluateCrossVenueTransfer(makePoly(), [makeRef()], { nowMs: NOW });
    expect(sig.side).toBe('YES');
    expect(sig.fairProbYes!).toBeGreaterThan(sig.polyMicroYes);
  });

  it('side is NO when the composite fair sits below the poly microprice', () => {
    const sig = evaluateCrossVenueTransfer(makePoly(), [makeRef({ yesBid: 0.40, yesAsk: 0.42 })], { nowMs: NOW });
    expect(sig.side).toBe('NO');
    expect(sig.fairProbYes!).toBeLessThan(sig.polyMicroYes);
  });

  it('NO-side maker limit mirrors the complementary book and never leaks the YES ask', () => {
    const poly = makePoly({ yesBid: 0.52, yesAsk: 0.56 });
    const sig = evaluateCrossVenueTransfer(poly, [makeRef({ yesBid: 0.38, yesAsk: 0.40 })], { nowMs: NOW });
    expect(sig.side).toBe('NO');
    // Unconditional mode lock so the leakage guard below cannot silently no-op if the mode changes.
    expect(sig.mode).toBe('PHUC_KICH_MAKER');
    expect(sig.makerLimitPrice).not.toBeNull();
    // NO bid = 1 - yesAsk = 0.44, NO ask = 1 - yesBid = 0.48.
    const noBid = 1 - poly.yesAsk;
    const noAsk = 1 - poly.yesBid;
    expect(sig.makerLimitPrice!).toBeGreaterThanOrEqual(noBid);
    expect(sig.makerLimitPrice!).toBeLessThanOrEqual(noAsk);
    // Cross-side leakage guard: a NO limit must never ride the YES ask.
    expect(sig.makerLimitPrice!).toBeLessThan(noAsk + 1e-9);
  });

  it('BAT_CHIEN from an invalid book leaves side null (no partial side leak)', () => {
    const sig = evaluateCrossVenueTransfer(makePoly({ yesBid: -0.1 }), [makeRef()], { nowMs: NOW });
    expect(sig.mode).toBe('BAT_CHIEN');
    expect(sig.side).toBeNull();
    expect(sig.fairProbYes).toBeNull();
  });
});

describe('poly-cross-venue-transfer-engine invariant: target-book gate (I4)', () => {
  it('rejects non-finite, out-of-bounds, and crossed books fail-closed', () => {
    const bad: Array<Partial<PolymarketTargetBook>> = [
      { yesBid: Number.NaN },
      { yesAsk: Number.NaN },
      { yesBid: Number.POSITIVE_INFINITY },
      { yesBid: 0 },
      { yesBid: -0.5 },
      { yesAsk: 1 },
      { yesAsk: 1.5 },
      { yesBid: 0.6, yesAsk: 0.55 }, // crossed
    ];
    for (const override of bad) {
      const poly = makePoly(override);
      const sig = evaluateCrossVenueTransfer(poly, [makeRef()], { nowMs: NOW });
      expect(sig.mode).toBe('BAT_CHIEN');
      expect(sig.vetoReason).toBe('INVALID_TARGET_BOOK');
      expect(sig.makerLimitPrice).toBeNull();
    }
  });

  it('accepts the boundary-valid book yesBid>0 and yesAsk<1 with ask>=bid', () => {
    const sig = evaluateCrossVenueTransfer(makePoly({ yesBid: 0.001, yesAsk: 0.999 }), [makeRef()], { nowMs: NOW });
    expect(sig.vetoReason).not.toBe('INVALID_TARGET_BOOK');
  });
});

describe('poly-cross-venue-transfer-engine invariant: reference gate (I5)', () => {
  it('empty refs => BAT_CHIEN + NO_ELIGIBLE_REF_QUOTES with zero eligible count', () => {
    const sig = evaluateCrossVenueTransfer(makePoly(), [], { nowMs: NOW });
    expect(sig.mode).toBe('BAT_CHIEN');
    expect(sig.vetoReason).toBe('NO_ELIGIBLE_REF_QUOTES');
    expect(sig.eligibleRefCount).toBe(0);
  });

  it('all-rejected refs => EQUIVALENCE_REJECTED(<code>) with zero eligible count', () => {
    const sig = evaluateCrossVenueTransfer(makePoly(), [makeRef({ closeTimeMs: CLOSE + 36 * 3_600_000 })], { nowMs: NOW });
    expect(sig.mode).toBe('BAT_CHIEN');
    expect(sig.vetoReason).toContain('EQUIVALENCE_REJECTED(');
    expect(sig.eligibleRefCount).toBe(0);
  });

  it('surfaces the first equivalence reject code across distinct rejection classes', () => {
    // The engine reports EQUIVALENCE_REJECTED(<first rejectCode>) (poly-cross-venue-transfer-engine.ts:108).
    const cases: Array<{ ref: VenueL2Quote; code: string }> = [
      { ref: makeRef({ closeTimeMs: CLOSE + 36 * 3_600_000 }), code: 'CUTOFF_MISMATCH' },
      { ref: makeRef({ oracleClass: 'UMA_SUBJECTIVE' }), code: 'ORACLE_INCOMPATIBLE' },
      { ref: makeRef({ title: 'ETH above $100,000 at Friday close' }), code: 'UNDERLYING_MISMATCH' },
      { ref: makeRef({ observedAtMs: NOW - 200_000 }), code: 'STALE_REF_QUOTE' },
    ];
    for (const { ref, code } of cases) {
      const sig = evaluateCrossVenueTransfer(makePoly(), [ref], { nowMs: NOW });
      expect(sig.mode).toBe('BAT_CHIEN');
      expect(sig.vetoReason).toBe(`EQUIVALENCE_REJECTED(${code})`);
      expect(sig.eligibleRefCount).toBe(0);
    }
  });

  it('eligibleRefCount equals the number of verified refs in a live signal', () => {
    const sig = evaluateCrossVenueTransfer(makePoly(), [makeRef(), makeRef({ venue: 'deribit_implied', yesBid: 0.64, yesAsk: 0.66 })], { nowMs: NOW });
    expect(sig.eligibleRefCount).toBe(2);
    expect(sig.mode).not.toBe('BAT_CHIEN');
  });

  it('a stale ref is dropped without poisoning a fresh sibling', () => {
    const fresh = makeRef({ observedAtMs: NOW - 2_000 });
    const stale = makeRef({ venue: 'deribit_implied', observedAtMs: NOW - 200_000 });
    const sig = evaluateCrossVenueTransfer(makePoly(), [fresh, stale], { nowMs: NOW });
    expect(sig.eligibleRefCount).toBe(1);
    expect(sig.mode).not.toBe('BAT_CHIEN');
  });
});

describe('poly-cross-venue-transfer-engine invariant: toxicity veto precedence (I6)', () => {
  it('vetoes to BAT_CHIEN + TOXICITY_VETO even with a populated side & fair', () => {
    const toxic = makePoly({ yesObi4c: -0.6, tapeDominantSide: 'NO', tapeImbalance: -0.55 });
    const sig = evaluateCrossVenueTransfer(toxic, [makeRef({ velocityBpsPerMin: -60 })], { nowMs: NOW });
    expect(sig.mode).toBe('BAT_CHIEN');
    expect(sig.toxicity.veto).toBe(true);
    expect(sig.vetoReason).toContain('TOXICITY_VETO');
    expect(sig.makerLimitPrice).toBeNull();
    // Veto path still reports the diagnosed side & fair (diagnostic, not actionable).
    expect(sig.side).not.toBeNull();
    expect(sig.fairProbYes).not.toBeNull();
  });

  it('a non-toxic book never trips the veto', () => {
    const sig = evaluateCrossVenueTransfer(makePoly(), [makeRef()], { nowMs: NOW });
    expect(sig.toxicity.veto).toBe(false);
    expect(sig.vetoReason ?? '').not.toContain('TOXICITY_VETO');
  });
});

describe('poly-cross-venue-transfer-engine invariant: maker-limit placement (I8)', () => {
  it('maker limit stays strictly inside the spread and above sideBid', () => {
    const poly = makePoly();
    const sig = evaluateCrossVenueTransfer(poly, [makeRef()], { nowMs: NOW });
    expect(sig.mode).toBe('PHUC_KICH_MAKER');
    const limit = sig.makerLimitPrice!;
    expect(limit).toBeGreaterThan(poly.yesBid);
    expect(limit).toBeLessThan(poly.yesAsk);
  });

  it('a tight 1-tick spread never emits a maker limit at or beyond the ask', () => {
    const poly = makePoly({ yesBid: 0.500, yesAsk: 0.502 });
    const sig = evaluateCrossVenueTransfer(poly, [makeRef()], { nowMs: NOW, tickSize: 0.002 });
    if (sig.mode === 'PHUC_KICH_MAKER') {
      expect(sig.makerLimitPrice!).toBeLessThan(poly.yesAsk);
    }
  });

  it('maker limit respects the [0.02, 0.96] clamp over an extreme fair sweep', () => {
    for (const refBid of [0.05, 0.2, 0.5, 0.8, 0.95]) {
      const sig = evaluateCrossVenueTransfer(makePoly(), [makeRef({ yesBid: refBid, yesAsk: refBid + 0.02 })], { nowMs: NOW });
      if (sig.mode === 'PHUC_KICH_MAKER' && sig.makerLimitPrice !== null) {
        expect(sig.makerLimitPrice).toBeGreaterThanOrEqual(0.02);
        expect(sig.makerLimitPrice).toBeLessThanOrEqual(0.96);
      }
    }
  });
});

describe('poly-cross-venue-transfer-engine invariant: determinism (I7)', () => {
  it('same input => deep-equal output (pure, no clock/random/mutation)', () => {
    const poly = makePoly();
    const refs = [makeRef(), makeRef({ venue: 'deribit_implied', yesBid: 0.64, yesAsk: 0.66 })];
    const a = evaluateCrossVenueTransfer(poly, refs, { nowMs: NOW });
    const b = evaluateCrossVenueTransfer(poly, refs, { nowMs: NOW });
    expect(a).toEqual(b);
  });

  it('does not mutate the target book or reference quotes', () => {
    const poly = makePoly();
    const ref = makeRef();
    const polySnap = structuredClone(poly);
    const refSnap = structuredClone(ref);
    evaluateCrossVenueTransfer(poly, [ref], { nowMs: NOW });
    expect(poly).toEqual(polySnap);
    expect(ref).toEqual(refSnap);
  });
});