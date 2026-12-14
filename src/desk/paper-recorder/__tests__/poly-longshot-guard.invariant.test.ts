/**
 * poly-longshot-guard.invariant.test.ts — Invariant & Property Tests for the
 * Jon-Becker Empirical Favorite-Longshot & Maker/Taker Calibration Guard
 * (poly-longshot-guard.ts).
 *
 * EVERGREEN-INVARIANT-POLY-LONGSHOT-GUARD: Hunt implicit invariants &
 * counterexamples (NaN, 0/1 bounds, cross-side leakage, negative size).
 *
 * Locks down (code loci in poly-longshot-guard.ts):
 *  I1  Input validation is fail-closed: side ∈ {YES, NO}; entryPrice finite in
 *      (0, 1) EXCLUSIVE; rawNetEdge finite; referenceMid (when provided) finite
 *      in (0, 1) EXCLUSIVE. All violations throw RangeError — never a verdict.
 *  I2  Band classification mirrors the favorite-longshot bias onto BOTH sides:
 *      <0.15 → EXTREME (500bps haircut), [0.15, 0.25) → RETAIL (300bps),
 *      ≥0.70 → FAVORITE (0bps, uncalibrated), else MID_RANGE (0bps).
 *      Oracle flag zeroes the longshot haircut but NEVER the band label.
 *  I3  Adjusted-edge arithmetic: adjustedNetEdge = round4(rawNetEdge − haircut/1e4),
 *      finite, never −0, and ≤ rawNetEdge (haircut only ever tightens).
 *      REGRESSION (BUG-3): round4 overflow — a finite-but-huge rawNetEdge
 *      (≥ ~9.007e193) previously produced adjustedNetEdge = ±Infinity via
 *      Math.round(n * 10_000) overflow, laundering into ALLOW / allowTaker=true
 *      and (in poly-devil-deterministic-gate.ts) a MAKER_ONLY CAUTION because
 *      Infinity > 0. The guard now clamps to ±Number.MAX_VALUE, preserving sign.
 *  I4  Edge gate: adjustedNetEdge ≤ 0 → SKIP_NEGATIVE_EDGE, allowTaker=false,
 *      regardless of band, side, oracle flag, or execution style.
 *  I5  P0-A routing: TAKER entries < 0.25 are NEVER allowed on either side —
 *      <0.15 → BLOCK_TAKER_LONGSHOT, [0.15, 0.25) → PASSIVE_MAKER_ONLY;
 *      MAKER sub-0.25 entries are allowed (action=ALLOW) but keep allowTaker=false.
 *      Routing takes precedence over the entry-vs-mid cap (cap-AFTER-routing order).
 *  I6  Entry-vs-mid cap: tolerance = max(0, MAX_ENTRY_VS_MID_BPS − haircutBps),
 *      halved for TAKER (TAKER_ENTRY_VS_MID_DISCOUNT = 0.5). Entries AT or BELOW
 *      mid always pass; entries above the cap → SKIP_NEGATIVE_EDGE, allowTaker=false.
 *      The cap never bypasses routing reasons (I5) and is side-agnostic.
 *  I7  Determinism & shape purity: same input → deep-equal result (no clock, no
 *      RNG, no hidden state); every result field is finite/typed; reason is a
 *      non-empty string; formatLongshotCalibrationLine embeds band, action,
 *      haircut and adjusted edge in bps without throwing.
 */

import { describe, it, expect } from 'vitest';
import {
  evaluateLongshotCalibrationGuard,
  formatLongshotCalibrationLine,
  MAX_ENTRY_VS_MID_BPS,
  TAKER_ENTRY_VS_MID_DISCOUNT,
  type LongshotGuardInput,
  type LongshotGuardResult,
} from '../poly-longshot-guard';

const SIDES = ['YES', 'NO'] as const;

function guard(overrides: Partial<LongshotGuardInput> = {}): LongshotGuardResult {
  return evaluateLongshotCalibrationGuard({
    side: 'YES',
    entryPrice: 0.5,
    rawNetEdge: 0.08,
    ...overrides,
  });
}

describe('poly-longshot-guard.ts invariants (EVERGREEN-INVARIANT-POLY-LONGSHOT-GUARD)', () => {
  // I1: Input validation is fail-closed (RangeError, never a verdict)
  describe('I1: fail-closed input validation', () => {
    it('rejects side outside {YES, NO} with RangeError', () => {
      for (const bad of ['', 'yes', 'MAYBE', 'Yes']) {
        expect(() =>
          evaluateLongshotCalibrationGuard({
            side: bad as 'YES',
            entryPrice: 0.5,
            rawNetEdge: 0.05,
          }),
        ).toThrow(RangeError);
      }
    });

    it('rejects non-finite or out-of-(0,1) entryPrice with RangeError', () => {
      for (const bad of [NaN, Infinity, -Infinity, 0, 1, -0.001, 1.0001, -0]) {
        expect(() =>
          evaluateLongshotCalibrationGuard({
            side: 'YES',
            entryPrice: bad,
            rawNetEdge: 0.05,
          }),
        ).toThrow(RangeError);
      }
    });

    it('rejects non-finite rawNetEdge with RangeError (negative finite edges are VALID input)', () => {
      for (const bad of [NaN, Infinity, -Infinity]) {
        expect(() =>
          evaluateLongshotCalibrationGuard({
            side: 'YES',
            entryPrice: 0.5,
            rawNetEdge: bad,
          }),
        ).toThrow(RangeError);
      }
      // A negative raw edge is a legitimate (bad-trade) input, not a validation error:
      expect(() =>
        evaluateLongshotCalibrationGuard({ side: 'YES', entryPrice: 0.5, rawNetEdge: -0.2 }),
      ).not.toThrow();
    });

    it('rejects non-finite or out-of-(0,1) referenceMid with RangeError; undefined referenceMid skips the cap', () => {
      for (const bad of [NaN, Infinity, -Infinity, 0, 1, -0.5, 1.5, -0]) {
        expect(() =>
          evaluateLongshotCalibrationGuard({
            side: 'YES',
            entryPrice: 0.5,
            referenceMid: bad,
            rawNetEdge: 0.05,
          }),
        ).toThrow(RangeError);
      }
      // No referenceMid → cap block is skipped entirely, no throw.
      expect(() =>
        evaluateLongshotCalibrationGuard({ side: 'YES', entryPrice: 0.5, rawNetEdge: 0.05 }),
      ).not.toThrow();
    });

    it('accepts prices just inside the open interval on both sides', () => {
      for (const side of SIDES) {
        expect(guard({ side, entryPrice: Number.MIN_VALUE }).band).toBe(
          side === 'YES' ? 'EXTREME_LONGSHOT_YES' : 'EXTREME_LONGSHOT_NO',
        );
        expect(guard({ side, entryPrice: 1 - Number.EPSILON }).band).toBe(
          side === 'YES' ? 'FAVORITE_YES' : 'FAVORITE_NO_CALIBRATED',
        );
      }
    });
  });

  // I2: Band classification mirrors the bias onto both sides; oracle zeroes haircut, not band
  describe('I2: side-mirrored band classification & oracle haircut exemption', () => {
    it('classifies identical prices into mirrored YES/NO bands with identical haircuts', () => {
      const mirrored: Array<{ price: number; band: string; haircut: number }> = [
        { price: 0.05, band: 'EXTREME_LONGSHOT', haircut: 500 },
        { price: 0.1499, band: 'EXTREME_LONGSHOT', haircut: 500 },
        { price: 0.2, band: 'RETAIL_LONGSHOT', haircut: 300 },
        { price: 0.2499, band: 'RETAIL_LONGSHOT', haircut: 300 },
      ];
      for (const { price, band, haircut } of mirrored) {
        const yes = guard({ side: 'YES', entryPrice: price, rawNetEdge: 0.4 });
        const no = guard({ side: 'NO', entryPrice: price, rawNetEdge: 0.4 });
        expect(yes.band).toBe(`${band}_YES`);
        expect(no.band).toBe(`${band}_NO`);
        expect(yes.haircutBps).toBe(haircut);
        expect(no.haircutBps).toBe(haircut);
      }
      // MID_RANGE and FAVORITE bands are side-labelled but NOT mirrored suffixes.
      for (const price of [0.3, 0.6999]) {
        expect(guard({ side: 'YES', entryPrice: price, rawNetEdge: 0.4 }).band).toBe('MID_RANGE');
        expect(guard({ side: 'NO', entryPrice: price, rawNetEdge: 0.4 }).band).toBe('MID_RANGE');
      }
    });

    it('applies the exact band thresholds: 0.15 and 0.25 are RETAIL/MID boundaries (exclusive upper)', () => {
      // Largest double strictly below each threshold (predecessor via ulp subtraction),
      // so the `<` comparisons are exercised on their true boundary, not mid-band.
      const ulp = (v: number): number => {
        const pow = Math.pow(2, Math.floor(Math.log2(Math.abs(v))));
        return Math.max(Number.MIN_VALUE, pow * Number.EPSILON);
      };
      const below015 = 0.15 - ulp(0.15);
      expect(below015).toBeLessThan(0.15);
      expect(guard({ entryPrice: below015 }).band).toBe('EXTREME_LONGSHOT_YES');
      expect(guard({ entryPrice: 0.15 }).band).toBe('RETAIL_LONGSHOT_YES');
      const below025 = 0.25 - ulp(0.25);
      expect(below025).toBeLessThan(0.25);
      expect(guard({ entryPrice: below025 }).band).toBe('RETAIL_LONGSHOT_YES');
      expect(guard({ entryPrice: 0.25 }).band).toBe('MID_RANGE');
      const below070 = 0.7 - ulp(0.7);
      expect(below070).toBeLessThan(0.7);
      expect(guard({ side: 'NO', entryPrice: below070 }).band).toBe('MID_RANGE');
      expect(guard({ side: 'NO', entryPrice: 0.7 }).band).toBe('FAVORITE_NO_CALIBRATED');
      expect(guard({ side: 'YES', entryPrice: 0.7 }).band).toBe('FAVORITE_YES');
    });

    it('oracle flag zeroes the longshot haircut but NEVER changes the band label', () => {
      for (const side of SIDES) {
        const extreme = guard({ side, entryPrice: 0.1, rawNetEdge: 0.4, hasPrimarySourceOracle: true });
        expect(extreme.band).toContain('EXTREME');
        expect(extreme.haircutBps).toBe(0);

        const retail = guard({ side, entryPrice: 0.2, rawNetEdge: 0.4, hasPrimarySourceOracle: true });
        expect(retail.band).toContain('RETAIL');
        expect(retail.haircutBps).toBe(0);

        // Oracle never ADDS a haircut to non-longshot bands either.
        const mid = guard({ side, entryPrice: 0.5, rawNetEdge: 0.4, hasPrimarySourceOracle: true });
        expect(mid.haircutBps).toBe(0);
      }
    });

    it('only the strict === true oracle flag exempts the haircut (truthy non-boolean does not)', () => {
      const truthy = evaluateLongshotCalibrationGuard({
        side: 'YES',
        entryPrice: 0.1,
        rawNetEdge: 0.4,
        hasPrimarySourceOracle: 'yes' as unknown as boolean,
      });
      expect(truthy.haircutBps).toBe(500);
    });
  });

  // I3: Adjusted-edge arithmetic — finite, never −0, monotone-tightening, overflow-safe
  describe('I3: adjustedNetEdge arithmetic (incl. BUG-3 round4 overflow regression)', () => {
    it('adjustedNetEdge = round4(rawNetEdge − haircut/1e4) and never −0', () => {
      const res = guard({ side: 'NO', entryPrice: 0.2, rawNetEdge: 0.09 });
      expect(res.haircutBps).toBe(300);
      expect(res.adjustedNetEdge).toBe(0.06);
      // A raw edge that rounds to negative zero must come back as +0, not −0.
      const negZero = guard({ side: 'YES', entryPrice: 0.5, rawNetEdge: -0.00001 });
      expect(Object.is(negZero.adjustedNetEdge, -0)).toBe(false);
      expect(negZero.adjustedNetEdge).toBe(0);
    });

    it('REGRESSION (BUG-3): huge finite rawNetEdge yields FINITE adjustedNetEdge, never ±Infinity', () => {
      // round4(MAX_VALUE): MAX_VALUE * 1e4 overflows to Infinity → pre-fix the guard
      // returned adjustedNetEdge = Infinity while still emitting ALLOW/allowTaker=true.
      // (Overflow needs |n| > MAX_VALUE/1e4 ≈ 1.7977e304; 1e305 and above qualify.)
      for (const huge of [Number.MAX_VALUE, 1e308, 1e305]) {
        for (const side of SIDES) {
          for (const style of ['TAKER', 'MAKER'] as const) {
            const res = guard({ side, entryPrice: 0.5, rawNetEdge: huge, executionStyle: style });
            expect(Number.isFinite(res.adjustedNetEdge)).toBe(true);
            expect(res.adjustedNetEdge).toBe(Number.MAX_VALUE); // sign-preserving clamp
          }
        }
      }
    });

    it('REGRESSION (BUG-3): clamped huge edge still flows through routing & cap unchanged', () => {
      // Retail TAKER: routing must still win with the specific reason (cap-AFTER-routing).
      const retailTaker = guard({
        side: 'YES',
        entryPrice: 0.2,
        referenceMid: 0.2,
        rawNetEdge: Number.MAX_VALUE,
        executionStyle: 'TAKER',
      });
      expect(retailTaker.action).toBe('PASSIVE_MAKER_ONLY');
      expect(retailTaker.allowTaker).toBe(false);
      expect(Number.isFinite(retailTaker.adjustedNetEdge)).toBe(true);

      // Extreme TAKER (no oracle): BLOCK_TAKER_LONGSHOT with finite edge.
      const extremeTaker = guard({
        side: 'YES',
        entryPrice: 0.1,
        referenceMid: 0.1,
        rawNetEdge: Number.MAX_VALUE,
        executionStyle: 'TAKER',
      });
      expect(extremeTaker.action).toBe('BLOCK_TAKER_LONGSHOT');
      expect(Number.isFinite(extremeTaker.adjustedNetEdge)).toBe(true);

      // MAKER ALLOW path: edge stays finite so downstream `adjustedNetEdge > 0`
      // (poly-devil-deterministic-gate.ts MAKER_ONLY gate) cannot be laundered by Infinity.
      const makerAllow = guard({
        side: 'YES',
        entryPrice: 0.5,
        referenceMid: 0.5,
        rawNetEdge: Number.MAX_VALUE,
        executionStyle: 'MAKER',
      });
      expect(makerAllow.action).toBe('ALLOW');
      expect(Number.isFinite(makerAllow.adjustedNetEdge)).toBe(true);
    });

    it('property: adjustedNetEdge ≤ rawNetEdge + 1e-4 for every valid input (haircut only tightens; +1e-4 = round4 max rounding-up slack)', () => {
      const prices = [0.01, 0.1, 0.1499, 0.2, 0.25, 0.5, 0.7, 0.95];
      const edges = [-0.5, -0.01, 0, 0.001, 0.05, 0.3, 1.5];
      for (const side of SIDES) {
        for (const entryPrice of prices) {
          for (const rawNetEdge of edges) {
            for (const hasPrimarySourceOracle of [false, true]) {
              const res = guard({ side, entryPrice, rawNetEdge, hasPrimarySourceOracle });
              // round4 can round UP by at most 5e-5 (half of the 1e-4 grid), so allow a
              // 1e-4 slack; the haircut itself only ever subtracts.
              expect(res.adjustedNetEdge).toBeLessThanOrEqual(rawNetEdge + 1e-4);
              expect(Number.isFinite(res.adjustedNetEdge)).toBe(true);
            }
          }
        }
      }
    });
  });

  // I4: Edge gate — adjustedNetEdge ≤ 0 always fails closed
  describe('I4: non-positive adjusted edge fails closed', () => {
    it('SKIP_NEGATIVE_EDGE for adjustedNetEdge ≤ 0 on every band/side/style/oracle combo', () => {
      const cases: Array<{ entryPrice: number; rawNetEdge: number }> = [
        { entryPrice: 0.1, rawNetEdge: 0.05 }, // extreme, no oracle: 500 − 500 = 0
        { entryPrice: 0.2, rawNetEdge: 0.03 }, // retail, no oracle: 300 − 300 = 0
        { entryPrice: 0.2, rawNetEdge: 0.029 }, // retail: −10bps
        { entryPrice: 0.5, rawNetEdge: 0 }, // mid: exactly 0
        { entryPrice: 0.5, rawNetEdge: -0.2 }, // mid: negative
        { entryPrice: 0.9, rawNetEdge: -0.01 }, // favorite: negative
      ];
      for (const side of SIDES) {
        for (const { entryPrice, rawNetEdge } of cases) {
          for (const executionStyle of ['TAKER', 'MAKER'] as const) {
            for (const hasPrimarySourceOracle of [false, true]) {
              const res = guard({ side, entryPrice, rawNetEdge, executionStyle, hasPrimarySourceOracle });
              // Oracle extreme/retail with rawNetEdge=0.05 keeps positive edge → ALLOW;
              // only assert the gate when the adjusted edge is actually non-positive.
              if (res.adjustedNetEdge <= 0) {
                expect(res.action).toBe('SKIP_NEGATIVE_EDGE');
                expect(res.allowTaker).toBe(false);
              }
            }
          }
        }
      }
    });

    it('zero-haircut favorite/mid bands reject exactly-zero and negative edges', () => {
      for (const side of SIDES) {
        const zeroMid = guard({ side, entryPrice: 0.5, rawNetEdge: 0 });
        expect(zeroMid.action).toBe('SKIP_NEGATIVE_EDGE');
        expect(zeroMid.allowTaker).toBe(false);
        const negFav = guard({ side, entryPrice: 0.9, rawNetEdge: -0.001 });
        expect(negFav.action).toBe('SKIP_NEGATIVE_EDGE');
        expect(negFav.allowTaker).toBe(false);
      }
    });
  });

  // I5: P0-A routing — Taker < 0.25 never allowed on either side; routing beats cap
  describe('I5: P0-A taker routing & cap-AFTER-routing order', () => {
    it('TAKER < 0.15 → BLOCK_TAKER_LONGSHOT; TAKER [0.15, 0.25) → PASSIVE_MAKER_ONLY; both sides', () => {
      for (const side of SIDES) {
        const extreme = guard({ side, entryPrice: 0.1, rawNetEdge: 0.4, executionStyle: 'TAKER' });
        expect(extreme.action).toBe('BLOCK_TAKER_LONGSHOT');
        expect(extreme.allowTaker).toBe(false);

        const retail = guard({ side, entryPrice: 0.2, rawNetEdge: 0.4, executionStyle: 'TAKER' });
        expect(retail.action).toBe('PASSIVE_MAKER_ONLY');
        expect(retail.allowTaker).toBe(false);
      }
    });

    it('MAKER sub-0.25 with positive edge → ALLOW but allowTaker stays false (maker-only)', () => {
      for (const side of SIDES) {
        const res = guard({ side, entryPrice: 0.2, rawNetEdge: 0.4, executionStyle: 'MAKER' });
        expect(res.action).toBe('ALLOW');
        expect(res.allowTaker).toBe(false);
      }
    });

    it('Taker permitted at entryPrice ≥ 0.25 on both sides (allowTaker=true on ALLOW)', () => {
      for (const side of SIDES) {
        const res = guard({ side, entryPrice: 0.25, rawNetEdge: 0.06, executionStyle: 'TAKER' });
        expect(res.action).toBe('ALLOW');
        expect(res.allowTaker).toBe(true);
      }
    });

    it('locks cap-AFTER-routing: longshot Taker far above mid keeps the routing reason, not the cap', () => {
      // Extreme Taker 400bps above mid: cap tolerance is 0, but routing must fire first.
      const extreme = guard({
        side: 'YES',
        entryPrice: 0.12,
        referenceMid: 0.08,
        rawNetEdge: 0.1,
        executionStyle: 'TAKER',
      });
      expect(extreme.action).toBe('BLOCK_TAKER_LONGSHOT');

      // Retail Taker 51bps above mid: cap tolerance is 50 (MAKER) — routing must still win.
      const retail = guard({
        side: 'YES',
        entryPrice: 0.22,
        referenceMid: 0.2149,
        rawNetEdge: 0.09,
        executionStyle: 'TAKER',
      });
      expect(retail.action).toBe('PASSIVE_MAKER_ONLY');
    });

    it('undefined executionStyle defaults to TAKER (fail-closed routing)', () => {
      const res = guard({ side: 'YES', entryPrice: 0.1, rawNetEdge: 0.4 });
      expect(res.action).toBe('BLOCK_TAKER_LONGSHOT');
      expect(res.allowTaker).toBe(false);
    });
  });

  // I6: Entry-vs-mid cap — band-aware, style-discounted, side-agnostic, never bypassed
  describe('I6: entry-vs-mid execution cost cap', () => {
    it('exports the structural constants MAX_ENTRY_VS_MID_BPS=350, TAKER discount=0.5', () => {
      expect(MAX_ENTRY_VS_MID_BPS).toBe(350);
      expect(TAKER_ENTRY_VS_MID_DISCOUNT).toBe(0.5);
    });

    it('tolerance ladder: MID_RANGE MAKER=350/TAKER=175; RETAIL MAKER=50/TAKER=25; EXTREME MAKER=0', () => {
      // MID_RANGE MAKER: 350 allowed, 351 rejected.
      expect(guard({ entryPrice: 0.535, referenceMid: 0.5, rawNetEdge: 0.08, executionStyle: 'MAKER' }).action).toBe('ALLOW');
      expect(guard({ entryPrice: 0.5351, referenceMid: 0.5, rawNetEdge: 0.08, executionStyle: 'MAKER' }).action).toBe('SKIP_NEGATIVE_EDGE');
      // MID_RANGE TAKER: 175 allowed, 176 rejected.
      expect(guard({ entryPrice: 0.5175, referenceMid: 0.5, rawNetEdge: 0.08, executionStyle: 'TAKER' }).action).toBe('ALLOW');
      expect(guard({ entryPrice: 0.5176, referenceMid: 0.5, rawNetEdge: 0.08, executionStyle: 'TAKER' }).action).toBe('SKIP_NEGATIVE_EDGE');
      // RETAIL MAKER: 50 allowed, 51 rejected.
      expect(guard({ entryPrice: 0.22, referenceMid: 0.215, rawNetEdge: 0.09, executionStyle: 'MAKER' }).action).toBe('ALLOW');
      expect(guard({ entryPrice: 0.22, referenceMid: 0.2149, rawNetEdge: 0.09, executionStyle: 'MAKER' }).action).toBe('SKIP_NEGATIVE_EDGE');
      // EXTREME MAKER: tolerance floored at 0 — even 1bps above mid rejected.
      expect(guard({ entryPrice: 0.12, referenceMid: 0.1199, rawNetEdge: 0.1, executionStyle: 'MAKER' }).action).toBe('SKIP_NEGATIVE_EDGE');
    });

    it('entries AT or BELOW mid always pass the cap (negative entryVsMid never trips it)', () => {
      for (const side of SIDES) {
        for (const executionStyle of ['TAKER', 'MAKER'] as const) {
          const atMid = guard({ side, entryPrice: 0.5, referenceMid: 0.5, rawNetEdge: 0.08, executionStyle });
          expect(atMid.action).toBe('ALLOW');
          const belowMid = guard({ side, entryPrice: 0.3, referenceMid: 0.5, rawNetEdge: 0.08, executionStyle });
          expect(belowMid.action).toBe('ALLOW');
        }
      }
    });

    it('oracle zeroes the haircut so the longshot cap keeps the FULL 350 (MAKER) tolerance', () => {
      const within = guard({
        side: 'YES',
        entryPrice: 0.12,
        referenceMid: 0.085, // 350bps above mid; oracle haircut=0 → cap stays 350
        rawNetEdge: 0.12,
        executionStyle: 'MAKER',
        hasPrimarySourceOracle: true,
      });
      expect(within.haircutBps).toBe(0);
      expect(within.action).toBe('ALLOW');

      const beyond = guard({
        side: 'YES',
        entryPrice: 0.12,
        referenceMid: 0.0849, // 351bps above mid → exceeds full cap
        rawNetEdge: 0.12,
        executionStyle: 'MAKER',
        hasPrimarySourceOracle: true,
      });
      expect(beyond.action).toBe('SKIP_NEGATIVE_EDGE');
      expect(beyond.allowTaker).toBe(false);
    });

    it('cap rejections always carry allowTaker=false and a non-empty reason', () => {
      const res = guard({
        side: 'NO',
        entryPrice: 0.6,
        referenceMid: 0.5,
        rawNetEdge: 0.15,
        executionStyle: 'TAKER',
        hasPrimarySourceOracle: true,
      });
      expect(res.action).toBe('SKIP_NEGATIVE_EDGE');
      expect(res.allowTaker).toBe(false);
      expect(res.reason.length).toBeGreaterThan(0);
    });
  });

  // I7: Determinism & result-shape purity
  describe('I7: determinism, shape purity & formatter contract', () => {
    const INPUTS: LongshotGuardInput[] = [
      { side: 'YES', entryPrice: 0.05, rawNetEdge: 0.4, executionStyle: 'TAKER' },
      { side: 'NO', entryPrice: 0.2, rawNetEdge: 0.09, executionStyle: 'MAKER' },
      { side: 'YES', entryPrice: 0.5, referenceMid: 0.5, rawNetEdge: 0.08, executionStyle: 'TAKER' },
      { side: 'NO', entryPrice: 0.9, referenceMid: 0.85, rawNetEdge: 0.05, executionStyle: 'MAKER', hasPrimarySourceOracle: true },
      { side: 'YES', entryPrice: 0.25, rawNetEdge: Number.MAX_VALUE, executionStyle: 'MAKER' },
      // Review MEDIUM-3b: TAKER + corrupt huge edge exercises the confidence-block return
      // path (extremity clamps to 1.0) inside the shape-purity/determinism/formatter loops.
      { side: 'YES', entryPrice: 0.5, rawNetEdge: Number.MAX_VALUE, executionStyle: 'TAKER' },
    ];

    it('same input → deep-equal result across repeated calls (no clock/RNG/state)', () => {
      for (const input of INPUTS) {
        const a = evaluateLongshotCalibrationGuard(input);
        const b = evaluateLongshotCalibrationGuard(input);
        expect(a).toEqual(b);
      }
    });

    it('every result field is well-typed & finite; reason is a non-empty string', () => {
      for (const input of INPUTS) {
        const res = evaluateLongshotCalibrationGuard(input);
        expect(['EXTREME_LONGSHOT_YES', 'RETAIL_LONGSHOT_YES', 'EXTREME_LONGSHOT_NO', 'RETAIL_LONGSHOT_NO', 'MID_RANGE', 'FAVORITE_NO_CALIBRATED', 'FAVORITE_YES']).toContain(res.band);
        expect(['ALLOW', 'PASSIVE_MAKER_ONLY', 'BLOCK_TAKER_LONGSHOT', 'SKIP_NEGATIVE_EDGE']).toContain(res.action);
        expect(Number.isInteger(res.haircutBps)).toBe(true);
        expect(res.haircutBps).toBeGreaterThanOrEqual(0);
        expect(Number.isFinite(res.adjustedNetEdge)).toBe(true);
        // Review MEDIUM-3b: the advisory field must be finite on every path too (the
        // MAX_VALUE TAKER input routes through the confidence block, not the MAKER exempt).
        expect(Number.isFinite(res.calibratedNetEdge)).toBe(true);
        expect(typeof res.allowTaker).toBe('boolean');
        expect(typeof res.reason).toBe('string');
        expect(res.reason.length).toBeGreaterThan(0);
      }
    });

    it('input object is never mutated (readonly contract holds at runtime)', () => {
      const input: LongshotGuardInput = {
        side: 'YES',
        entryPrice: 0.2,
        rawNetEdge: 0.09,
        executionStyle: 'MAKER',
        referenceMid: 0.19,
      };
      const snapshot = { ...input };
      evaluateLongshotCalibrationGuard(input);
      expect(input).toEqual(snapshot);
    });

    it('formatLongshotCalibrationLine embeds band, action, haircut and bps edge without throwing', () => {
      for (const input of INPUTS) {
        const res = evaluateLongshotCalibrationGuard(input);
        const line = formatLongshotCalibrationLine(res);
        expect(line).toContain(res.band);
        expect(line).toContain(res.action);
        expect(line).toContain(`${res.haircutBps}bps`);
        // Display-layer overflow guard (review MEDIUM): the bps conversion is clamped, so
        // even a MAX_VALUE edge must render a finite bps string — never "Infinitybps".
        expect(line).not.toContain('Infinity');
        expect(line).not.toContain('NaN');
        expect(line.startsWith('Calibration: ')).toBe(true);
      }
    });

    it('REGRESSION (review MEDIUM): clamped huge edge renders finite bps in reason AND formatter', () => {
      const res = guard({ side: 'YES', entryPrice: 0.5, rawNetEdge: Number.MAX_VALUE, executionStyle: 'MAKER' });
      expect(Number.isFinite(res.adjustedNetEdge)).toBe(true);
      expect(res.reason).not.toContain('Infinity');
      expect(formatLongshotCalibrationLine(res)).not.toContain('Infinity');
      const negRes = guard({ side: 'YES', entryPrice: 0.5, rawNetEdge: -Number.MAX_VALUE, executionStyle: 'MAKER' });
      expect(negRes.action).toBe('SKIP_NEGATIVE_EDGE');
      expect(negRes.reason).not.toContain('Infinity');
    });
  });
});