/**
 * poly-side-price-parity.invariant.test.ts — Invariant & Property Tests for the
 * YES/NO Side Price Parity & Inverted-Exit Anomaly Detector (poly-side-price-parity.ts).
 *
 * EVERGREEN-INVARIANT-POLY-SIDE-PRICE-PARITY: Hunt implicit invariants & counterexamples.
 * Complements the happy-path suite in poly-weather-price-parity.test.ts; this file locks
 * boundary conditions, fail-closed behavior, precedence rules and result invariants.
 *
 * Locks down (code loci in poly-side-price-parity.ts):
 *  PP1  Side whitelist: side must be exactly 'YES' | 'NO'; anything else → INVALID_PRICE
 *       (assertSidePriceParity side guard).
 *  PP2  Open-unit-interval gate is fail-closed on ALL THREE prices, including the
 *       side-unrelated one: entryPrice, yesBestAsk, noBestAsk each reject 0, 1, NaN,
 *       ±Infinity, negatives with INVALID_PRICE (assertUnitOpenInterval). A corrupted
 *       opposite-side ask must not slip through just because it is not consulted.
 *  PP3  Tolerance validation: default 0.05; tolerance=0 is legal (exact-match mode);
 *       negative / NaN / ±Infinity tolerance → INVALID_PRICE.
 *  PP4  Inversion precedence: inverted signature (sumGap < 0.05 && delta > 0.1) throws
 *       INVERTED_SIDE_PRICE even when a huge custom tolerance would otherwise admit it;
 *       inversion check runs BEFORE the tolerance check.
 *  PP5  Boundary exclusivity of the inversion signature: sumGap == 0.05 exactly is NOT
 *       inverted (strict <); delta == 0.1 exactly is NOT inverted (strict >). Both fall
 *       through to the tolerance gate (SIDE_PRICE_MISMATCH under default tolerance).
 *  PP6  Result invariants on success: ok === true; expectedSideAsk echoes the consulted
 *       side ask exactly (cross-side leakage impossible); delta === |entry - expected|
 *       and is always finite and >= 0; side is echoed verbatim.
 *  PP7  Side symmetry: for mirrored books (noAsk = 1 - yesAsk), the YES and NO parity
 *       checks behave symmetrically — same delta magnitude, same verdict.
 *  PP8  Anomaly detector fail-closed on non-finite inputs: any NaN/±Infinity among
 *       entryPrice/exitPrice/holdMs/clvBps → isAnomaly === false, reason === null
 *       (Number.isFinite conjunction), while priceSum/sumGapFromOne remain computed
 *       (possibly NaN) — the detector never throws and never false-flags corrupted input.
 *  PP9  Anomaly boundary exclusivity: holdMs == 10 min exactly is NOT an anomaly
 *       (strict <); clvBps == -2000 exactly is NOT an anomaly (strict <);
 *       sumGapFromOne == 0.05 exactly is NOT an anomaly (strict <).
 *  PP10 Anomaly detector does NOT range-check prices: out-of-(0,1) pairs that sum to
 *       ~1.00 with short hold and severe CLV still flag (documented behavior — the
 *       detector is a signature matcher, not a validator; assertSidePriceParity owns
 *       range validation on the entry leg).
 *  PP11 Reason contract: reason === null iff isAnomaly === false; on anomaly the reason
 *       embeds the computed priceSum and the raw inputs (traceability for the ledger).
 *  PP12 Determinism & purity: identical inputs → deep-equal results; no clock/random.
 */

import { describe, expect, it } from 'vitest';
import {
  assertSidePriceParity,
  detectInvertedExitAnomaly,
  SidePriceParityError,
  type InvertedExitAnomalyInput,
  type SidePriceParityInput,
} from '../poly-side-price-parity';

const DEFAULT_TOLERANCE = 0.05;

function parityInput(overrides: Partial<SidePriceParityInput> = {}): SidePriceParityInput {
  return {
    side: 'YES',
    entryPrice: 0.76,
    yesBestAsk: 0.76,
    noBestAsk: 0.24,
    ...overrides,
  };
}

function expectParityError(
  input: SidePriceParityInput,
  code: SidePriceParityError['code'],
): SidePriceParityError {
  try {
    assertSidePriceParity(input);
  } catch (err) {
    expect(err).toBeInstanceOf(SidePriceParityError);
    expect(err).toBeInstanceOf(Error);
    expect((err as SidePriceParityError).code).toBe(code);
    return err as SidePriceParityError;
  }
  throw new Error(`Expected SidePriceParityError(${code}) but call succeeded`);
}

function anomalyInput(overrides: Partial<InvertedExitAnomalyInput> = {}): InvertedExitAnomalyInput {
  return {
    entryPrice: 0.76,
    exitPrice: 0.238,
    holdMs: 90_000,
    clvBps: -5220,
    ...overrides,
  };
}

// ---------------------------------------------------------------------------
// PP1 — side whitelist
// ---------------------------------------------------------------------------

describe('PP1 side whitelist', () => {
  it.each(['yes', 'no', 'Y', 'N', '', 'BUY', 'SELL', null, undefined, 0, 1, {}])(
    'rejects side=%p with INVALID_PRICE',
    (side) => {
      expectParityError(parityInput({ side: side as SidePriceParityInput['side'] }), 'INVALID_PRICE');
    },
  );

  it('accepts exactly YES and NO (with side-aligned entries)', () => {
    expect(assertSidePriceParity(parityInput({ side: 'YES' })).side).toBe('YES');
    expect(assertSidePriceParity(parityInput({ side: 'NO', entryPrice: 0.24 })).side).toBe('NO');
  });
});

// ---------------------------------------------------------------------------
// PP2 — open-unit-interval gate is fail-closed on ALL THREE prices
// ---------------------------------------------------------------------------

describe('PP2 open-unit-interval gate (fail-closed, all three prices)', () => {
  const BAD_PRICES = [0, 1, -0.001, 1.001, NaN, Infinity, -Infinity, -1, 2];

  it.each(BAD_PRICES)('rejects entryPrice=%p', (entryPrice) => {
    expectParityError(parityInput({ entryPrice }), 'INVALID_PRICE');
  });

  it.each(BAD_PRICES)('rejects yesBestAsk=%p even on NO side (unused leg still validated)', (yesBestAsk) => {
    expectParityError(parityInput({ side: 'NO', entryPrice: 0.24, yesBestAsk }), 'INVALID_PRICE');
  });

  it.each(BAD_PRICES)('rejects noBestAsk=%p even on YES side (unused leg still validated)', (noBestAsk) => {
    expectParityError(parityInput({ side: 'YES', entryPrice: 0.76, noBestAsk }), 'INVALID_PRICE');
  });

  it('accepts the open-interval extremes just inside (0, 1)', () => {
    const eps = 1e-9;
    expect(assertSidePriceParity(parityInput({ entryPrice: eps, yesBestAsk: eps, noBestAsk: 1 - eps })).ok).toBe(true);
    expect(assertSidePriceParity(parityInput({ entryPrice: 1 - eps, yesBestAsk: 1 - eps, noBestAsk: eps })).ok).toBe(true);
  });

  it('error message names the offending field', () => {
    const err = expectParityError(parityInput({ noBestAsk: 1 }), 'INVALID_PRICE');
    expect(err.message).toContain('noBestAsk');
  });
});

// ---------------------------------------------------------------------------
// PP3 — tolerance validation
// ---------------------------------------------------------------------------

describe('PP3 tolerance validation', () => {
  it('defaults to 0.05: delta just under passes, just over fails', () => {
    const under = assertSidePriceParity(
      parityInput({ entryPrice: 0.76, yesBestAsk: 0.76 - (DEFAULT_TOLERANCE - 1e-3) }),
    );
    expect(under.delta).toBeLessThan(DEFAULT_TOLERANCE);

    expectParityError(
      parityInput({ entryPrice: 0.76, yesBestAsk: 0.76 - (DEFAULT_TOLERANCE + 1e-3) }),
      'SIDE_PRICE_MISMATCH',
    );
  });

  it('tolerance=0 is legal exact-match mode (delta=0 passes, delta>0 fails)', () => {
    expect(assertSidePriceParity(parityInput({ tolerance: 0 })).delta).toBe(0);
    expectParityError(parityInput({ tolerance: 0, yesBestAsk: 0.755 }), 'SIDE_PRICE_MISMATCH');
  });

  it.each([-1e-9, -1, NaN, Infinity, -Infinity])('rejects tolerance=%p with INVALID_PRICE', (tolerance) => {
    expectParityError(parityInput({ tolerance }), 'INVALID_PRICE');
  });

  it('huge finite tolerance admits large deviations (non-inverted only)', () => {
    // sumGap = |0.76 + 0.30 - 1| = 0.06 >= 0.05 → not inverted → tolerance gate applies
    const res = assertSidePriceParity(
      parityInput({ entryPrice: 0.76, yesBestAsk: 0.3, tolerance: 0.5 }),
    );
    expect(res.ok).toBe(true);
    expect(res.delta).toBeCloseTo(0.46, 6);
  });
});

// ---------------------------------------------------------------------------
// PP4 — inversion precedence over tolerance
// ---------------------------------------------------------------------------

describe('PP4 inversion precedence', () => {
  it('INVERTED_SIDE_PRICE wins even with tolerance=1 (inversion check runs first)', () => {
    expectParityError(
      parityInput({ side: 'NO', entryPrice: 0.76, yesBestAsk: 0.76, noBestAsk: 0.24, tolerance: 1 }),
      'INVERTED_SIDE_PRICE',
    );
  });

  it('INVERTED_SIDE_PRICE wins even with a huge custom tolerance on YES side', () => {
    expectParityError(
      parityInput({ side: 'YES', entryPrice: 0.24, yesBestAsk: 0.76, noBestAsk: 0.24, tolerance: 10 }),
      'INVERTED_SIDE_PRICE',
    );
  });

  it('inversion error message embeds entry, expected ask, sum and delta', () => {
    const err = expectParityError(
      parityInput({ side: 'NO', entryPrice: 0.76, yesBestAsk: 0.76, noBestAsk: 0.24 }),
      'INVERTED_SIDE_PRICE',
    );
    expect(err.message).toContain('0.7600');
    expect(err.message).toContain('0.2400');
    expect(err.message).toContain('sum=1.0000');
    expect(err.message).toContain('delta=0.5200');
  });
});

// ---------------------------------------------------------------------------
// PP5 — boundary exclusivity of the inversion signature
// ---------------------------------------------------------------------------

describe('PP5 inversion boundary exclusivity (strict inequalities)', () => {
  it('sumGap at/just above 0.05 is NOT inverted → falls through to tolerance gate', () => {
    // entry=0.70, expected=0.25 → sumGap=|0.95-1|=0.050000000000000044 (>= 0.05, not <),
    // delta=0.45 > 0.1. NOTE: no two-sided decimal double pair yields sumGap === 0.05
    // exactly (would need a+b === 1.05 exactly, unreachable), so this pins the
    // "just outside" side of the strict < boundary, not the exact value.
    expectParityError(
      parityInput({ side: 'NO', entryPrice: 0.7, yesBestAsk: 0.75, noBestAsk: 0.25 }),
      'SIDE_PRICE_MISMATCH',
    );
  });

  it('delta == 0.1 exactly is NOT inverted → falls through to tolerance gate', () => {
    // entry=0.0005, expected=0.1005 → |0.0005 - 0.1005| === 0.1 EXACTLY in IEEE 754
    // (not > 0.1, so not inverted); sumGap=|0.101-1|=0.899 → tolerance gate applies.
    expectParityError(
      parityInput({ side: 'YES', entryPrice: 0.0005, yesBestAsk: 0.1005, noBestAsk: 0.8995 }),
      'SIDE_PRICE_MISMATCH',
    );
    // ...but with tolerance 0.1 it passes (delta == tolerance is allowed: gate is delta > tolerance)
    expect(
      assertSidePriceParity(
        parityInput({ side: 'YES', entryPrice: 0.0005, yesBestAsk: 0.1005, noBestAsk: 0.8995, tolerance: 0.1 }),
      ).ok,
    ).toBe(true);
    // sanity: the pair really is exact — a mutation flipping > to >= must break the test above
    expect(Math.abs(0.0005 - 0.1005)).toBe(0.1);
  });

  it('sumGap just under 0.05 with delta just over 0.1 IS inverted', () => {
    // entry=0.755, noAsk=0.24 → sumGap=|0.995-1|=0.005 < 0.05, delta=0.515 > 0.1
    expectParityError(
      parityInput({ side: 'NO', entryPrice: 0.755, yesBestAsk: 0.76, noBestAsk: 0.24 }),
      'INVERTED_SIDE_PRICE',
    );
  });
});

// ---------------------------------------------------------------------------
// PP6 — result invariants on success
// ---------------------------------------------------------------------------

describe('PP6 success result invariants', () => {
  it('expectedSideAsk echoes the consulted leg exactly (no cross-side leakage)', () => {
    const yes = assertSidePriceParity(parityInput({ side: 'YES', entryPrice: 0.8, yesBestAsk: 0.8, noBestAsk: 0.2 }));
    expect(yes.expectedSideAsk).toBe(0.8);
    const no = assertSidePriceParity(parityInput({ side: 'NO', entryPrice: 0.2, yesBestAsk: 0.8, noBestAsk: 0.2 }));
    expect(no.expectedSideAsk).toBe(0.2);
  });

  it('delta is finite, >= 0 and equals |entry - expected|', () => {
    const res = assertSidePriceParity(parityInput({ entryPrice: 0.72, yesBestAsk: 0.75, noBestAsk: 0.25 }));
    expect(Number.isFinite(res.delta)).toBe(true);
    expect(res.delta).toBeGreaterThanOrEqual(0);
    expect(res.delta).toBeCloseTo(0.03, 10);
    expect(res.entryPrice).toBe(0.72);
  });

  it('ok === true on every accepted path (never a falsey-ok result)', () => {
    expect(assertSidePriceParity(parityInput()).ok).toBe(true);
    expect(assertSidePriceParity(parityInput({ tolerance: 0 })).ok).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// PP7 — side symmetry on mirrored books
// ---------------------------------------------------------------------------

describe('PP7 side symmetry on mirrored books', () => {
  it('mirrored YES/NO inputs yield symmetric deltas and verdicts', () => {
    const yesRes = assertSidePriceParity(
      parityInput({ side: 'YES', entryPrice: 0.74, yesBestAsk: 0.76, noBestAsk: 0.24 }),
    );
    const noRes = assertSidePriceParity(
      parityInput({ side: 'NO', entryPrice: 0.26, yesBestAsk: 0.76, noBestAsk: 0.24 }),
    );
    expect(yesRes.delta).toBeCloseTo(noRes.delta, 10);

    // mirrored inverted pair: both must throw INVERTED_SIDE_PRICE
    expectParityError(
      parityInput({ side: 'YES', entryPrice: 0.24, yesBestAsk: 0.76, noBestAsk: 0.24 }),
      'INVERTED_SIDE_PRICE',
    );
    expectParityError(
      parityInput({ side: 'NO', entryPrice: 0.76, yesBestAsk: 0.76, noBestAsk: 0.24 }),
      'INVERTED_SIDE_PRICE',
    );
  });
});

// ---------------------------------------------------------------------------
// PP8 — anomaly detector fail-closed on non-finite inputs
// ---------------------------------------------------------------------------

describe('PP8 anomaly detector fail-closed on non-finite inputs', () => {
  const BAD = [NaN, Infinity, -Infinity];

  it.each(BAD)('entryPrice=%p → isAnomaly=false, reason=null, never throws', (entryPrice) => {
    const res = detectInvertedExitAnomaly(anomalyInput({ entryPrice }));
    expect(res.isAnomaly).toBe(false);
    expect(res.reason).toBeNull();
  });

  it.each(BAD)('exitPrice=%p → isAnomaly=false', (exitPrice) => {
    const res = detectInvertedExitAnomaly(anomalyInput({ exitPrice }));
    expect(res.isAnomaly).toBe(false);
    expect(res.reason).toBeNull();
  });

  it.each(BAD)('holdMs=%p → isAnomaly=false', (holdMs) => {
    const res = detectInvertedExitAnomaly(anomalyInput({ holdMs }));
    expect(res.isAnomaly).toBe(false);
    expect(res.reason).toBeNull();
  });

  it.each(BAD)('clvBps=%p → isAnomaly=false', (clvBps) => {
    const res = detectInvertedExitAnomaly(anomalyInput({ clvBps }));
    expect(res.isAnomaly).toBe(false);
    expect(res.reason).toBeNull();
  });

  it('priceSum/sumGapFromOne remain computed (NaN propagates) even when not an anomaly', () => {
    const res = detectInvertedExitAnomaly(anomalyInput({ entryPrice: NaN }));
    expect(Number.isNaN(res.priceSum)).toBe(true);
    expect(Number.isNaN(res.sumGapFromOne)).toBe(true);
  });

  it('all-NaN input is still not an anomaly and does not throw', () => {
    const res = detectInvertedExitAnomaly({
      entryPrice: NaN,
      exitPrice: NaN,
      holdMs: NaN,
      clvBps: NaN,
    });
    expect(res.isAnomaly).toBe(false);
    expect(res.reason).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// PP9 — anomaly boundary exclusivity (strict inequalities)
// ---------------------------------------------------------------------------

describe('PP9 anomaly boundary exclusivity', () => {
  it('holdMs == 10 min exactly is NOT an anomaly (strict <)', () => {
    expect(
      detectInvertedExitAnomaly(anomalyInput({ holdMs: 10 * 60_000 })).isAnomaly,
    ).toBe(false);
    expect(
      detectInvertedExitAnomaly(anomalyInput({ holdMs: 10 * 60_000 - 1 })).isAnomaly,
    ).toBe(true);
  });

  it('clvBps == -2000 exactly is NOT an anomaly (strict <)', () => {
    expect(
      detectInvertedExitAnomaly(anomalyInput({ clvBps: -2000 })).isAnomaly,
    ).toBe(false);
    expect(
      detectInvertedExitAnomaly(anomalyInput({ clvBps: -2001 })).isAnomaly,
    ).toBe(true);
  });

  it('sumGapFromOne at 0.05 (just outside) is NOT an anomaly (strict <)', () => {
    // 0.70 + 0.25 = 0.95 → gap = 0.050000000000000044 (>= 0.05, not <). Exact 0.05 is
    // unreachable with decimal doubles (see PP5), so this pins the "just outside" side.
    expect(
      detectInvertedExitAnomaly(anomalyInput({ entryPrice: 0.7, exitPrice: 0.25 })).isAnomaly,
    ).toBe(false);
    // 0.7001 + 0.25 = 0.9501 → gap 0.0499 < 0.05 → anomaly
    expect(
      detectInvertedExitAnomaly(anomalyInput({ entryPrice: 0.7001, exitPrice: 0.25 })).isAnomaly,
    ).toBe(true);
  });

  it('non-positive holdMs (clock skew) still evaluates the signature without throwing', () => {
    expect(detectInvertedExitAnomaly(anomalyInput({ holdMs: 0 })).isAnomaly).toBe(true);
    expect(detectInvertedExitAnomaly(anomalyInput({ holdMs: -5 })).isAnomaly).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// PP10 — anomaly detector does not range-check prices (documented behavior)
// ---------------------------------------------------------------------------

describe('PP10 anomaly detector is a signature matcher, not a validator', () => {
  it('out-of-(0,1) pair summing to ~1.00 with short hold + severe CLV still flags', () => {
    // 1.2 + (-0.2) = 1.0 → gap 0; detector flags (assertSidePriceParity owns range checks)
    const res = detectInvertedExitAnomaly(anomalyInput({ entryPrice: 1.2, exitPrice: -0.2 }));
    expect(res.isAnomaly).toBe(true);
    expect(res.priceSum).toBeCloseTo(1, 10);
  });

  it('prices far outside (0,1) that do NOT sum to ~1.00 are not flagged', () => {
    expect(
      detectInvertedExitAnomaly(anomalyInput({ entryPrice: 5, exitPrice: 5 })).isAnomaly,
    ).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// PP11 — reason contract
// ---------------------------------------------------------------------------

describe('PP11 reason contract', () => {
  it('reason === null iff isAnomaly === false', () => {
    const flagged = detectInvertedExitAnomaly(anomalyInput());
    expect(flagged.isAnomaly).toBe(true);
    expect(typeof flagged.reason).toBe('string');

    const clean = detectInvertedExitAnomaly(anomalyInput({ clvBps: -100 }));
    expect(clean.isAnomaly).toBe(false);
    expect(clean.reason).toBeNull();
  });

  it('anomaly reason embeds priceSum and raw inputs for ledger traceability', () => {
    const res = detectInvertedExitAnomaly(anomalyInput());
    const reason = res.reason ?? '';
    expect(reason).toContain('Inverted exit anomaly');
    expect(reason).toContain(res.priceSum.toFixed(3));
    expect(reason).toContain('90000'); // holdMs
    expect(reason).toContain('-5220'); // clvBps
  });
});

// ---------------------------------------------------------------------------
// PP12 — determinism & purity
// ---------------------------------------------------------------------------

describe('PP12 determinism & purity', () => {
  it('assertSidePriceParity is deterministic (same input → deep-equal result)', () => {
    const input = parityInput({ entryPrice: 0.71, yesBestAsk: 0.75, noBestAsk: 0.25 });
    expect(assertSidePriceParity(input)).toEqual(assertSidePriceParity(input));
  });

  it('detectInvertedExitAnomaly is deterministic (same input → deep-equal result)', () => {
    const input = anomalyInput();
    expect(detectInvertedExitAnomaly(input)).toEqual(detectInvertedExitAnomaly(input));
  });

  it('SidePriceParityError carries name, code and message', () => {
    const err = new SidePriceParityError('INVALID_PRICE', 'boom');
    expect(err).toBeInstanceOf(Error);
    expect(err.name).toBe('SidePriceParityError');
    expect(err.code).toBe('INVALID_PRICE');
    expect(err.message).toBe('boom');
  });
});