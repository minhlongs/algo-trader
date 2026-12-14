/**
 * poly-weather-oracle-math.invariant.test.ts — Invariant & Property Tests
 * for the Weather / METAR oracle numeric helpers
 * (poly-weather-oracle-math.ts → round4, round2, parseStrictFiniteNumber,
 * celsiusToFahrenheit, normalCdf, toStationLocalParts, diffCalendarDays).
 *
 * EVERGREEN-INVARIANT-POLY-WEATHER-ORACLE-MATH: Hunt implicit invariants &
 * counterexamples in the pure numeric core shared by the oracle scan,
 * ensemble, METAR, parse and fetchers modules.
 *
 * Locks down (code loci in poly-weather-oracle-math.ts):
 *  WM1 round4/round2: 4-/2-decimal rounding with -0 → 0 normalization
 *      (Object.is gate); NaN/±Infinity pass through un-normalized (never
 *      throw); Math.round half-toward-+∞ asymmetry on exact halves
 *      (round4(-0.00005) → 0, round2(-0.005) → 0); binary-float rounding
 *      asymmetry (round2(2.675) → 2.68 but round2(1.005) → 1); idempotence.
 *  WM2 parseStrictFiniteNumber: strict type gate — numbers pass only when
 *      finite; strings pass only when trimmed-non-empty AND Number(trimmed)
 *      is finite; EVERYTHING else (booleans, null, undefined, bigint,
 *      arrays, objects) → null (rejects the Number(true)===1 coercion trap);
 *      '-0' string and -0 number both PRESERVE signed zero (no normalization
 *      here — unlike round4/round2); hex '0x10'→16 and exponent '1e3'→1000
 *      accepted by Number(); 'Infinity'/'NaN'/''/'   '/'+'/'1,000'/'1_000'
 *      → null.
 *  WM3 celsiusToFahrenheit: exact (c*9)/5+32 formula — 0→32, -40→-40
 *      (fixed point), 100→212; NaN/±Infinity pass through unguarded.
 *  WM4 normalCdf: Abramowitz & Stegun 7.1.26 — non-finite gate maps
 *      +Infinity→1, -Infinity→0 and NaN→0 (NaN>0 is false: fail-closed to
 *      the low bound, never throws); finite z stays in [0,1]; symmetric
 *      (cdf(z)+cdf(-z)≈1); monotone on a dense grid; accuracy < 1.5e-7 vs
 *      reference values; saturation to exact 0/1 at |z|≥10.
 *  WM5 toStationLocalParts: IANA path via Intl (DST-safe: NYC spring-forward
 *      2026-03-08 06:59Z→01:00 EST, 07:00Z→03:00 EDT — hour 2 never exists);
 *      hour '24'→0 normalization; invalid/empty timezone → fixed-offset
 *      fallback (offset in seconds, ISO-slice date/hour); non-finite epochMs
 *      FAILS FAST with RangeError('Invalid time value') on BOTH paths (never
 *      returns garbage); sub-second precision truncated, not rounded.
 *  WM6 diffCalendarDays: whole-UTC-day difference; ±direction; month/year/
 *      leap boundaries (2024-02-28→2024-03-01 = 2, 2026 non-leap = 1);
 *      V8 lenient ISO rollover ('2026-02-30' parses as 2026-03-02 → diff 2);
 *      ANY parse failure (garbage, '', '26-12-14') → default 1 (fail-open
 *      to "tomorrow", never 0/NaN).
 *  WM7 Purity & determinism: no input mutation, byte-identical repeats,
 *      hostile non-finite inputs never throw (except WM5 epoch fail-fast).
 *  WM8 Barrel parity: poly-weather-oracle.ts re-exports are the SAME function
 *      instances the CLI chain imports (pins the live wiring).
 */

import { describe, it, expect } from 'vitest';
import {
  round4,
  round2,
  parseStrictFiniteNumber,
  celsiusToFahrenheit,
  normalCdf,
  toStationLocalParts,
  diffCalendarDays,
} from '../poly-weather-oracle-math';
import {
  round4 as barrelRound4,
  round2 as barrelRound2,
  parseStrictFiniteNumber as barrelParse,
  celsiusToFahrenheit as barrelC2F,
  normalCdf as barrelCdf,
  toStationLocalParts as barrelLocalParts,
  diffCalendarDays as barrelDiffDays,
} from '../poly-weather-oracle';

/** Fixed epoch for determinism (2026-12-14T17:00:00Z — no Date.now anywhere). */
function epoch2026(): number {
  return Date.parse('2026-12-14T17:00:00Z');
}

describe('WM1 round4/round2 — decimal rounding with -0 normalization', () => {
  it('WM1a: round4 keeps 4 decimals, half-up on exact tie (0.00005 → 0.0001)', () => {
    expect(round4(1.23456789)).toBe(1.2346);
    expect(round4(-1.23456789)).toBe(-1.2346);
    expect(round4(0.00005)).toBe(0.0001);
    expect(round4(1.00005)).toBe(1.0001);
    expect(round4(123.456789)).toBe(123.4568);
  });

  it('WM1b: round4 normalizes -0 to +0 (Object.is gate) — including Math.round(-0.5)===-0 path', () => {
    expect(round4(-0)).toBe(0);
    expect(Object.is(round4(-0), 0)).toBe(true);
    // -0.00005 * 10000 === -0.5 exactly; ECMAScript Math.round ties toward +∞,
    // so Math.round(-0.5) === -0 → the Object.is gate normalizes it to +0
    expect(round4(-0.00005)).toBe(0);
    expect(Object.is(round4(-0.00005), 0)).toBe(true);
    // below-tie negatives collapse to +0, not -0
    expect(round4(-0.00004)).toBe(0);
    expect(Object.is(round4(-0.00004), 0)).toBe(true);
  });

  it('WM1c: round4 passes NaN/±Infinity through un-normalized (never throws)', () => {
    expect(Number.isNaN(round4(Number.NaN))).toBe(true);
    expect(round4(Number.POSITIVE_INFINITY)).toBe(Number.POSITIVE_INFINITY);
    expect(round4(Number.NEGATIVE_INFINITY)).toBe(Number.NEGATIVE_INFINITY);
  });

  it('WM1d: round2 keeps 2 decimals with binary-float asymmetry (2.675→2.68, 1.005→1)', () => {
    expect(round2(2.675)).toBe(2.68); // 2.675*100 lands ≥ 267.5 in binary
    expect(round2(1.005)).toBe(1); // 1.005*100 lands < 100.5 in binary → rounds DOWN
    expect(round2(0.005)).toBe(0.01);
    expect(round2(123.456)).toBe(123.46);
    expect(round2(-1.235)).toBe(-1.24);
  });

  it('WM1e: round2 normalizes -0 and collapses sub-tie negatives to +0', () => {
    expect(round2(-0)).toBe(0);
    expect(Object.is(round2(-0), 0)).toBe(true);
    expect(round2(-0.001)).toBe(0);
    expect(Object.is(round2(-0.001), 0)).toBe(true);
    expect(round2(-0.005)).toBe(0);
    expect(Object.is(round2(-0.005), 0)).toBe(true);
  });

  it('WM1f: round2 passes NaN/±Infinity through un-normalized (never throws)', () => {
    expect(Number.isNaN(round2(Number.NaN))).toBe(true);
    expect(round2(Number.POSITIVE_INFINITY)).toBe(Number.POSITIVE_INFINITY);
    expect(round2(Number.NEGATIVE_INFINITY)).toBe(Number.NEGATIVE_INFINITY);
  });

  it('WM1g: idempotence — roundN(roundN(x)) === roundN(x) on a dense grid', () => {
    for (let i = -1000; i <= 1000; i += 7) {
      const x = i / 13.7;
      expect(round4(round4(x))).toBe(round4(x));
      expect(round2(round2(x))).toBe(round2(x));
    }
  });
});

describe('WM2 parseStrictFiniteNumber — strict type & finiteness gate', () => {
  it('WM2a: finite numbers pass through verbatim (including signed zero)', () => {
    expect(parseStrictFiniteNumber(42)).toBe(42);
    expect(parseStrictFiniteNumber(-3.5)).toBe(-3.5);
    expect(parseStrictFiniteNumber(0)).toBe(0);
    expect(parseStrictFiniteNumber(-0)).toBe(-0); // NO normalization here (unlike round4/round2)
    expect(Object.is(parseStrictFiniteNumber(-0), -0)).toBe(true);
    expect(parseStrictFiniteNumber(1e308)).toBe(1e308);
  });

  it('WM2b: non-finite numbers (NaN, ±Infinity) → null', () => {
    expect(parseStrictFiniteNumber(Number.NaN)).toBe(null);
    expect(parseStrictFiniteNumber(Number.POSITIVE_INFINITY)).toBe(null);
    expect(parseStrictFiniteNumber(Number.NEGATIVE_INFINITY)).toBe(null);
  });

  it('WM2c: strings are trimmed then Number()-parsed; finite results pass, else null', () => {
    expect(parseStrictFiniteNumber('  42  ')).toBe(42);
    expect(parseStrictFiniteNumber('4.20')).toBe(4.2);
    expect(parseStrictFiniteNumber('-0')).toBe(-0); // signed zero preserved from string too
    expect(Object.is(parseStrictFiniteNumber('-0'), -0)).toBe(true);
    expect(parseStrictFiniteNumber('0x10')).toBe(16); // Number() accepts hex
    expect(parseStrictFiniteNumber('1e3')).toBe(1000); // exponent form accepted
    expect(parseStrictFiniteNumber('-1.5e-3')).toBe(-0.0015);
  });

  it('WM2d: non-finite / malformed strings → null (Infinity, NaN, empty, blank, +, separators)', () => {
    expect(parseStrictFiniteNumber('Infinity')).toBe(null);
    expect(parseStrictFiniteNumber('-Infinity')).toBe(null);
    expect(parseStrictFiniteNumber('NaN')).toBe(null);
    expect(parseStrictFiniteNumber('')).toBe(null); // Number('')===0 trap avoided
    expect(parseStrictFiniteNumber('   ')).toBe(null);
    expect(parseStrictFiniteNumber('+')).toBe(null);
    expect(parseStrictFiniteNumber('1,000')).toBe(null);
    expect(parseStrictFiniteNumber('1_000')).toBe(null);
    expect(parseStrictFiniteNumber('12abc')).toBe(null);
  });

  it('WM2e: EVERY non-number/non-string type → null (booleans rejected despite Number(true)===1)', () => {
    expect(parseStrictFiniteNumber(true)).toBe(null);
    expect(parseStrictFiniteNumber(false)).toBe(null);
    expect(parseStrictFiniteNumber(null)).toBe(null);
    expect(parseStrictFiniteNumber(undefined)).toBe(null);
    expect(parseStrictFiniteNumber(1n)).toBe(null); // bigint
    expect(parseStrictFiniteNumber([])).toBe(null);
    expect(parseStrictFiniteNumber([42])).toBe(null);
    expect(parseStrictFiniteNumber({})).toBe(null);
    expect(parseStrictFiniteNumber({ valueOf: () => 42 })).toBe(null); // no coercion escape hatch
    expect(parseStrictFiniteNumber(Symbol('s'))).toBe(null);
    expect(parseStrictFiniteNumber(() => 42)).toBe(null);
  });
});

describe('WM3 celsiusToFahrenheit — exact (c*9)/5+32 formula', () => {
  it('WM3a: anchor conversions 0→32, -40→-40 (fixed point), 100→212', () => {
    expect(celsiusToFahrenheit(0)).toBe(32);
    expect(celsiusToFahrenheit(-40)).toBe(-40); // the unique fixed point
    expect(celsiusToFahrenheit(100)).toBe(212);
    expect(celsiusToFahrenheit(37)).toBe(98.6);
  });

  it('WM3b: formula order (c*9)/5+32 — 0.1 → exactly 32.18 (not 32.180000000000002)', () => {
    expect(celsiusToFahrenheit(0.1)).toBe(32.18);
    expect(celsiusToFahrenheit(-273.15)).toBeCloseTo(-459.67, 10);
  });

  it('WM3c: NaN/±Infinity pass through unguarded (callers gate finiteness upstream)', () => {
    expect(Number.isNaN(celsiusToFahrenheit(Number.NaN))).toBe(true);
    expect(celsiusToFahrenheit(Number.POSITIVE_INFINITY)).toBe(Number.POSITIVE_INFINITY);
    expect(celsiusToFahrenheit(Number.NEGATIVE_INFINITY)).toBe(Number.NEGATIVE_INFINITY);
  });

  it('WM3d: strictly monotone and linear on a grid (slope 9/5)', () => {
    let prev = Number.NEGATIVE_INFINITY;
    for (let c = -100; c <= 100; c += 0.5) {
      const f = celsiusToFahrenheit(c);
      expect(f).toBeGreaterThan(prev);
      prev = f;
    }
    expect(celsiusToFahrenheit(50) - celsiusToFahrenheit(0)).toBeCloseTo(90, 10);
  });
});

describe('WM4 normalCdf — Abramowitz & Stegun 7.1.26 approximation', () => {
  it('WM4a: non-finite gate — +Inf→1, -Inf→0, NaN→0 (fail-closed low, never throws)', () => {
    expect(normalCdf(Number.POSITIVE_INFINITY)).toBe(1);
    expect(normalCdf(Number.NEGATIVE_INFINITY)).toBe(0);
    // NaN > 0 is false → the ternary returns 0: fail-closed to the LOW bound
    // (a NaN z can never manufacture a high-probability BUY signal).
    expect(normalCdf(Number.NaN)).toBe(0);
  });

  it('WM4b: cdf(0) ≈ 0.5 (poly at t=1 sums to 0.999999999, NOT exactly 1)', () => {
    expect(normalCdf(0)).toBeCloseTo(0.5, 7);
    expect(normalCdf(0)).toBeGreaterThan(0.4999999);
    expect(normalCdf(0)).toBeLessThan(0.5000001);
  });

  it('WM4c: accuracy < 1.5e-7 vs reference normal CDF values', () => {
    const ref: ReadonlyArray<readonly [number, number]> = [
      [1, 0.8413447460685429],
      [-1, 0.15865525393145707],
      [2, 0.9772498680518208],
      [1.96, 0.9750021052635659],
      [-1.96, 0.0249978947364341],
      [3, 0.9986501019683699],
    ];
    for (const [z, expected] of ref) {
      expect(Math.abs(normalCdf(z) - expected)).toBeLessThan(1.5e-7);
    }
  });

  it('WM4d: symmetry — cdf(z) + cdf(-z) ≈ 1 across a grid', () => {
    for (let z = 0.01; z <= 20; z += 0.13) {
      expect(normalCdf(z) + normalCdf(-z)).toBeCloseTo(1, 10);
    }
  });

  it('WM4e: monotone non-decreasing on a dense grid -50..50', () => {
    let prev = normalCdf(-50);
    for (let z = -49.99; z <= 50; z += 0.01) {
      const c = normalCdf(z);
      expect(c).toBeGreaterThanOrEqual(prev);
      prev = c;
    }
  });

  it('WM4f: range [0,1] on an extreme grid -1000..1000', () => {
    for (let z = -1000; z <= 1000; z += 0.37) {
      const c = normalCdf(z);
      expect(c).toBeGreaterThanOrEqual(0);
      expect(c).toBeLessThanOrEqual(1);
    }
  });

  it('WM4g: saturation to exact 0/1 at |z| ≥ 10 (exp(-x²) underflow path)', () => {
    expect(normalCdf(10)).toBe(1);
    expect(normalCdf(40)).toBe(1);
    expect(normalCdf(-10)).toBe(0);
    expect(normalCdf(-40)).toBe(0);
  });
});

describe('WM5 toStationLocalParts — DST-safe IANA path + fixed-offset fallback', () => {
  it('WM5a: valid IANA timezone renders {dateIso, hour} in station-local time', () => {
    // 2026-12-14T17:00Z = 12:00 EST (UTC-5) in New York
    expect(toStationLocalParts(Date.parse('2026-12-14T17:00:00Z'), 'America/New_York', 0)).toEqual({
      dateIso: '2026-12-14',
      hour: 12,
    });
    // 17:00Z = 02:00 next day JST (UTC+9)
    expect(toStationLocalParts(Date.parse('2026-12-14T17:00:00Z'), 'Asia/Tokyo', 0)).toEqual({
      dateIso: '2026-12-15',
      hour: 2,
    });
    // UTC+14 (Line Islands) rolls a full day forward
    expect(toStationLocalParts(Date.parse('2026-12-14T17:00:00Z'), 'Pacific/Kiritimati', 0)).toEqual({
      dateIso: '2026-12-15',
      hour: 7,
    });
    // previous-local-day case: 04:30Z = 23:30 EST on Jan 14
    expect(toStationLocalParts(Date.parse('2026-01-15T04:30:00Z'), 'America/New_York', 0)).toEqual({
      dateIso: '2026-01-14',
      hour: 23,
    });
  });

  it('WM5b: DST spring-forward — hour 2 never exists (06:59Z→01 EST, 07:00Z→03 EDT)', () => {
    // NYC DST starts 2026-03-08 02:00 local = 07:00Z
    expect(toStationLocalParts(Date.parse('2026-03-08T06:59:00Z'), 'America/New_York', 0)).toEqual({
      dateIso: '2026-03-08',
      hour: 1,
    });
    expect(toStationLocalParts(Date.parse('2026-03-08T07:00:00Z'), 'America/New_York', 0)).toEqual({
      dateIso: '2026-03-08',
      hour: 3,
    });
  });

  it('WM5c: midnight renders hour 0 via the real en-CA path (hour-24 branch is WM5g)', () => {
    // 05:00Z = 00:00 EST Jan 15
    expect(toStationLocalParts(Date.parse('2026-01-15T05:00:00Z'), 'America/New_York', 0)).toEqual({
      dateIso: '2026-01-15',
      hour: 0,
    });
  });

  it('WM5d: sub-second precision is truncated, not rounded (…00.999Z stays hour 12)', () => {
    expect(
      toStationLocalParts(Date.parse('2026-12-14T17:00:00.999Z'), 'America/New_York', 0),
    ).toEqual({ dateIso: '2026-12-14', hour: 12 });
  });

  it('WM5e: invalid/empty timezone → fixed-offset fallback (seconds, ISO-slice date/hour)', () => {
    // 18:30Z + 20700s (+05:45 Kathmandu-style) = 00:15 NEXT day
    expect(toStationLocalParts(Date.parse('2026-12-14T18:30:00Z'), 'Bad/Zone', 20700)).toEqual({
      dateIso: '2026-12-15',
      hour: 0,
    });
    // 02:00Z - 20700s = 20:15 PREVIOUS day
    expect(toStationLocalParts(Date.parse('2026-12-14T02:00:00Z'), 'Bad/Zone', -20700)).toEqual({
      dateIso: '2026-12-13',
      hour: 20,
    });
    // zero offset = pure UTC
    expect(toStationLocalParts(Date.parse('2026-12-14T23:59:59Z'), 'Bad/Zone', 0)).toEqual({
      dateIso: '2026-12-14',
      hour: 23,
    });
    // empty-string timezone also falls back (+02:00)
    expect(toStationLocalParts(Date.parse('2026-12-14T17:00:00Z'), '', 7200)).toEqual({
      dateIso: '2026-12-14',
      hour: 19,
    });
  });

  it('WM5f: non-finite epochMs FAILS FAST with RangeError on BOTH tz paths (never garbage)', () => {
    // Valid tz: Intl throws on Invalid Date → caught → fallback toISOString throws.
    expect(() => toStationLocalParts(Number.NaN, 'America/New_York', 0)).toThrow(RangeError);
    expect(() => toStationLocalParts(Number.NaN, 'America/New_York', 0)).toThrow(
      'Invalid time value',
    );
    // Invalid tz: same fail-fast outcome.
    expect(() => toStationLocalParts(Number.NaN, 'Bad/Zone', 3600)).toThrow(RangeError);
    expect(() => toStationLocalParts(Number.POSITIVE_INFINITY, 'UTC', 0)).toThrow(RangeError);
    expect(() => toStationLocalParts(Number.NEGATIVE_INFINITY, 'UTC', 0)).toThrow(RangeError);
  });

  it('WM5g: mocked Intl hour "24" (h24 cycle) normalizes to hour 0', () => {
    const Original = Intl.DateTimeFormat;
    function MockDTF24(this: unknown, ..._args: unknown[]) {
      return {
        formatToParts: () => [
          { type: 'year', value: '2026' },
          { type: 'month', value: '03' },
          { type: 'day', value: '08' },
          { type: 'hour', value: '24' },
        ],
      };
    }
    (Intl as unknown as { DateTimeFormat: unknown }).DateTimeFormat = MockDTF24;
    try {
      expect(toStationLocalParts(Date.parse('2026-03-08T04:00:00Z'), 'America/New_York', 0)).toEqual({
        dateIso: '2026-03-08',
        hour: 0,
      });
    } finally {
      (Intl as unknown as { DateTimeFormat: unknown }).DateTimeFormat = Original;
    }
  });

  it('WM5h: mocked Intl missing parts (empty year) → fallback path, not NaN date', () => {
    const Original = Intl.DateTimeFormat;
    function MockDTFEmpty(this: unknown, ..._args: unknown[]) {
      return { formatToParts: () => [] };
    }
    (Intl as unknown as { DateTimeFormat: unknown }).DateTimeFormat = MockDTFEmpty;
    try {
      expect(toStationLocalParts(Date.parse('2026-12-14T17:00:00Z'), 'America/New_York', 0)).toEqual({
        dateIso: '2026-12-14',
        hour: 17, // fallback offset 0 = pure UTC
      });
    } finally {
      (Intl as unknown as { DateTimeFormat: unknown }).DateTimeFormat = Original;
    }
  });

  it('WM5i: mocked Intl constructor throw (invalid tz) → fallback path honored', () => {
    const Original = Intl.DateTimeFormat;
    function MockDTFThrow(this: unknown, ..._args: unknown[]) {
      throw new RangeError('Invalid time zone');
    }
    (Intl as unknown as { DateTimeFormat: unknown }).DateTimeFormat = MockDTFThrow;
    try {
      expect(toStationLocalParts(Date.parse('2026-12-14T17:00:00Z'), 'Mars/Olympus', 3600)).toEqual({
        dateIso: '2026-12-14',
        hour: 18,
      });
    } finally {
      (Intl as unknown as { DateTimeFormat: unknown }).DateTimeFormat = Original;
    }
  });
});

describe('WM6 diffCalendarDays — whole-UTC-day difference with fail-open default', () => {
  it('WM6a: same day → 0; adjacent days → ±1 (directional)', () => {
    expect(diffCalendarDays('2026-12-14', '2026-12-14')).toBe(0);
    expect(diffCalendarDays('2026-12-15', '2026-12-14')).toBe(1);
    expect(diffCalendarDays('2026-12-14', '2026-12-15')).toBe(-1);
  });

  it('WM6b: month/year boundaries count whole calendar days', () => {
    expect(diffCalendarDays('2027-01-01', '2026-12-31')).toBe(1);
    expect(diffCalendarDays('2030-01-10', '2026-01-01')).toBe(1470);
  });

  it('WM6c: leap-year aware — 2024-02-28→2024-03-01 = 2 (Feb 29 exists), 2026 = 1', () => {
    expect(diffCalendarDays('2024-03-01', '2024-02-28')).toBe(2);
    expect(diffCalendarDays('2026-03-01', '2026-02-28')).toBe(1);
  });

  it('WM6d: V8 lenient ISO rollover — "2026-02-30" parses as 2026-03-02 → diff 2', () => {
    expect(diffCalendarDays('2026-02-30', '2026-02-28')).toBe(2);
  });

  it('WM6e: ANY parse failure → default 1 (fail-open to "tomorrow", never 0/NaN)', () => {
    expect(diffCalendarDays('garbage', '2026-12-14')).toBe(1);
    expect(diffCalendarDays('2026-12-14', '')).toBe(1);
    expect(diffCalendarDays('x', 'y')).toBe(1);
    expect(diffCalendarDays('26-12-14', '2026-12-14')).toBe(1); // short form unparseable
    expect(diffCalendarDays('', '')).toBe(1);
  });
});

describe('WM7 purity & determinism — hostile inputs never throw (except WM5 epoch fail-fast)', () => {
  it('WM7a: repeated calls are byte-identical (pure functions, no hidden state)', () => {
    const epoch = Date.parse('2026-12-14T17:00:00Z');
    for (let i = 0; i < 3; i += 1) {
      expect(normalCdf(1.234)).toBe(normalCdf(1.234));
      expect(round4(1.23456789)).toBe(1.2346);
      expect(toStationLocalParts(epoch, 'America/New_York', 0)).toEqual(
        toStationLocalParts(epoch, 'America/New_York', 0),
      );
    }
  });

  it('WM7b: no input mutation — string/number/array/object inputs survive untouched', () => {
    const str = '  42  ';
    const arr = [1, 2, 3];
    const obj = { a: 1 };
    parseStrictFiniteNumber(str);
    parseStrictFiniteNumber(arr);
    parseStrictFiniteNumber(obj);
    expect(str).toBe('  42  ');
    expect(arr).toEqual([1, 2, 3]);
    expect(obj).toEqual({ a: 1 });
    const local = toStationLocalParts(epoch2026(), 'America/New_York', 0);
    expect(local).toEqual({ dateIso: '2026-12-14', hour: 12 });
  });

  it('WM7c: hostile non-finite soup never throws for the pure numeric helpers', () => {
    const hostile: unknown[] = [
      Number.NaN,
      Number.POSITIVE_INFINITY,
      Number.NEGATIVE_INFINITY,
      -0,
      '',
      '   ',
      'NaN',
      'Infinity',
      null,
      undefined,
      true,
      false,
      {},
      [],
      1n,
    ];
    for (const h of hostile) {
      // parse gate: never throws, always returns number|null
      const parsed = parseStrictFiniteNumber(h);
      expect(parsed === null || typeof parsed === 'number').toBe(true);
      // round helpers: never throw on finite numbers; NaN/Inf pass through
      if (typeof parsed === 'number' && Number.isFinite(parsed)) {
        expect(Number.isFinite(round4(parsed))).toBe(true);
        expect(Number.isFinite(round2(parsed))).toBe(true);
        expect(Number.isFinite(celsiusToFahrenheit(parsed))).toBe(true);
      }
      // normalCdf: never throws for any finite or non-finite number
      if (typeof parsed === 'number') {
        expect(() => normalCdf(parsed)).not.toThrow();
      }
      // diffCalendarDays: string-only domain, never throws
      if (typeof h === 'string') {
        expect(() => diffCalendarDays(h, '2026-12-14')).not.toThrow();
      }
    }
  });
});

describe('WM8 barrel parity — poly-weather-oracle.ts re-exports are the SAME instances', () => {
  it('WM8a: every math export is reference-identical through the barrel (pins live CLI chain)', () => {
    expect(barrelRound4).toBe(round4);
    expect(barrelRound2).toBe(round2);
    expect(barrelParse).toBe(parseStrictFiniteNumber);
    expect(barrelC2F).toBe(celsiusToFahrenheit);
    expect(barrelCdf).toBe(normalCdf);
    expect(barrelLocalParts).toBe(toStationLocalParts);
    expect(barrelDiffDays).toBe(diffCalendarDays);
  });
});
