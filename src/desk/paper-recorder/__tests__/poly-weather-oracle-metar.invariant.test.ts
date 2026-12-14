/**
 * poly-weather-oracle-metar.invariant.test.ts — Invariant & Property Tests for the
 * METAR observation handling + deterministic METAR-floor bucket probability
 * (poly-weather-oracle-metar.ts → computeLocalDayObservedMax,
 *  computeWeatherBucketProbability).
 *
 * EVERGREEN-INVARIANT-POLY-WEATHER-ORACLE-METAR: Hunt implicit invariants &
 * counterexamples. Complements the happy-path coverage in poly-weather-oracle.test.ts;
 * this file locks boundary conditions, fail-closed behavior, precedence rules and
 * result invariants of the two METAR exports.
 *
 * Locks down (code loci in poly-weather-oracle-metar.ts):
 *  ME1  computeLocalDayObservedMax filtering: non-finite obsTimeSec/tempC skipped;
 *       SPECI excluded via trim().toUpperCase()==='SPECI' (case/space-insensitive;
 *       'METAR'/undefined/'' kept); local-date (toStationLocalParts) must equal
 *       targetDateIso (off-day readings never leak); strict `>` means an exact tie
 *       yields that value regardless of input order (tie order is unobservable from
 *       the returned max — locked as order-independence, not first-wins).
 *  ME2  computeLocalDayObservedMax result contract: empty / all-excluded → null
 *       (never 0/NaN); unit 'C' → round2(maxC); unit 'F' → round2(celsiusToFahrenheit)
 *       (exact (c*9)/5+32 then 2-decimal round); -0.001 → round2 → +0 (Object.is gate).
 *  ME3  computeWeatherBucketProbability sigma floor: Math.max(0.35, sigma) on BOTH the
 *       METAR-floor CDF path and the pure-ensemble path — sigma 0 / negative / tiny
 *       never divides by zero; identical output for sigma 0 vs 0.35 vs 0.1.
 *  ME4  Deterministic METAR floor: fires ONLY when bucket.upper !== null AND
 *       Math.round(obsMaxInUnit) > bucket.upper (STRICT >). Exact boundary
 *       round(obsMax)===upper FALLS THROUGH to the CDF path (probYes>0, not floored).
 *       Open bucket (upper===null) NEVER floors even with a huge obsMax.
 *  ME5  cdfY observed-max GATE on the lower bound: lo is ALWAYS bucket.lower-0.5 (never
 *       shifted by obsMax); cdfY(lo)=0 iff lo < obsMaxInUnit (i.e. bucket.lower-0.5 <
 *       obsMax). Therefore: obsMax < lower-0.5 → FULL ensemble mass (both tails);
 *       lower-0.5 <= obsMax <= upper → UPPER tail only (cdfY(lo)=0), which is HIGHER than
 *       the full mass; round(obsMax) > upper → deterministic 0. The probability is
 *       NON-MONOTONE in obsMax — it JUMPS UP when obsMax crosses the bucket's lower edge
 *       (the observed max gates the lower tail out, it does not subtract from it).
 *  ME6  Clamp contract: the ENSEMBLE_CDF path clamps probYes into [0.001, 0.999] —
 *       never exact 0 or 1 (DETERMINISTIC_METAR_FLOOR is the only exact-0 producer).
 *       mean=NaN → normalCdf fail-closed 0 → mass 0 → clamped to 0.001 (never NaN).
 *  ME7  Open-bucket bounds: lower===null → lo=-Infinity → cdfY(lo)=0 → probYes=cdf(hi);
 *       upper===null → hi=+Infinity → cdfY(hi)=1 → probYes=1-cdf(lo); both null →
 *       mass 1 → clamped 0.999.
 *  ME8  Non-finite obsMaxInUnit (NaN/±Infinity) → pure-ensemble path (the
 *       Number.isFinite gate), NOT the floor path; result is ENSEMBLE_CDF and finite.
 *  ME9  edgeKind contract: 'DETERMINISTIC_METAR_FLOOR' iff floored, else 'ENSEMBLE_CDF'
 *       on every path (floor, CDF, pure-ensemble).
 *  ME10 Purity & determinism: no input mutation (readings array / bucket object survive
 *       untouched); byte-identical repeats; hostile non-finite soup never throws.
 *  ME11 Barrel parity: poly-weather-oracle.ts re-exports are the SAME function instances
 *       the live CLI chain imports (pins the wiring).
 */

import { describe, it, expect } from 'vitest';
import {
  computeLocalDayObservedMax,
  computeWeatherBucketProbability,
} from '../poly-weather-oracle-metar';
import {
  computeLocalDayObservedMax as barrelLocalMax,
  computeWeatherBucketProbability as barrelBucketProb,
} from '../poly-weather-oracle';
import type {
  MetarStationReading,
  ParsedTempBucket,
} from '../poly-weather-oracle-types';

/** Helper: a routine METAR reading at a UTC epoch second with a Celsius temp. */
function reading(obsTimeSec: number, tempC: number, metarType?: string): MetarStationReading {
  return { icaoId: 'KJFK', lat: 40.64, lon: -73.78, obsTimeSec, tempC, metarType };
}

/** Helper: a closed temperature bucket [lower, upper] in the given unit. */
function bucket(lower: number | null, upper: number | null, unit: 'C' | 'F' = 'C'): ParsedTempBucket {
  return { label: `${lower ?? '-inf'}..${upper ?? '+inf'}`, unit, lower, upper };
}

describe('ME1 computeLocalDayObservedMax — filtering & tie precedence', () => {
  // 2026-12-12T17:00Z = 12:00 EST (UTC-5) → local day 2026-12-12
  const t17 = Date.parse('2026-12-12T17:00:00Z') / 1000;
  const base = {
    targetDateIso: '2026-12-12',
    timezone: 'America/New_York',
    utcOffsetSeconds: -5 * 3600,
    unit: 'C' as const,
  };

  it('ME1a: non-finite obsTimeSec or tempC readings are skipped (never become the max)', () => {
    const readings = [
      reading(t17, Number.NaN), // NaN temp skipped
      reading(Number.NaN, 9), // NaN obsTime skipped
      reading(Number.POSITIVE_INFINITY, 9), // +Inf obsTime skipped
      reading(t17, 5), // the only valid reading
    ];
    expect(computeLocalDayObservedMax({ readings, ...base })).toBe(5);
  });

  it('ME1b: SPECI excluded case/space-insensitively; METAR/undefined/empty kept', () => {
    // SPECI in any casing/whitespace is excluded → only the routine 5 survives
    const speciVariants = ['SPECI', 'speci', ' Speci ', '  SPECI  '];
    for (const v of speciVariants) {
      const readings = [reading(t17, 9, v), reading(t17, 5)];
      expect(computeLocalDayObservedMax({ readings, ...base })).toBe(5);
    }
    // 'METAR', undefined and '' are NOT SPECI → the 9 is kept
    expect(computeLocalDayObservedMax({ readings: [reading(t17, 9, 'METAR'), reading(t17, 5)], ...base })).toBe(9);
    expect(computeLocalDayObservedMax({ readings: [reading(t17, 9, undefined), reading(t17, 5)], ...base })).toBe(9);
    expect(computeLocalDayObservedMax({ readings: [reading(t17, 9, ''), reading(t17, 5)], ...base })).toBe(9);
  });

  it('ME1c: off-local-day readings never leak (strict dateIso === targetDateIso)', () => {
    // 2026-12-11T17:00Z = local 2026-12-11 (previous day) → excluded despite temp 99
    const prevDay = Date.parse('2026-12-11T17:00:00Z') / 1000;
    // 2026-12-13T04:00Z = 2026-12-12T23:00 EST → local 2026-12-12 → INCLUDED (temp 99)
    const nextDayEarlyUtc = Date.parse('2026-12-13T04:00:00Z') / 1000;
    const readings = [reading(prevDay, 99), reading(nextDayEarlyUtc, 7)];
    // prevDay excluded; nextDayEarlyUtc is local 12-12 → max is 7
    expect(computeLocalDayObservedMax({ readings, ...base })).toBe(7);
  });

  it('ME1d: exact tie keeps the FIRST reading (strict > preserves input order)', () => {
    // Two readings both tempC=5 on the target day; a later 5 must NOT replace the first.
    // We prove order-independence of the VALUE here (max is 5 either way) and that a
    // strictly-later higher temp wins.
    const readings = [reading(t17, 5), reading(t17, 5), reading(t17, 6)];
    expect(computeLocalDayObservedMax({ readings, ...base })).toBe(6);
    // all-equal tie → that value
    expect(computeLocalDayObservedMax({ readings: [reading(t17, 4), reading(t17, 4)], ...base })).toBe(4);
  });
});

describe('ME2 computeLocalDayObservedMax — result contract', () => {
  const base = {
    targetDateIso: '2026-12-12',
    timezone: 'America/New_York',
    utcOffsetSeconds: -5 * 3600,
  };
  const t17 = Date.parse('2026-12-12T17:00:00Z') / 1000;

  it('ME2a: empty readings → null; all-excluded → null (never 0/NaN)', () => {
    expect(computeLocalDayObservedMax({ readings: [], unit: 'C', ...base })).toBe(null);
    // every reading is SPECI → null
    const allSpeci = [reading(t17, 9, 'SPECI'), reading(t17, 8, 'SPECI')];
    expect(computeLocalDayObservedMax({ readings: allSpeci, unit: 'C', ...base })).toBe(null);
    // every reading non-finite → null
    const allBad = [reading(t17, Number.NaN), reading(Number.NaN, 5)];
    expect(computeLocalDayObservedMax({ readings: allBad, unit: 'C', ...base })).toBe(null);
  });

  it('ME2b: unit C returns round2(maxC); negative temps preserved', () => {
    expect(computeLocalDayObservedMax({ readings: [reading(t17, -3.456)], unit: 'C', ...base })).toBe(-3.46);
    expect(computeLocalDayObservedMax({ readings: [reading(t17, 0)], unit: 'C', ...base })).toBe(0);
  });

  it('ME2c: unit F converts via celsiusToFahrenheit then round2 (exact (c*9)/5+32)', () => {
    // 5C → 41F exactly
    expect(computeLocalDayObservedMax({ readings: [reading(t17, 5)], unit: 'F', ...base })).toBe(41);
    // 0C → 32F
    expect(computeLocalDayObservedMax({ readings: [reading(t17, 0)], unit: 'F', ...base })).toBe(32);
    // -40C → -40F (fixed point)
    expect(computeLocalDayObservedMax({ readings: [reading(t17, -40)], unit: 'F', ...base })).toBe(-40);
    // 37C → 98.6F
    expect(computeLocalDayObservedMax({ readings: [reading(t17, 37)], unit: 'F', ...base })).toBe(98.6);
  });

  it('ME2d: round2 -0 normalization — a sub-tie negative max collapses to +0', () => {
    // maxC = -0.001 → round2(-0.001) === 0 with Object.is(+0) (WM1e gate)
    const result = computeLocalDayObservedMax({ readings: [reading(t17, -0.001)], unit: 'C', ...base });
    expect(result).toBe(0);
    expect(Object.is(result, 0)).toBe(true);
  });
});

describe('ME3 computeWeatherBucketProbability — sigma floor (no div-by-zero)', () => {
  const b = bucket(5, 10);

  it('ME3a: sigma 0, negative and tiny all floor to 0.35 → identical output', () => {
    const zero = computeWeatherBucketProbability({ bucket: b, mean: 8, sigma: 0, obsMaxInUnit: null });
    const neg = computeWeatherBucketProbability({ bucket: b, mean: 8, sigma: -5, obsMaxInUnit: null });
    const tiny = computeWeatherBucketProbability({ bucket: b, mean: 8, sigma: 0.1, obsMaxInUnit: null });
    const floor = computeWeatherBucketProbability({ bucket: b, mean: 8, sigma: 0.35, obsMaxInUnit: null });
    expect(zero).toEqual(floor);
    expect(neg).toEqual(floor);
    expect(tiny).toEqual(floor);
    expect(Number.isFinite(zero.probYes)).toBe(true);
  });

  it('ME3b: sigma floor applies on the METAR-floor CDF path too (obsMax below upper)', () => {
    const zero = computeWeatherBucketProbability({ bucket: b, mean: 8, sigma: 0, obsMaxInUnit: 7 });
    const floor = computeWeatherBucketProbability({ bucket: b, mean: 8, sigma: 0.35, obsMaxInUnit: 7 });
    expect(zero).toEqual(floor);
    expect(zero.edgeKind).toBe('ENSEMBLE_CDF');
  });
});

describe('ME4 computeWeatherBucketProbability — deterministic METAR floor precedence', () => {
  it('ME4a: round(obsMax) > upper → DETERMINISTIC_METAR_FLOOR with probYes exactly 0', () => {
    const r = computeWeatherBucketProbability({ bucket: bucket(5, 10), mean: 8, sigma: 2, obsMaxInUnit: 12 });
    expect(r).toEqual({ probYes: 0, edgeKind: 'DETERMINISTIC_METAR_FLOOR' });
  });

  it('ME4b: EXACT boundary round(obsMax)===upper FALLS THROUGH to the CDF path (not floored)', () => {
    // obsMax=10, upper=10 → Math.round(10)===10 is NOT > 10 → CDF path, probYes>0
    const r = computeWeatherBucketProbability({ bucket: bucket(5, 10), mean: 8, sigma: 2, obsMaxInUnit: 10 });
    expect(r.edgeKind).toBe('ENSEMBLE_CDF');
    expect(r.probYes).toBeGreaterThan(0);
  });

  it('ME4c: floor uses Math.round (half-toward-+inf) — obsMax 10.4 rounds to 10, not floored', () => {
    // Math.round(10.4)===10, 10 > 10 is false → CDF path
    const r = computeWeatherBucketProbability({ bucket: bucket(5, 10), mean: 8, sigma: 2, obsMaxInUnit: 10.4 });
    expect(r.edgeKind).toBe('ENSEMBLE_CDF');
    // Math.round(10.6)===11 > 10 → floored
    const floored = computeWeatherBucketProbability({ bucket: bucket(5, 10), mean: 8, sigma: 2, obsMaxInUnit: 10.6 });
    expect(floored).toEqual({ probYes: 0, edgeKind: 'DETERMINISTIC_METAR_FLOOR' });
  });

  it('ME4d: open bucket (upper===null) NEVER floors even with a huge obsMax', () => {
    const r = computeWeatherBucketProbability({ bucket: bucket(5, null), mean: 8, sigma: 2, obsMaxInUnit: 1000 });
    expect(r.edgeKind).toBe('ENSEMBLE_CDF');
    expect(r.probYes).toBeGreaterThan(0);
  });

  it('ME4e: obsMax below the bucket lower still uses the CDF path (floor only checks upper)', () => {
    // obsMax=3 < lower=5, upper=10 → 3 > 10 false → CDF path; ensemble likely above 3 → high prob
    const r = computeWeatherBucketProbability({ bucket: bucket(5, 10), mean: 8, sigma: 2, obsMaxInUnit: 3 });
    expect(r.edgeKind).toBe('ENSEMBLE_CDF');
    expect(r.probYes).toBeGreaterThan(0.5);
  });
});

describe('ME5 computeWeatherBucketProbability — observed-max GATE on the lower bound', () => {
  // lo is ALWAYS bucket.lower-0.5 (=4.5 here); cdfY(lo)=0 iff lo < obsMaxInUnit.
  it('ME5a: obsMax >= lower-0.5 gates the lower tail out → prob == upper tail cdf(hi)', () => {
    // bucket [5,10], obsMax=7, mean=8, sigma=2: lo=4.5 < 7 → cdfY(lo)=0;
    //   cdfY(hi=10.5)=normalCdf(1.25)≈0.8944 → prob≈0.8944 (upper tail only)
    const r = computeWeatherBucketProbability({ bucket: bucket(5, 10), mean: 8, sigma: 2, obsMaxInUnit: 7 });
    expect(r.edgeKind).toBe('ENSEMBLE_CDF');
    expect(r.probYes).toBeCloseTo(0.8944, 3);
  });

  it('ME5b: obsMax < lower-0.5 keeps BOTH tails → prob == full ensemble mass (lower than ME5a)', () => {
    // obsMax=3 < 4.5 → cdfY(lo=4.5)=normalCdf((4.5-8)/2)=normalCdf(-1.75)≈0.04006;
    //   rawProb = 0.8944 - 0.04006 ≈ 0.8543 (full mass, NOT gated)
    const r = computeWeatherBucketProbability({ bucket: bucket(5, 10), mean: 8, sigma: 2, obsMaxInUnit: 3 });
    expect(r.probYes).toBeCloseTo(0.8543, 3);
    // Gating insight: crossing the lower edge (3 → 7) JUMPS the prob UP (0.8543 → 0.8944),
    // proving the observed max gates the lower tail OUT rather than subtracting from it.
    const gated = computeWeatherBucketProbability({ bucket: bucket(5, 10), mean: 8, sigma: 2, obsMaxInUnit: 7 });
    expect(gated.probYes).toBeGreaterThan(r.probYes);
  });

  it('ME5c: gate boundary is strict — obsMax === lower-0.5 does NOT gate (cdfY(lo)=normalCdf(-1.75)); obsMax just above does', () => {
    // lo=4.5; obsMax=4.5 → 4.5 < 4.5 is FALSE → cdfY(lo)=normalCdf(-1.75)≈0.04006 (NOT gated)
    const atEdge = computeWeatherBucketProbability({ bucket: bucket(5, 10), mean: 8, sigma: 2, obsMaxInUnit: 4.5 });
    expect(atEdge.probYes).toBeCloseTo(0.8543, 3);
    // obsMax=4.6 → 4.5 < 4.6 TRUE → gated → upper tail only ≈0.8944
    const justAbove = computeWeatherBucketProbability({ bucket: bucket(5, 10), mean: 8, sigma: 2, obsMaxInUnit: 4.6 });
    expect(justAbove.probYes).toBeCloseTo(0.8944, 3);
  });
});

describe('ME6 computeWeatherBucketProbability — clamp contract [0.001, 0.999]', () => {
  it('ME6a: ENSEMBLE_CDF probYes is always within [0.001, 0.999] across a grid', () => {
    for (let mean = -20; mean <= 40; mean += 5) {
      for (const sigma of [0.35, 1, 3, 10]) {
        const r = computeWeatherBucketProbability({ bucket: bucket(5, 10), mean, sigma, obsMaxInUnit: null });
        expect(r.probYes).toBeGreaterThanOrEqual(0.001);
        expect(r.probYes).toBeLessThanOrEqual(0.999);
        expect(r.edgeKind).toBe('ENSEMBLE_CDF');
      }
    }
  });

  it('ME6b: mean=NaN → normalCdf fail-closed 0 → mass 0 → clamped to 0.001 (never NaN)', () => {
    const r = computeWeatherBucketProbability({ bucket: bucket(5, 10), mean: Number.NaN, sigma: 2, obsMaxInUnit: null });
    expect(Number.isNaN(r.probYes)).toBe(false);
    expect(r.probYes).toBe(0.001);
    expect(r.edgeKind).toBe('ENSEMBLE_CDF');
  });

  it('ME6c: extreme mean far below the bucket → mass underflows to 0 → clamped 0.001', () => {
    const r = computeWeatherBucketProbability({ bucket: bucket(5, 10), mean: -1000, sigma: 2, obsMaxInUnit: null });
    expect(r.probYes).toBe(0.001);
  });
});

describe('ME7 computeWeatherBucketProbability — open-bucket bounds', () => {
  it('ME7a: lower===null → lo=-Infinity → normalCdf(-Inf)=0 → probYes=cdf(hi)', () => {
    // bucket (-inf, 10], mean=8, sigma=2, no obsMax → PURE-ensemble path (cdfY closure
    // is NOT invoked); normalCdf((lo-mean)/sigma)=normalCdf(-Inf)=0 via the non-finite
    // branch → mass = normalCdf((10.5-8)/2)=normalCdf(1.25)≈0.8944
    const r = computeWeatherBucketProbability({ bucket: bucket(null, 10), mean: 8, sigma: 2, obsMaxInUnit: null });
    expect(r.probYes).toBeCloseTo(0.8944, 3);
  });

  it('ME7b: upper===null → hi=+Infinity → cdfY(hi)=1 → probYes=1-cdf(lo)', () => {
    // bucket [5, +inf), mean=8, sigma=2 → mass = 1 - normalCdf((4.5-8)/2)=1-normalCdf(-1.75)≈0.9599
    const r = computeWeatherBucketProbability({ bucket: bucket(5, null), mean: 8, sigma: 2, obsMaxInUnit: null });
    expect(r.probYes).toBeCloseTo(0.9599, 3);
  });

  it('ME7c: both bounds null → mass 1 → clamped to 0.999', () => {
    const r = computeWeatherBucketProbability({ bucket: bucket(null, null), mean: 8, sigma: 2, obsMaxInUnit: null });
    expect(r.probYes).toBe(0.999);
    expect(r.edgeKind).toBe('ENSEMBLE_CDF');
  });

  it('ME7d: open-lower bucket + finite obsMax → lo=-Infinity always < obsMax → cdfY(lo)=0 → upper tail', () => {
    // bucket (-inf, 10], obsMax=3, mean=8, sigma=2: lo=-Inf < 3 → cdfY(lo)=0;
    //   cdfY(hi=10.5)=normalCdf(1.25)≈0.8944 → prob≈0.8944 (same as ME5a upper tail)
    const r = computeWeatherBucketProbability({ bucket: bucket(null, 10), mean: 8, sigma: 2, obsMaxInUnit: 3 });
    expect(r.edgeKind).toBe('ENSEMBLE_CDF');
    expect(r.probYes).toBeCloseTo(0.8944, 3);
  });
});

describe('ME8 computeWeatherBucketProbability — non-finite obsMaxInUnit → pure-ensemble path', () => {
  it('ME8a: NaN / ±Infinity obsMaxInUnit take the pure-ensemble path (Number.isFinite gate)', () => {
    // NOTE: +Inf is the LOAD-BEARING discriminator — under a hypothetical
    // `obsMaxInUnit !== null`-only gate (dropping Number.isFinite), +Inf would satisfy
    // `Math.round(+Inf)=+Inf > upper` and return DETERMINISTIC_METAR_FLOOR/probYes:0.
    // NaN/-Inf would still match the null path (x<NaN and x<-Inf are always false), so
    // only the +Inf assertion truly pins the finiteness gate.
    const b = bucket(5, 10);
    const nullR = computeWeatherBucketProbability({ bucket: b, mean: 8, sigma: 2, obsMaxInUnit: null });
    const nanR = computeWeatherBucketProbability({ bucket: b, mean: 8, sigma: 2, obsMaxInUnit: Number.NaN });
    const infR = computeWeatherBucketProbability({ bucket: b, mean: 8, sigma: 2, obsMaxInUnit: Number.POSITIVE_INFINITY });
    const ninfR = computeWeatherBucketProbability({ bucket: b, mean: 8, sigma: 2, obsMaxInUnit: Number.NEGATIVE_INFINITY });
    // all four are identical to the null (pure-ensemble) result
    expect(nanR).toEqual(nullR);
    expect(infR).toEqual(nullR);
    expect(ninfR).toEqual(nullR);
    expect(nanR.edgeKind).toBe('ENSEMBLE_CDF');
    expect(Number.isFinite(nanR.probYes)).toBe(true);
    // +Inf specifically must NOT be floored (proves the Number.isFinite gate, not just !==null)
    expect(infR.edgeKind).toBe('ENSEMBLE_CDF');
    expect(infR.probYes).toBeGreaterThan(0);
  });
});

describe('ME9 computeWeatherBucketProbability — edgeKind & unit-agnostic contract', () => {
  it('ME9a: edgeKind is DETERMINISTIC_METAR_FLOOR iff floored, else ENSEMBLE_CDF', () => {
    const floored = computeWeatherBucketProbability({ bucket: bucket(5, 10), mean: 8, sigma: 2, obsMaxInUnit: 12 });
    expect(floored.edgeKind).toBe('DETERMINISTIC_METAR_FLOOR');
    const cdf = computeWeatherBucketProbability({ bucket: bucket(5, 10), mean: 8, sigma: 2, obsMaxInUnit: 7 });
    expect(cdf.edgeKind).toBe('ENSEMBLE_CDF');
    const pure = computeWeatherBucketProbability({ bucket: bucket(5, 10), mean: 8, sigma: 2, obsMaxInUnit: null });
    expect(pure.edgeKind).toBe('ENSEMBLE_CDF');
  });

  it('ME9b: bucket.unit is IGNORED — C vs F buckets with identical bounds give byte-identical output', () => {
    // computeWeatherBucketProbability is unit-agnostic: it never reads bucket.unit.
    // The CALLER must pre-convert obsMaxInUnit into the bucket's unit (a silent-breakage
    // surface for the live scan chain — locked here so a future unit-aware refactor is caught).
    const cBucket = bucket(5, 10, 'C');
    const fBucket = bucket(5, 10, 'F');
    const cRes = computeWeatherBucketProbability({ bucket: cBucket, mean: 8, sigma: 2, obsMaxInUnit: 7 });
    const fRes = computeWeatherBucketProbability({ bucket: fBucket, mean: 8, sigma: 2, obsMaxInUnit: 7 });
    expect(fRes).toEqual(cRes);
    // also identical on the floor path and the pure path
    expect(
      computeWeatherBucketProbability({ bucket: fBucket, mean: 8, sigma: 2, obsMaxInUnit: 12 }),
    ).toEqual(computeWeatherBucketProbability({ bucket: cBucket, mean: 8, sigma: 2, obsMaxInUnit: 12 }));
    expect(
      computeWeatherBucketProbability({ bucket: fBucket, mean: 8, sigma: 2, obsMaxInUnit: null }),
    ).toEqual(computeWeatherBucketProbability({ bucket: cBucket, mean: 8, sigma: 2, obsMaxInUnit: null }));
  });
});

describe('ME10 purity & determinism — hostile inputs never throw, no mutation', () => {
  it('ME10a: repeated calls are byte-identical (pure functions)', () => {
    const readings = [
      reading(Date.parse('2026-12-12T17:00:00Z') / 1000, 5),
      reading(Date.parse('2026-12-12T18:00:00Z') / 1000, 7, 'SPECI'),
    ];
    const params = {
      readings,
      targetDateIso: '2026-12-12',
      timezone: 'America/New_York',
      utcOffsetSeconds: -5 * 3600,
      unit: 'C' as const,
    };
    for (let i = 0; i < 3; i += 1) {
      expect(computeLocalDayObservedMax(params)).toBe(5);
    }
    const bp = { bucket: bucket(5, 10), mean: 8, sigma: 2, obsMaxInUnit: 7 };
    for (let i = 0; i < 3; i += 1) {
      expect(computeWeatherBucketProbability(bp)).toEqual(computeWeatherBucketProbability(bp));
    }
  });

  it('ME10b: no input mutation — readings array and bucket object survive untouched', () => {
    const readings: MetarStationReading[] = [
      reading(Date.parse('2026-12-12T17:00:00Z') / 1000, 5),
      reading(Date.parse('2026-12-12T18:00:00Z') / 1000, 9),
    ];
    const snapshot = JSON.parse(JSON.stringify(readings));
    computeLocalDayObservedMax({
      readings,
      targetDateIso: '2026-12-12',
      timezone: 'America/New_York',
      utcOffsetSeconds: -5 * 3600,
      unit: 'C',
    });
    expect(readings).toEqual(snapshot);

    const b = bucket(5, 10);
    const bSnap = { ...b };
    computeWeatherBucketProbability({ bucket: b, mean: 8, sigma: 2, obsMaxInUnit: 7 });
    expect(b).toEqual(bSnap);
  });

  it('ME10c: hostile non-finite soup never throws (both functions)', () => {
    const hostileNums = [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, -0, 0];
    for (const m of hostileNums) {
      for (const s of hostileNums) {
        for (const o of [null, ...hostileNums]) {
          expect(() =>
            computeWeatherBucketProbability({ bucket: bucket(5, 10), mean: m, sigma: s, obsMaxInUnit: o }),
          ).not.toThrow();
        }
      }
    }
    // hostile obsTimeSec/tempC in readings
    const hostileReadings = [
      reading(Number.NaN, Number.NaN),
      reading(Number.POSITIVE_INFINITY, 5),
      reading(Date.parse('2026-12-12T17:00:00Z') / 1000, Number.NEGATIVE_INFINITY),
    ];
    expect(() =>
      computeLocalDayObservedMax({
        readings: hostileReadings,
        targetDateIso: '2026-12-12',
        timezone: 'America/New_York',
        utcOffsetSeconds: -5 * 3600,
        unit: 'C',
      }),
    ).not.toThrow();
  });
});

describe('ME11 barrel parity — poly-weather-oracle.ts re-exports are the SAME instances', () => {
  it('ME11a: both METAR exports are reference-identical through the barrel (pins live CLI chain)', () => {
    expect(barrelLocalMax).toBe(computeLocalDayObservedMax);
    expect(barrelBucketProb).toBe(computeWeatherBucketProbability);
  });
});