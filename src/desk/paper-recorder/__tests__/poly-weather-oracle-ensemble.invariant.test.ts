/**
 * poly-weather-oracle-ensemble.invariant.test.ts — Invariant & Property Tests for the
 * multi-model Weather ensemble construction (poly-weather-oracle-ensemble.ts).
 *
 * EVERGREEN-INVARIANT-POLY-WEATHER-ORACLE-ENSEMBLE: Hunt implicit invariants &
 * counterexamples. Complements the happy-path coverage in poly-weather-oracle.test.ts;
 * this file locks boundary conditions, fail-closed behavior, precedence rules and
 * result invariants of buildEnsembleFromSeries.
 *
 * Locks down (code loci in poly-weather-oracle-ensemble.ts):
 *  WE1  Past-target fail-closed: leadDays < 0 (target strictly before the station-local
 *       today) → null. Never emits a forecast for an already-settled past day.
 *  WE2  leadDays=0 remaining-local-day hourly path: only hourly timestamps whose
 *       'YYYY-MM-DD' prefix === targetDateIso AND whose hour >= localNow.hour (INCLUSIVE
 *       boundary) contribute; each model's value is the max over its remaining slots.
 *       Adjacent-date hourly rows (day before / day after) never leak into modelValues.
 *  WE3  leadDays=0 daily fallback: when the hourly array has NO remaining target-day
 *       slots (all past, or hourly omits the target day), the daily max path is used and
 *       remainingHours === 0 → baseErrC floor max(0.35, 0.9*sqrt(max(1,0)/12)) === 0.35.
 *       Contrast: when hourlyTimes is EMPTY the lead0 branch is skipped entirely and
 *       remainingHours keeps its default 24 → baseErrC === 0.9*sqrt(2) ≈ 1.2728
 *       (conservative worst-case sigma when no hourly coverage exists at all).
 *  WE4  leadDays>0 ignores hourly entirely: the daily path is the ONLY source; a target
 *       date absent from dailyDates → null (fail-closed, no hourly rescue).
 *  WE5  Non-finite model values are excluded on BOTH paths (typeof number + isFinite
 *       gate): NaN/±Infinity/null entries never reach modelValues, and ragged model
 *       rows (shorter than hourlyTimes → undefined at the index) are skipped too. If
 *       every remaining hourly value is non-finite the ensemble falls back to the daily
 *       path (stale past-hour values never leak); if every value on every model is
 *       non-finite → null (fail-closed, never a NaN mean/sigma).
 *  WE6  Single-model variance guard: modelValues.length === 1 → variance 0 (no 0/0
 *       NaN) → sigma === round2(baseErr) exactly.
 *  WE7  Sample (n-1) spread, not population: [0, 2] at leadDays=1 → spread √2,
 *       sigma === round2(hypot(√2, 1.3)) === 1.92 (population σ would give 1.64).
 *  WE8  baseErr ladder: lead0 → max(0.35, 0.9*sqrt(max(1, remainingHours)/12));
 *       lead1 → 1.3; lead>=2 → 1.8; unit 'F' scales baseErrC × 1.8 (modelValues are
 *       NOT rescaled — the series is already fetched in the requested unit).
 *  WE9  Result invariants on success: mean === round2(arithmetic mean of modelValues);
 *       modelValues echoed UNROUNDED; sigma finite and >= the unit floor
 *       (0.35 C / 0.63 F) because hypot(modelSpread, baseErr) >= baseErr.
 *  WE10 Echo contract: targetDateIso, unit, timezone, utcOffsetSeconds and leadDays
 *       are echoed verbatim from the input series (no mutation, no cross-talk).
 *  WE11 Invalid timezone → fixed-offset fallback in toStationLocalParts (never throws);
 *       the fallback can flip leadDays across a local-date boundary (summer EDT -4 vs
 *       fixed -5 at 04:00Z), which is the documented degradation path.
 *  WE12 Malformed targetDateIso: diffCalendarDays defaults to 1 on parse failure →
 *       leadDays=1 daily lookup; present in dailyDates → ensemble with leadDays 1,
 *       absent → null. (Upstream parseWeatherEventMeta validates the date format, so
 *       this lenient default is unreachable in production — locked as documented.)
 *  WE13 Monotonicity: at leadDays=0 with identical modelValues, MORE remaining local
 *       hours → non-decreasing sigma (baseErr ladder is monotone in remainingHours).
 *  WE14 Determinism & purity: identical inputs → deep-equal results; no clock/random
 *       (nowMs is injected); input series is not mutated.
 *  WE15 Fail-fast on non-finite nowMs: NaN/±Infinity → RangeError from Date handling
 *       (documented fail-fast; unreachable in production — the scan injects
 *       Date.now() or a finite test clock).
 */

import { describe, expect, it } from 'vitest';
import { buildEnsembleFromSeries } from '../poly-weather-oracle-ensemble';
import type { WeatherHourlyForecastSeries } from '../poly-weather-oracle-types';

/** 2026-12-11 07:00 EST → station-local today is 2026-12-11 (leadDays=1 for 12-12). */
const NOW_LEAD1 = Date.UTC(2026, 11, 11, 12);
/** 2026-12-12 07:00 EST → station-local today is 2026-12-12 (leadDays=0 for 12-12). */
const NOW_LEAD0_07 = Date.UTC(2026, 11, 12, 12);

function series(overrides: Partial<WeatherHourlyForecastSeries> = {}): WeatherHourlyForecastSeries {
  return {
    timezone: 'America/New_York',
    utcOffsetSeconds: -5 * 3600,
    unit: 'C',
    dailyDates: ['2026-12-12'],
    dailyModelMaxes: [[10]],
    hourlyTimes: [],
    hourlyModelTemps: [],
    ...overrides,
  };
}

describe('buildEnsembleFromSeries — fail-closed boundaries (WE1, WE4, WE5, WE12)', () => {
  it('WE1: returns null for a past target date (leadDays < 0)', () => {
    expect(buildEnsembleFromSeries(series(), '2026-12-10', NOW_LEAD1)).toBeNull();
    // Same-day target is NOT past: leadDays === 0 still produces a forecast.
    const sameDay = buildEnsembleFromSeries(
      series({ dailyDates: ['2026-12-11', '2026-12-12'], dailyModelMaxes: [[7, 10]] }),
      '2026-12-11',
      NOW_LEAD1,
    );
    expect(sameDay).not.toBeNull();
    expect(sameDay!.leadDays).toBe(0);
  });

  it('WE4: leadDays>0 never rescues from hourly data; missing daily date → null', () => {
    const s = series({
      dailyDates: ['2026-12-11'],
      dailyModelMaxes: [[7]],
      hourlyTimes: ['2026-12-12T06:00', '2026-12-12T12:00'],
      hourlyModelTemps: [[99, 98]],
    });
    // Target 2026-12-12 is absent from dailyDates → null even though hourly has it.
    expect(buildEnsembleFromSeries(s, '2026-12-12', NOW_LEAD1)).toBeNull();
  });

  it('WE5: excludes non-finite model values on the daily path; all-non-finite → null', () => {
    const mixed = series({
      dailyDates: ['2026-12-11', '2026-12-12'],
      dailyModelMaxes: [
        [Number.NaN, 12, 14],
        [Number.POSITIVE_INFINITY, 10, Number.NaN],
      ],
    });
    const f = buildEnsembleFromSeries(mixed, '2026-12-12', NOW_LEAD1);
    expect(f).not.toBeNull();
    expect(f!.modelValues).toEqual([12, 10]);
    expect(f!.mean).toBe(11);
    expect(Number.isFinite(f!.sigma)).toBe(true);

    const allBad = series({
      dailyModelMaxes: [[Number.NaN, Number.POSITIVE_INFINITY]],
    });
    expect(buildEnsembleFromSeries(allBad, '2026-12-12', NOW_LEAD1)).toBeNull();
  });

  it('WE5: excludes non-finite/null hourly values per model; ragged rows skipped', () => {
    const s = series({
      dailyModelMaxes: [[10]],
      hourlyTimes: ['2026-12-12T06:00', '2026-12-12T12:00', '2026-12-12T18:00'],
      hourlyModelTemps: [
        [null, Number.NaN, 5],
        [Number.POSITIVE_INFINITY, Number.NaN, 3],
        [7], // ragged row: shorter than hourlyTimes → idx 1/2 are undefined → skipped
      ],
    });
    const f = buildEnsembleFromSeries(s, '2026-12-12', NOW_LEAD0_07);
    expect(f).not.toBeNull();
    expect(f!.modelValues).toEqual([5, 3]);
  });

  it('WE5: leadDays=0 with remaining slots but ALL remaining hourly values non-finite → daily fallback', () => {
    const s = series({
      dailyModelMaxes: [[10]],
      hourlyTimes: ['2026-12-12T06:00', '2026-12-12T12:00', '2026-12-12T18:00'],
      hourlyModelTemps: [
        [1, Number.NaN, Number.POSITIVE_INFINITY],
        [2, Number.NaN, Number.NEGATIVE_INFINITY],
      ],
    });
    const f = buildEnsembleFromSeries(s, '2026-12-12', NOW_LEAD0_07);
    expect(f).not.toBeNull();
    // Remaining slots (12:00, 18:00) are non-finite for every model → modelValues empty
    // → daily path wins (stale hourly 1/2 at 06:00 must NOT leak in).
    expect(f!.modelValues).toEqual([10]);
    expect(f!.mean).toBe(10);
  });

  it('WE12: malformed targetDateIso defaults to leadDays=1; daily miss → null', () => {
    const present = series({ dailyDates: ['2026-12-12', 'garbage'], dailyModelMaxes: [[10, 20]] });
    const f = buildEnsembleFromSeries(present, 'garbage', NOW_LEAD1);
    expect(f).not.toBeNull();
    expect(f!.leadDays).toBe(1);
    expect(f!.modelValues).toEqual([20]);

    const absent = series();
    expect(buildEnsembleFromSeries(absent, 'garbage', NOW_LEAD1)).toBeNull();
  });
});

describe('buildEnsembleFromSeries — leadDays=0 hourly path (WE2, WE3, WE13)', () => {
  it('WE2: keeps only target-day hours >= localNow.hour (inclusive); adjacent dates never leak', () => {
    const s = series({
      hourlyTimes: [
        '2026-12-11T23:00',
        '2026-12-12T06:00',
        '2026-12-12T07:00',
        '2026-12-12T18:00',
        '2026-12-13T01:00',
      ],
      hourlyModelTemps: [
        [99, 1, 5, 3, 98],
        [97, 2, 4, 2, 96],
      ],
    });
    const f = buildEnsembleFromSeries(s, '2026-12-12', NOW_LEAD0_07);
    expect(f).not.toBeNull();
    // 06:00 < 07:00 excluded; 07:00 INCLUDED (inclusive boundary); adjacent dates excluded.
    expect(f!.modelValues).toEqual([5, 4]);
    expect(f!.mean).toBe(4.5);
    expect(f!.leadDays).toBe(0);
  });

  it('WE2: malformed hourly timestamps are skipped (prefix mismatch / non-finite hour)', () => {
    const s = series({
      hourlyTimes: ['garbage', '2026-12-12TXX:00', '2026-12-12T18:00'],
      hourlyModelTemps: [[7, 8, 6]],
    });
    const f = buildEnsembleFromSeries(s, '2026-12-12', NOW_LEAD0_07);
    expect(f).not.toBeNull();
    expect(f!.modelValues).toEqual([6]);
  });

  it('WE3: all target-day hours in the past → daily fallback with remainingHours=0 (sigma floor 0.35)', () => {
    const s = series({
      dailyModelMaxes: [[10]],
      hourlyTimes: ['2026-12-12T00:00', '2026-12-12T03:00'],
      hourlyModelTemps: [[50, 60]],
    });
    const f = buildEnsembleFromSeries(s, '2026-12-12', NOW_LEAD0_07);
    expect(f).not.toBeNull();
    // Daily max 10 wins over the stale hourly 50/60; single model → sigma = floor 0.35.
    expect(f!.modelValues).toEqual([10]);
    expect(f!.sigma).toBe(0.35);
  });

  it('WE3: EMPTY hourlyTimes keeps remainingHours=24 → conservative baseErrC ≈ 1.2728', () => {
    const f = buildEnsembleFromSeries(series({ dailyModelMaxes: [[10]] }), '2026-12-12', NOW_LEAD0_07);
    expect(f).not.toBeNull();
    expect(f!.modelValues).toEqual([10]);
    // Single model → sigma = round2(0.9*sqrt(24/12)) = round2(1.27279…) = 1.27.
    expect(f!.sigma).toBe(1.27);
  });

  it('WE13: more remaining local hours → non-decreasing sigma at leadDays=0', () => {
    const hourlyTimes = Array.from({ length: 24 }, (_, h) => `2026-12-12T${String(h).padStart(2, '0')}:00`);
    const hourlyModelTemps = [hourlyTimes.map(() => 10)];
    const s = series({ hourlyTimes, hourlyModelTemps });
    const early = buildEnsembleFromSeries(s, '2026-12-12', Date.UTC(2026, 11, 12, 5)); // local 00:00 → 24 remaining
    const late = buildEnsembleFromSeries(s, '2026-12-12', Date.UTC(2026, 11, 13, 4)); // local 23:00 → 1 remaining
    expect(early).not.toBeNull();
    expect(late).not.toBeNull();
    expect(early!.modelValues).toEqual(late!.modelValues);
    expect(early!.sigma).toBeGreaterThan(late!.sigma); // 1.27 > 0.35
  });
});

describe('buildEnsembleFromSeries — statistics & unit ladder (WE6, WE7, WE8, WE9)', () => {
  it('WE6: single model → variance 0 → sigma === round2(baseErr) exactly (no 0/0 NaN)', () => {
    const f = buildEnsembleFromSeries(series({ dailyModelMaxes: [[5]] }), '2026-12-12', NOW_LEAD1);
    expect(f).not.toBeNull();
    expect(f!.modelValues).toEqual([5]);
    expect(f!.mean).toBe(5);
    expect(f!.sigma).toBe(1.3); // leadDays=1 → baseErrC 1.3, spread 0
    expect(Number.isNaN(f!.sigma)).toBe(false);
  });

  it('WE7: spread uses the SAMPLE (n-1) standard deviation, not population', () => {
    const f = buildEnsembleFromSeries(series({ dailyModelMaxes: [[0], [2]] }), '2026-12-12', NOW_LEAD1);
    expect(f).not.toBeNull();
    // mean 1, sample var = ((0-1)^2 + (2-1)^2) / 1 = 2 → spread √2 ≈ 1.41421
    // sigma = round2(hypot(√2, 1.3)) = round2(1.92094…) = 1.92 (population would be 1.64).
    expect(f!.sigma).toBe(1.92);
  });

  it('WE8: baseErr ladder — lead0 floor 0.35, lead1 1.3, lead>=2 1.8, F scales ×1.8', () => {
    const single = series({ dailyDates: ['2026-12-12', '2026-12-13'], dailyModelMaxes: [[5, 5]] });
    const lead2 = buildEnsembleFromSeries(single, '2026-12-13', NOW_LEAD1);
    expect(lead2).not.toBeNull();
    expect(lead2!.leadDays).toBe(2);
    expect(lead2!.sigma).toBe(1.8);

    const fSeries = series({ unit: 'F', dailyModelMaxes: [[5]] });
    const fUnit = buildEnsembleFromSeries(fSeries, '2026-12-12', NOW_LEAD1);
    expect(fUnit).not.toBeNull();
    expect(fUnit!.unit).toBe('F');
    expect(fUnit!.modelValues).toEqual([5]); // NOT rescaled — series already in F
    expect(fUnit!.sigma).toBe(2.34); // 1.3 × 1.8

    // lead0 floor: max(0.35, 0.9*sqrt(1/12)) = 0.35 with a single remaining hour.
    const hourlyTimes = ['2026-12-12T18:00'];
    const s = series({ hourlyTimes, hourlyModelTemps: [[5]] });
    const lead0 = buildEnsembleFromSeries(s, '2026-12-12', Date.UTC(2026, 11, 12, 23)); // local 18:00
    expect(lead0).not.toBeNull();
    expect(lead0!.sigma).toBe(0.35);
  });

  it('WE9: mean is round2 of the arithmetic mean; modelValues echoed unrounded; sigma >= unit floor', () => {
    const s = series({ dailyModelMaxes: [[1 / 3], [2 / 3], [1]] });
    const f = buildEnsembleFromSeries(s, '2026-12-12', NOW_LEAD1);
    expect(f).not.toBeNull();
    expect(f!.modelValues).toEqual([1 / 3, 2 / 3, 1]); // unrounded
    expect(f!.mean).toBe(0.67); // round2((1/3 + 2/3 + 1)/3) = round2(2/3) = 0.67
    expect(Number.isFinite(f!.sigma)).toBe(true);
    expect(f!.sigma).toBeGreaterThanOrEqual(1.3); // lead1 baseErr floor
  });

  it('WE9: sigma is finite and >= 0.35 (C) / >= 0.63 (F) for every successful result', () => {
    const c = buildEnsembleFromSeries(series({ dailyModelMaxes: [[0], [0]] }), '2026-12-12', NOW_LEAD1);
    expect(c).not.toBeNull();
    expect(Number.isFinite(c!.sigma)).toBe(true);
    expect(c!.sigma).toBeGreaterThanOrEqual(0.35);

    const f = buildEnsembleFromSeries(series({ unit: 'F', dailyModelMaxes: [[0], [0]] }), '2026-12-12', NOW_LEAD1);
    expect(f).not.toBeNull();
    expect(Number.isFinite(f!.sigma)).toBe(true);
    expect(f!.sigma).toBeGreaterThanOrEqual(0.63); // 0.35 × 1.8
  });
});

describe('buildEnsembleFromSeries — echo contract, timezone fallback, purity (WE10, WE11, WE14, WE15)', () => {
  it('WE10: echoes targetDateIso/unit/timezone/utcOffsetSeconds/leadDays verbatim', () => {
    const s = series({
      timezone: 'Asia/Tokyo',
      utcOffsetSeconds: 9 * 3600,
      unit: 'F',
      dailyDates: ['2026-12-12'],
      dailyModelMaxes: [[50]],
    });
    const f = buildEnsembleFromSeries(s, '2026-12-12', NOW_LEAD1);
    expect(f).not.toBeNull();
    expect(f!.targetDateIso).toBe('2026-12-12');
    expect(f!.unit).toBe('F');
    expect(f!.timezone).toBe('Asia/Tokyo');
    expect(f!.utcOffsetSeconds).toBe(9 * 3600);
    expect(f!.leadDays).toBe(1); // 2026-12-11 local in Tokyo at 12:00Z is still 2026-12-11
  });

  it('WE11: invalid timezone falls back to the fixed offset (never throws) and can flip leadDays', () => {
    // 2026-07-15 04:00Z: NY (EDT, -4) → local 2026-07-15 00:00 (lead 0);
    // fixed -5 fallback → local 2026-07-14 23:00 (lead 1).
    const now = Date.UTC(2026, 6, 15, 4);
    const dailyDates = ['2026-07-14', '2026-07-15'];
    const dailyModelMaxes = [[10, 20]];

    const valid = buildEnsembleFromSeries(
      series({ dailyDates, dailyModelMaxes }),
      '2026-07-15',
      now,
    );
    expect(valid).not.toBeNull();
    expect(valid!.leadDays).toBe(0);

    const invalid = buildEnsembleFromSeries(
      series({ timezone: 'Not/AZone', dailyDates, dailyModelMaxes }),
      '2026-07-15',
      now,
    );
    expect(invalid).not.toBeNull();
    expect(invalid!.leadDays).toBe(1);
    expect(invalid!.timezone).toBe('Not/AZone'); // echoed, not repaired
  });

  it('WE14: deterministic & pure — identical inputs deep-equal; input series unmutated', () => {
    const s = series({
      dailyDates: ['2026-12-11', '2026-12-12'],
      dailyModelMaxes: [[9, 12], [8, 14]],
      hourlyTimes: ['2026-12-12T06:00', '2026-12-12T12:00'],
      hourlyModelTemps: [[1, 5], [2, 4]],
    });
    const snapshot = JSON.parse(JSON.stringify(s));
    const a = buildEnsembleFromSeries(s, '2026-12-12', NOW_LEAD1);
    const b = buildEnsembleFromSeries(s, '2026-12-12', NOW_LEAD1);
    expect(a).toEqual(b);
    expect(JSON.parse(JSON.stringify(s))).toEqual(snapshot); // no mutation
  });

  it('WE15: non-finite nowMs fails fast with RangeError (documented; unreachable in production)', () => {
    expect(() => buildEnsembleFromSeries(series(), '2026-12-12', Number.NaN)).toThrow(RangeError);
    expect(() => buildEnsembleFromSeries(series(), '2026-12-12', Number.POSITIVE_INFINITY)).toThrow(RangeError);
    expect(() => buildEnsembleFromSeries(series(), '2026-12-12', Number.NEGATIVE_INFINITY)).toThrow(RangeError);
  });
});