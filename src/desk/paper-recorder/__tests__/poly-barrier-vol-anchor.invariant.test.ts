/**
 * poly-barrier-vol-anchor.invariant.test.ts — Invariant & Property Tests for the
 * Barrier Vol Anchor (poly-barrier-vol-anchor.ts).
 *
 * EVERGREEN-INVARIANT-POLY-BARRIER-VOL-ANCHOR: Hunt implicit invariants & counterexamples.
 *
 * Locks down (code loci in poly-barrier-vol-anchor.ts):
 *  I1  Tenor gate: non-finite / <= 0 → invalid_tenor; < 6h → gamma-noise reject;
 *      > 72h → extrapolation-cap reject; boundaries 6h and 72h ACCEPTED (inclusive).
 *  I2  Parkinson gate: H/L must both be finite, > 0, and H >= L (pre-log sanity).
 *      H === L (logHL = 0) yields parkinson24hAnnual === 0 — a finite degenerate value,
 *      NOT null and NOT NaN — and must NOT act as the realized anchor (max() ignores 0).
 *      Inverted H < L, H/L <= 0, NaN, Infinity → parkinson24hAnnual === null.
 *  I3  sigma1m hygiene: NaN / Infinity / negative / zero sigma1m → sigma1mAnnual === 0
 *      (never NaN, never negative). Valid sigma1m annualizes via sqrt(525_600).
 *  I4  IV hygiene: impliedVolAnnual must be finite > 0 to participate in the 50/50
 *      blend; NaN / negative / Infinity / zero IV → null and realized anchor used alone.
 *  I5  Student-t dof gate: dof must be finite > 2 to be honored (dof <= 2 has infinite
 *      variance — sqrt(dof/(dof-2)) diverges); NaN / <= 2 dof → DEFAULT (5).
 *      fatTailMultiplier always finite and capped at 1.5.
 *  I6  Output clamps & finiteness: annualVol always finite and within [0.35, 2.0]
 *      for ANY input combination (fail-closed floor: never underprice touch risk,
 *      never extrapolate beyond 200% annual vol). Diagnostics (sigma1mAnnual,
 *      parkinson24hAnnual, impliedVolAnnual) may be non-finite for extreme inputs
 *      (e.g. sigma1m=1e300 -> sigma1mAnnual ~7.25e302) — the clamp protects the
 *      pricing output, not the diagnostics.
 *  I7  Monotonicity: raising sigma1m (or Parkinson H/L range) never lowers annualVol;
 *      raising IV never lowers annualVol. Determinism: same input → deep-equal output.
 *  I8  Ownership: strategy/strategy_arm/source matched case- and whitespace-insensitively;
 *      null/undefined/empty trade → false; source 'ws-barrier-quant' alone → true.
 */

import { describe, it, expect } from 'vitest';
import {
  BARRIER_MIN_TENOR_HOURS,
  BARRIER_MAX_TENOR_HOURS,
  DEFAULT_STUDENT_T_DOF,
  BARRIER_STRATEGY_ARM,
  isEligibleBarrierTenor,
  computeAnchoredAnnualizedVol,
  isBarrierOwnedTrade,
} from '../poly-barrier-vol-anchor';
import type { AnchoredVolInput } from '../poly-barrier-vol-anchor';

describe('I1 tenor gate (6h–72h inclusive window)', () => {
  it('rejects non-finite and non-positive tenors as invalid_tenor', () => {
    for (const t of [NaN, Infinity, -Infinity, 0, -1, -0.5]) {
      const res = isEligibleBarrierTenor(t);
      expect(res.eligible).toBe(false);
      expect(res.reason).toBe('invalid_tenor');
    }
  });

  it('rejects sub-6h tenors with gamma-noise reason (boundary exclusive below min)', () => {
    for (const t of [1e-9, 2, 5.9, 5.999999]) {
      const res = isEligibleBarrierTenor(t);
      expect(res.eligible).toBe(false);
      expect(res.reason).toBe(`tenor_below_min_${BARRIER_MIN_TENOR_HOURS}h_gamma_noise`);
    }
  });

  it('rejects >72h tenors with extrapolation-cap reason (boundary exclusive above max)', () => {
    for (const t of [72.0001, 72.5, 466, 1e6, Infinity]) {
      const res = isEligibleBarrierTenor(t);
      expect(res.eligible).toBe(false);
      expect(res.eligible).toBe(false);
    }
    expect(isEligibleBarrierTenor(466).reason).toBe(
      `tenor_above_max_${BARRIER_MAX_TENOR_HOURS}h_extrapolation_cap`,
    );
  });

  it('accepts exact boundaries 6h and 72h (inclusive) and mid-window tenors', () => {
    expect(isEligibleBarrierTenor(BARRIER_MIN_TENOR_HOURS)).toEqual({ eligible: true });
    expect(isEligibleBarrierTenor(BARRIER_MAX_TENOR_HOURS)).toEqual({ eligible: true });
    expect(isEligibleBarrierTenor(24)).toEqual({ eligible: true });
    expect(isEligibleBarrierTenor(6.000001).eligible).toBe(true);
    expect(isEligibleBarrierTenor(71.999999).eligible).toBe(true);
  });

  it('never returns eligible:true with a reason, or eligible:false without one', () => {
    for (const t of [NaN, 0, 3, 24, 72, 100]) {
      const res = isEligibleBarrierTenor(t);
      if (res.eligible) expect(res.reason).toBeUndefined();
      else expect(typeof res.reason).toBe('string');
    }
  });
});

describe('I2 Parkinson 24h gate (finite, positive, H >= L)', () => {
  it('computes Parkinson vol for a valid H/L range', () => {
    const res = computeAnchoredAnnualizedVol({ sigma1m: 0.001, high24h: 105_000, low24h: 95_000 });
    expect(res.parkinson24hAnnual).not.toBeNull();
    expect(res.parkinson24hAnnual!).toBeGreaterThan(0);
    // Closed form: sqrt(ln(H/L)^2 / (4 ln 2)) * sqrt(365)
    const logHL = Math.log(105_000 / 95_000);
    expect(res.parkinson24hAnnual!).toBeCloseTo(
      Number((Math.sqrt((logHL * logHL) / (4 * Math.LN2)) * Math.sqrt(365)).toFixed(6)),
      5,
    );
  });

  it('H === L is a degenerate-but-finite zero, NOT null and NOT NaN, and does not anchor', () => {
    const res = computeAnchoredAnnualizedVol({ sigma1m: 0.001, high24h: 100, low24h: 100 });
    expect(res.parkinson24hAnnual).toBe(0);
    expect(Number.isNaN(res.parkinson24hAnnual)).toBe(false);
    // sigma1mAnnual dominates: max(sigma1mAnnual, 0) === sigma1mAnnual
    expect(res.sigma1mAnnual).toBeCloseTo(0.001 * Math.sqrt(525_600), 5);
  });

  it('rejects inverted H < L, non-positive H/L, NaN and Infinity as null Parkinson', () => {
    const bad: AnchoredVolInput[] = [
      { sigma1m: 0.001, high24h: 90, low24h: 100 }, // inverted
      { sigma1m: 0.001, high24h: 0, low24h: 0 }, // zero
      { sigma1m: 0.001, high24h: -100, low24h: -50 }, // negative
      { sigma1m: 0.001, high24h: NaN, low24h: 100 },
      { sigma1m: 0.001, high24h: 100, low24h: NaN },
      { sigma1m: 0.001, high24h: Infinity, low24h: 100 },
      { sigma1m: 0.001, high24h: 100, low24h: Infinity },
      { sigma1m: 0.001, high24h: 100 }, // missing low
      { sigma1m: 0.001, low24h: 100 }, // missing high
    ];
    for (const input of bad) {
      expect(computeAnchoredAnnualizedVol(input).parkinson24hAnnual).toBeNull();
    }
  });

  it('treats null H/L as missing (Parkinson null), not as zero', () => {
    const res = computeAnchoredAnnualizedVol({ sigma1m: 0.001, high24h: null, low24h: null });
    expect(res.parkinson24hAnnual).toBeNull();
  });
});

describe('I3 sigma1m hygiene (never NaN, never negative)', () => {
  it('maps NaN / Infinity / negative / zero sigma1m to sigma1mAnnual === 0', () => {
    for (const s of [NaN, Infinity, -Infinity, -1, -0.001, 0]) {
      const res = computeAnchoredAnnualizedVol({ sigma1m: s });
      expect(res.sigma1mAnnual).toBe(0);
      expect(Number.isNaN(res.sigma1mAnnual)).toBe(false);
    }
  });

  it('annualizes valid sigma1m via sqrt(525_600)', () => {
    const res = computeAnchoredAnnualizedVol({ sigma1m: 0.001 });
    expect(res.sigma1mAnnual).toBeCloseTo(0.001 * Math.sqrt(525_600), 5);
    expect(res.sigma1mAnnual).toBeGreaterThan(0);
  });
});

describe('I4 impliedVolAnnual hygiene (finite > 0 to blend)', () => {
  it('nulls NaN / negative / Infinity / zero IV and uses realized anchor alone', () => {
    for (const iv of [NaN, Infinity, -Infinity, -0.5, 0]) {
      const res = computeAnchoredAnnualizedVol({ sigma1m: 0.001, impliedVolAnnual: iv });
      expect(res.impliedVolAnnual).toBeNull();
    }
    // With only realized anchor, annualVol equals clamp(sigma1mAnnual * fatTail)
    const res = computeAnchoredAnnualizedVol({ sigma1m: 0.001, impliedVolAnnual: NaN });
    const ref = computeAnchoredAnnualizedVol({ sigma1m: 0.001 });
    expect(res).toEqual(ref);
  });

  it('blends 50/50 with a valid IV and echoes it rounded to 6 decimals', () => {
    const res = computeAnchoredAnnualizedVol({
      sigma1m: 0.2 / Math.sqrt(525_600),
      impliedVolAnnual: 0.8,
    });
    expect(res.impliedVolAnnual).toBe(0.8);
    // realizedAnchor = 0.2 (sigma1mAnnual); blend = 0.5*0.2 + 0.5*0.8 = 0.5
    // * fatTail sqrt(5/3) ≈ 0.6455
    expect(res.annualVol).toBeCloseTo(0.5 * Math.sqrt(5 / 3), 3);
  });

  it('treats null IV as missing (same as absent)', () => {
    const withNull = computeAnchoredAnnualizedVol({ sigma1m: 0.001, impliedVolAnnual: null });
    const without = computeAnchoredAnnualizedVol({ sigma1m: 0.001 });
    expect(withNull).toEqual(without);
  });
});

describe('I5 Student-t dof gate (finite > 2, capped multiplier)', () => {
  it('falls back to DEFAULT_STUDENT_T_DOF for NaN / <= 2 / non-finite dof', () => {
    expect(DEFAULT_STUDENT_T_DOF).toBe(5);
    for (const dof of [NaN, Infinity, -Infinity, 0, 1, 2, 2 - 1e-9]) {
      const res = computeAnchoredAnnualizedVol({ sigma1m: 0.001, studentTDof: dof });
      expect(res.fatTailMultiplier).toBeCloseTo(Math.sqrt(5 / 3), 5);
    }
  });

  it('honors valid dof > 2 and caps the multiplier at 1.5', () => {
    const res5 = computeAnchoredAnnualizedVol({ sigma1m: 0.001, studentTDof: 5 });
    expect(res5.fatTailMultiplier).toBeCloseTo(Math.sqrt(5 / 3), 5);
    // dof = 3 -> sqrt(3) ≈ 1.732 capped to 1.5
    const res3 = computeAnchoredAnnualizedVol({ sigma1m: 0.001, studentTDof: 3 });
    expect(res3.fatTailMultiplier).toBe(1.5);
    // dof = 100 -> sqrt(100/98) ≈ 1.0102 (below cap)
    const res100 = computeAnchoredAnnualizedVol({ sigma1m: 0.001, studentTDof: 100 });
    expect(res100.fatTailMultiplier).toBeCloseTo(Math.sqrt(100 / 98), 5);
    expect(res100.fatTailMultiplier).toBeLessThan(1.5);
  });

  it('multiplier is always finite and in (1, 1.5] for any dof input', () => {
    for (const dof of [2.0000001, 2.5, 5, 30, NaN, -10]) {
      const m = computeAnchoredAnnualizedVol({ sigma1m: 0.001, studentTDof: dof }).fatTailMultiplier;
      expect(Number.isFinite(m)).toBe(true);
      expect(m).toBeGreaterThan(1);
      expect(m).toBeLessThanOrEqual(1.5);
    }
  });
});

describe('I6 output clamps & finiteness (fail-closed [0.35, 2.0])', () => {
  it('clamps annualVol into [0.35, 2.0] for extreme inputs', () => {
    // Huge sigma1m -> raw >> 2.0 -> clamped to 2.0
    const huge = computeAnchoredAnnualizedVol({ sigma1m: 1 });
    expect(huge.annualVol).toBe(2.0);
    expect(huge.sigma1mAnnual).toBeGreaterThan(2.0); // raw sigma1mAnnual NOT clamped

    // Tiny sigma1m -> raw < 0.35 -> clamped to floor 0.35
    const tiny = computeAnchoredAnnualizedVol({ sigma1m: 1e-9 });
    expect(tiny.annualVol).toBe(0.35);

    // All-zero / all-invalid -> floor 0.35 (never underprice touch risk)
    const zero = computeAnchoredAnnualizedVol({ sigma1m: 0 });
    expect(zero.annualVol).toBe(0.35);
  });

  it('every numeric output is finite for a battery of adversarial inputs', () => {
    const adversarial: AnchoredVolInput[] = [
      { sigma1m: NaN },
      { sigma1m: Infinity },
      { sigma1m: -1, high24h: -5, low24h: -10, impliedVolAnnual: -1, studentTDof: -3 },
      { sigma1m: 1e300, high24h: 1e300, low24h: 1e-300, impliedVolAnnual: 1e300 },
      { sigma1m: 1e-300, high24h: Number.MIN_VALUE, low24h: Number.MIN_VALUE },
      { sigma1m: 0.001, high24h: NaN, low24h: NaN, impliedVolAnnual: NaN, studentTDof: NaN },
    ];
    for (const input of adversarial) {
      const res = computeAnchoredAnnualizedVol(input);
      // Pricing-critical outputs are ALWAYS finite & clamped, even for extreme inputs.
      expect(Number.isFinite(res.annualVol)).toBe(true);
      expect(Number.isFinite(res.fatTailMultiplier)).toBe(true);
      expect(res.annualVol).toBeGreaterThanOrEqual(0.35);
      expect(res.annualVol).toBeLessThanOrEqual(2.0);
      // Diagnostics are finite for sane inputs; for extreme inputs (1e300) the raw
      // diagnostic may overflow — documented behavior, clamp only guards annualVol.
      if (input.sigma1m !== undefined && Number.isFinite(input.sigma1m) && input.sigma1m < 1e6) {
        expect(Number.isFinite(res.sigma1mAnnual)).toBe(true);
      }
    }
  });

  it('rounds all outputs to at most 6 decimals (stable serializability)', () => {
    const res = computeAnchoredAnnualizedVol({
      sigma1m: 0.00123456789,
      high24h: 105_123.456,
      low24h: 94_987.654,
      impliedVolAnnual: 0.76543219876,
    });
    for (const v of [res.annualVol, res.sigma1mAnnual, res.fatTailMultiplier]) {
      expect(v).toBe(Number(v.toFixed(6)));
    }
    if (res.parkinson24hAnnual !== null) {
      expect(res.parkinson24hAnnual).toBe(Number(res.parkinson24hAnnual.toFixed(6)));
    }
    if (res.impliedVolAnnual !== null) {
      expect(res.impliedVolAnnual).toBe(Number(res.impliedVolAnnual.toFixed(6)));
    }
  });
});

describe('I7 monotonicity & determinism', () => {
  const base: AnchoredVolInput = {
    sigma1m: 0.2 / Math.sqrt(525_600),
    high24h: 105_000,
    low24h: 95_000,
    impliedVolAnnual: 0.8,
  };

  it('raising sigma1m never lowers annualVol (all else equal)', () => {
    let prev = -Infinity;
    for (const s of [1e-6, 0.0005, 0.001, 0.005, 0.01, 0.1, 1]) {
      const v = computeAnchoredAnnualizedVol({ ...base, sigma1m: s }).annualVol;
      expect(v).toBeGreaterThanOrEqual(prev);
      prev = v;
    }
  });

  it('widening the 24h H/L range never lowers annualVol', () => {
    let prev = -Infinity;
    for (const hi of [100_000, 102_000, 105_000, 110_000, 120_000]) {
      const v = computeAnchoredAnnualizedVol({ ...base, high24h: hi }).annualVol;
      expect(v).toBeGreaterThanOrEqual(prev);
      prev = v;
    }
  });

  it('raising IV never lowers annualVol (blend is monotone in IV)', () => {
    let prev = -Infinity;
    for (const iv of [0.1, 0.3, 0.5, 0.8, 1.2, 2.0]) {
      const v = computeAnchoredAnnualizedVol({ ...base, impliedVolAnnual: iv }).annualVol;
      expect(v).toBeGreaterThanOrEqual(prev);
      prev = v;
    }
  });

  it('same input yields deep-equal output (pure function, no clock/randomness)', () => {
    expect(computeAnchoredAnnualizedVol(base)).toEqual(computeAnchoredAnnualizedVol(base));
  });
});

describe('I8 barrier ownership (case/whitespace-insensitive strategy & source)', () => {
  it('matches BARRIER_STRATEGY_ARM via strategy or strategy_arm, any case/whitespace', () => {
    expect(isBarrierOwnedTrade({ strategy: BARRIER_STRATEGY_ARM })).toBe(true);
    expect(isBarrierOwnedTrade({ strategy_arm: BARRIER_STRATEGY_ARM })).toBe(true);
    expect(isBarrierOwnedTrade({ strategy: '  BARRIER-VOL-QUANT  ' })).toBe(true);
    expect(isBarrierOwnedTrade({ strategy: 'Barrier-Vol-Quant' })).toBe(true);
    expect(isBarrierOwnedTrade({ strategy_arm: '\tbarrier-vol-quant\n' })).toBe(true);
  });

  it('matches source ws-barrier-quant alone (case/whitespace-insensitive)', () => {
    expect(isBarrierOwnedTrade({ source: 'ws-barrier-quant' })).toBe(true);
    expect(isBarrierOwnedTrade({ source: ' WS-BARRIER-QUANT ' })).toBe(true);
  });

  it('strategy takes precedence: non-barrier strategy + non-barrier source → false', () => {
    expect(isBarrierOwnedTrade({ strategy: 'endgame-bond', source: 'qwen' })).toBe(false);
    expect(isBarrierOwnedTrade({ strategy: 'other-arm', strategy_arm: 'zzz' })).toBe(false);
  });

  it('null / undefined / empty trade → false (never throws)', () => {
    expect(isBarrierOwnedTrade(null)).toBe(false);
    expect(isBarrierOwnedTrade(undefined)).toBe(false);
    expect(isBarrierOwnedTrade({})).toBe(false);
    expect(isBarrierOwnedTrade({ strategy: null, strategy_arm: null, source: null })).toBe(false);
    expect(isBarrierOwnedTrade({ strategy: '', strategy_arm: '', source: '' })).toBe(false);
  });

  it('empty-string strategy falls through to strategy_arm (?? chain)', () => {
    // `strategy ?? strategy_arm` — '' is not nullish, so strategy='' wins and
    // strategy_arm is NOT consulted; only source can still match.
    expect(isBarrierOwnedTrade({ strategy: '', strategy_arm: BARRIER_STRATEGY_ARM })).toBe(false);
    expect(
      isBarrierOwnedTrade({ strategy: '', strategy_arm: BARRIER_STRATEGY_ARM, source: 'ws-barrier-quant' }),
    ).toBe(true);
  });
});