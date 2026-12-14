/**
 * poly-western-alpha-math.invariant.test.ts — Invariant & Property Tests for
 * the deterministic numeric helpers (poly-western-alpha-math.ts →
 * parseJsonOrArray / toNum / round2 / round4).
 *
 * EVERGREEN-INVARIANT-POLY-WESTERN-ALPHA-MATH: hunt implicit invariants &
 * counterexamples. Complements the handful of happy-path assertions in
 * poly-western-alpha.test.ts happy-path block); this file locks the FULL
 * math-module contract every Western alpha engine depends on: array/JSON
 * fail-closed decoding, strict finite-number coercion (including its
 * boolean/array/whitespace-string/Date/bigint quirks and its Symbol THROW
 * boundary), and the exact float-product quirks of round2/round4
 * (Math.round half-toward-+Infinity, signed zeros, NaN/Infinity passthrough,
 * large-number precision loss).
 *
 * All expectations below were empirically verified against the live
 * implementation (probe ground-truth capture, 2026-12-14) BEFORE being
 * locked — every probe isolates exactly one behavior.
 *
 * Locks down (code loci in poly-western-alpha-math.ts):
 *  MA1  parseJsonOrArray array passthrough BY REFERENCE (same object, incl.
 *       frozen arrays) and non-string/non-array fail-closed -> [] (numbers,
 *       booleans, null/undefined, plain objects, array-likes, Symbol, BigInt,
 *       functions, Dates). NEVER throws, always returns an array.
 *  MA2  parseJsonOrArray string decoding: trims before JSON.parse ('  [1,2]  '
 *       -> [1,2]); ONLY valid-JSON arrays survive — valid-JSON non-arrays
 *       ('{"a":1}', '"str"', '42', 'null', 'true') -> []; NO recursive parsing
 *       ('"[1,2]"' -> [] because JSON.parse yields a string); invalid JSON
 *       ('[1,2', 'not json', '[1] x', 'NaN', 'undefined', '{') -> [];
 *       empty/whitespace-only strings -> []; elements kept verbatim
 *       ('[null,1]' -> [null,1]); unicode escapes decoded ('["é"]' -> ['é']).
 *  MA3  toNum guard + finite gate: null/undefined/'' -> null BEFORE Number()
 *       (Number('')=0 and Number(null)=0 would otherwise leak); NaN/±Infinity
 *       -> null; numeric strings accepted with trimming ('  7  ' -> 7, ' +7 '
 *       -> 7), hex '0x10' -> 16, binary '0b101' -> 5, octal '0o17' -> 15,
 *       exponent '1e3' -> 1000; '1_000' -> null (Number() has no separators);
 *       'NaN'/'Infinity'/'1e400' -> null; '-0' -> -0 (Object.is gate).
 *  MA4  toNum coercion quirks: booleans true -> 1 / false -> 0; whitespace-only
 *       '  ' -> 0 (passes the strict '' guard, Number(' ')=0); arrays coerce via
 *       valueOf: [] -> 0, [5] -> 5, [null] -> 0, [1,2] -> null (NaN); Dates ->
 *       epoch ms (new Date(0) -> 0); BigInt 10n -> 10; {valueOf: () => 42} -> 42;
 *       {} -> null (NaN).
 *  MA5  toNum THROW boundaries: Symbol -> TypeError (Number(symbol) throws);
 *       object with throwing valueOf -> propagates the original error. The
 *       "never throws" JSDoc belongs ONLY to parseJsonOrArray — toNum has no
 *       such guarantee (contrast: parseJsonOrArray(Symbol) -> []).
 *  MA6  round2 float-product quirks (Math.round(n*100)/100, half toward
 *       +Infinity): 1.005 -> 1 NOT 1.01 (1.005*100 = 100.49999999999999);
 *       2.675 -> 2.68 (2.675*100 = 267.5 EXACT, rounds up); 0.145 -> 0.14
 *       (14.499999999999998); 0.155 -> 0.16 (15.5 exact); 1.015 -> 1.01 and
 *       1.025 -> 1.02 (101.4999/102.4999); 1.235 -> 1.24 (123.50000000000001);
 *       -1.005 -> -1 (Math.round(-100.4999) = -100); 0.005 -> 0.01 (0.5 exact);
 *       0.004999 -> 0; 1234.5675 -> 1234.57.
 *  MA7  round2 signed zeros / passthrough / large numbers: -0.001 -> -0 and
 *       -0.005 -> -0 (Math.round(-0.5) = -0, toward +Infinity); -0 -> -0;
 *       NaN/±Infinity pass through unchanged; round2(MAX_SAFE_INTEGER) ===
 *       MAX_SAFE_INTEGER (identity); round2(1e21) -> 999999999999999900000
 *       (precision loss documented); round2(1e-7) -> 0; FINITE inputs above
 *       ~1e306 OVERFLOW to Infinity (1e307*100 > MAX_VALUE) — round2(1e307)
 *       -> Infinity while round2(1e306) stays finite.
 *  MA8  round4 float-product quirks (Math.round(n*10_000)/10_000): 0.123456 ->
 *       0.1235 (1234.56); 0.85005 -> 0.8501 (8500.5 EXACT — load-bearing for
 *       the endgame yesMid 0.85005 -> 0.8501 lock); 1.00005 -> 1.0001
 *       (10000.500000000002); 2.00005 -> 2.0001 (20000.5 exact); 0.00005 ->
 *       0.0001 (0.5 exact); -0.00005 -> -0; 1.00004999 -> 1 (10000.4999 rounds
 *       down); 1234.56789 -> 1234.5679; -0.00001 -> -0.
 *  MA9  round4 signed zeros / passthrough / large numbers: -0 -> -0; NaN/±Infinity
 *       pass through unchanged; finite overflow round4(1e307) -> Infinity; and
 *       round4(MAX_SAFE_INTEGER) -> 9007199254740990 — NOT identity, asymmetric
 *       with round2's MAX_SAFE_INTEGER identity (precision loss at *1e4).
 *  MA10 Purity & determinism: frozen array passthrough without mutation,
 *       byte-identical repeats, no input mutation, module exports EXACTLY 4
 *       named functions (no default export).
 *  MA11 Barrel parity: poly-western-alpha re-exports round2/round4
 *       REFERENCE-IDENTICAL (===); parseJsonOrArray/toNum are NOT re-exported
 *       (direct-import contract — engines import them from the math module).
 */

import { describe, expect, it } from 'vitest';
import {
  parseJsonOrArray,
  round2,
  round4,
  toNum,
} from '../poly-western-alpha-math';
import * as westernAlphaBarrel from '../poly-western-alpha';

describe('MA1 parseJsonOrArray — array passthrough BY REFERENCE + non-string fail-closed', () => {
  it('MA1a: array input passes through as the SAME object (identity, not a copy)', () => {
    const arr = [1, 2, 3];
    expect(parseJsonOrArray(arr)).toBe(arr);
  });

  it('MA1b: frozen array passes through by reference without mutation', () => {
    const frozen = Object.freeze([1, 2]);
    const out = parseJsonOrArray(frozen);
    expect(out).toBe(frozen);
    expect(out).toEqual([1, 2]);
  });

  it('MA1c: empty array passes through by reference', () => {
    const empty: number[] = [];
    expect(parseJsonOrArray(empty)).toBe(empty);
  });

  it('MA1d: elements kept verbatim — null/undefined/nested arrays survive passthrough', () => {
    const nested = [null, undefined, [1, [2]], { a: 1 }];
    expect(parseJsonOrArray(nested)).toBe(nested);
    expect(parseJsonOrArray(nested)).toEqual([null, undefined, [1, [2]], { a: 1 }]);
  });

  it('MA1e: numbers/booleans -> [] (never throw)', () => {
    expect(parseJsonOrArray(42)).toEqual([]);
    expect(parseJsonOrArray(-1.5)).toEqual([]);
    expect(parseJsonOrArray(NaN)).toEqual([]);
    expect(parseJsonOrArray(Infinity)).toEqual([]);
    expect(parseJsonOrArray(true)).toEqual([]);
    expect(parseJsonOrArray(false)).toEqual([]);
  });

  it('MA1f: null/undefined -> [] (the two most common API-missing shapes)', () => {
    expect(parseJsonOrArray(null)).toEqual([]);
    expect(parseJsonOrArray(undefined)).toEqual([]);
  });

  it('MA1g: plain objects and array-likes -> [] (Array.isArray is strict, no length sniffing)', () => {
    expect(parseJsonOrArray({})).toEqual([]);
    expect(parseJsonOrArray({ a: 1 })).toEqual([]);
    expect(parseJsonOrArray({ 0: 'a', length: 1 })).toEqual([]);
  });

  it('MA1h: Symbol/BigInt/function/Date -> [] (never throws, unlike toNum)', () => {
    expect(parseJsonOrArray(Symbol('x'))).toEqual([]);
    expect(parseJsonOrArray(10n)).toEqual([]);
    expect(parseJsonOrArray(() => 1)).toEqual([]);
    expect(parseJsonOrArray(new Date(0))).toEqual([]);
  });
});

describe('MA2 parseJsonOrArray — string decoding (trim, arrays-only, no recursion)', () => {
  it('MA2a: valid JSON array string decodes to a FRESH array (distinct objects per call — no memoization)', () => {
    expect(parseJsonOrArray('["Yes", "No"]')).toEqual(['Yes', 'No']);
    expect(parseJsonOrArray('[1,2,3]')).toEqual([1, 2, 3]);
    const first = parseJsonOrArray('[1,2]');
    const second = parseJsonOrArray('[1,2]');
    expect(first).toEqual(second);
    expect(first).not.toBe(second);
  });

  it('MA2b: surrounding whitespace is trimmed BEFORE JSON.parse', () => {
    expect(parseJsonOrArray('  [1,2]  ')).toEqual([1, 2]);
    expect(parseJsonOrArray('\n\t[4]\r\n')).toEqual([4]);
  });

  it('MA2c: empty and whitespace-only strings -> []', () => {
    expect(parseJsonOrArray('')).toEqual([]);
    expect(parseJsonOrArray('   ')).toEqual([]);
    expect(parseJsonOrArray('\t\n')).toEqual([]);
  });

  it('MA2d: valid JSON but NOT an array -> [] ({"a":1}, "str", 42, null, true)', () => {
    expect(parseJsonOrArray('{"a":1}')).toEqual([]);
    expect(parseJsonOrArray('"str"')).toEqual([]);
    expect(parseJsonOrArray('42')).toEqual([]);
    expect(parseJsonOrArray('null')).toEqual([]);
    expect(parseJsonOrArray('true')).toEqual([]);
  });

  it('MA2e: NO recursive parsing — a JSON-encoded array STRING decodes to a string, not an array', () => {
    // JSON.parse('"[1,2]"') === '[1,2]' (a string) -> not an array -> [].
    expect(parseJsonOrArray('"[1,2]"')).toEqual([]);
  });

  it('MA2f: invalid JSON -> [] (truncated, garbage, trailing content, bare words)', () => {
    expect(parseJsonOrArray('[1,2')).toEqual([]);
    expect(parseJsonOrArray('not json')).toEqual([]);
    expect(parseJsonOrArray('[1] x')).toEqual([]);
    expect(parseJsonOrArray('{')).toEqual([]);
    expect(parseJsonOrArray('NaN')).toEqual([]);
    expect(parseJsonOrArray('undefined')).toEqual([]);
  });

  it('MA2g: "[]" decodes to an empty array (distinct from the fail-closed [] only by provenance)', () => {
    expect(parseJsonOrArray('[]')).toEqual([]);
  });

  it('MA2h: elements kept verbatim through string decode — nulls and nesting survive', () => {
    expect(parseJsonOrArray('[null,1]')).toEqual([null, 1]);
    expect(parseJsonOrArray('[[1],[2]]')).toEqual([[1], [2]]);
  });

  it('MA2i: unicode escapes are decoded by JSON.parse', () => {
    expect(parseJsonOrArray('["\\u00e9"]')).toEqual(['é']);
  });
});

describe('MA3 toNum — guard + strict finite gate', () => {
  it('MA3a: null/undefined/"" -> null (guard runs BEFORE Number(); Number("")=0 and Number(null)=0 would leak)', () => {
    expect(toNum(null)).toBeNull();
    expect(toNum(undefined)).toBeNull();
    expect(toNum('')).toBeNull();
  });

  it('MA3b: NaN/±Infinity -> null (Number.isFinite gate)', () => {
    expect(toNum(NaN)).toBeNull();
    expect(toNum(Infinity)).toBeNull();
    expect(toNum(-Infinity)).toBeNull();
  });

  it('MA3c: NaN/Infinity STRINGS -> null (Number("NaN")=NaN, Number("Infinity")=Inf, "1e400"=Inf)', () => {
    expect(toNum('NaN')).toBeNull();
    expect(toNum('Infinity')).toBeNull();
    expect(toNum('-Infinity')).toBeNull();
    expect(toNum('1e400')).toBeNull();
  });

  it('MA3d: numeric strings accepted with trimming', () => {
    expect(toNum('0.42')).toBe(0.42);
    expect(toNum('  7  ')).toBe(7);
    expect(toNum(' +7 ')).toBe(7);
    expect(toNum('1e3')).toBe(1000);
  });

  it('MA3e: Number() radix quirks — hex/binary/octal strings are ACCEPTED', () => {
    expect(toNum('0x10')).toBe(16);
    expect(toNum('0b101')).toBe(5);
    expect(toNum('0o17')).toBe(15);
  });

  it('MA3f: numeric separators are NOT supported by Number() -> null', () => {
    expect(toNum('1_000')).toBeNull();
  });

  it('MA3g: "-0" -> -0 (Object.is gate — toBe distinguishes -0 from 0)', () => {
    expect(Object.is(toNum('-0'), -0)).toBe(true);
    expect(Object.is(toNum(0), 0)).toBe(true);
    expect(Object.is(toNum('-0.0'), -0)).toBe(true);
  });

  it('MA3h: large finite numbers pass through; MAX finite boundary intact', () => {
    expect(toNum(1e308)).toBe(1e308);
    expect(toNum(Number.MAX_VALUE)).toBe(Number.MAX_VALUE);
  });
});

describe('MA4 toNum — coercion quirks (booleans, whitespace strings, arrays, Date, BigInt, valueOf)', () => {
  it('MA4a: booleans coerce via Number() — true -> 1, false -> 0 (NOT null)', () => {
    expect(toNum(true)).toBe(1);
    expect(toNum(false)).toBe(0);
  });

  it('MA4b: whitespace-only string -> 0 (passes the strict === "" guard; Number(" ")=0)', () => {
    expect(toNum('  ')).toBe(0);
    expect(toNum('\t\n')).toBe(0);
  });

  it('MA4c: arrays coerce via valueOf — [] -> 0, [5] -> 5, [null] -> 0, [1,2] -> null (NaN)', () => {
    expect(toNum([])).toBe(0);
    expect(toNum([5])).toBe(5);
    expect(toNum([null])).toBe(0);
    expect(toNum([1, 2])).toBeNull();
  });

  it('MA4d: Dates coerce to epoch milliseconds; Invalid Date -> null (NaN fails the finite gate)', () => {
    expect(toNum(new Date(1700000000000))).toBe(1700000000000);
    expect(toNum(new Date(0))).toBe(0);
    expect(toNum(new Date(NaN))).toBeNull();
  });

  it('MA4e: BigInt coerces to number', () => {
    expect(toNum(10n)).toBe(10);
  });

  it('MA4f: objects with valueOf coerce; plain {} -> null (NaN)', () => {
    expect(toNum({ valueOf: () => 42 })).toBe(42);
    expect(toNum({})).toBeNull();
  });
});

describe('MA5 toNum — THROW boundaries (the "never throws" JSDoc belongs ONLY to parseJsonOrArray)', () => {
  it('MA5a: Symbol -> TypeError (Number(symbol) throws; no guard catches it)', () => {
    expect(() => toNum(Symbol('x'))).toThrow(TypeError);
  });

  it('MA5b: object with throwing valueOf -> propagates the ORIGINAL error', () => {
    expect(() =>
      toNum({
        valueOf() {
          throw new Error('boom');
        },
      }),
    ).toThrow('boom');
  });

  it('MA5c: contrast — parseJsonOrArray NEVER throws on the same hostile inputs', () => {
    expect(() => parseJsonOrArray(Symbol('x'))).not.toThrow();
    expect(() =>
      parseJsonOrArray({
        valueOf() {
          throw new Error('boom');
        },
      }),
    ).not.toThrow();
    expect(parseJsonOrArray({
      valueOf() {
        throw new Error('boom');
      },
    })).toEqual([]);
  });
});

describe('MA6 round2 — float-product quirks (Math.round(n*100)/100, half toward +Infinity)', () => {
  it('MA6a: 1.005 -> 1 NOT 1.01 (1.005*100 = 100.49999999999999, rounds DOWN)', () => {
    expect(1.005 * 100).toBe(100.49999999999999);
    expect(round2(1.005)).toBe(1);
  });

  it('MA6b: 2.675 -> 2.68 (2.675*100 = 267.5 EXACT, rounds UP — opposite of the classic 1.005 trap)', () => {
    expect(2.675 * 100).toBe(267.5);
    expect(round2(2.675)).toBe(2.68);
  });

  it('MA6c: 0.145 -> 0.14 (14.499999999999998) vs 0.155 -> 0.16 (15.5 exact)', () => {
    expect(0.145 * 100).toBe(14.499999999999998);
    expect(round2(0.145)).toBe(0.14);
    expect(0.155 * 100).toBe(15.5);
    expect(round2(0.155)).toBe(0.16);
  });

  it('MA6d: 1.015 -> 1.01 and 1.025 -> 1.02 (101.4999/102.4999 both round DOWN)', () => {
    expect(round2(1.015)).toBe(1.01);
    expect(round2(1.025)).toBe(1.02);
  });

  it('MA6e: 1.235 -> 1.24 and 1.245 -> 1.25 (123.50000000000001/124.50000000000001 round UP)', () => {
    expect(round2(1.235)).toBe(1.24);
    expect(round2(1.245)).toBe(1.25);
  });

  it('MA6f: -1.005 -> -1 (Math.round(-100.49999999999999) = -100, toward +Infinity)', () => {
    expect(Math.round(-100.49999999999999)).toBe(-100);
    expect(round2(-1.005)).toBe(-1);
  });

  it('MA6g: 0.005 -> 0.01 (0.5 exact, half rounds toward +Infinity) vs 0.004999 -> 0', () => {
    expect(round2(0.005)).toBe(0.01);
    expect(round2(0.004999)).toBe(0);
  });

  it('MA6h: 1234.5675 -> 1234.57 (123456.75 rounds up)', () => {
    expect(round2(1234.5675)).toBe(1234.57);
  });
});

describe('MA7 round2 — signed zeros / passthrough / large numbers', () => {
  it('MA7a: -0.001 -> -0 (Math.round(-0.1) = -0) and -0.005 -> -0 (Math.round(-0.5) = -0)', () => {
    expect(Object.is(round2(-0.001), -0)).toBe(true);
    expect(Object.is(round2(-0.005), -0)).toBe(true);
  });

  it('MA7b: -0 input -> -0 output (signed zero survives the multiply/divide)', () => {
    expect(Object.is(round2(-0), -0)).toBe(true);
    expect(Object.is(round2(0), 0)).toBe(true);
  });

  it('MA7c: NaN/±Infinity pass through unchanged (no guard in round2)', () => {
    expect(Number.isNaN(round2(NaN))).toBe(true);
    expect(round2(Infinity)).toBe(Infinity);
    expect(round2(-Infinity)).toBe(-Infinity);
  });

  it('MA7d: round2(MAX_SAFE_INTEGER) === MAX_SAFE_INTEGER (identity despite *100 overflow)', () => {
    expect(round2(Number.MAX_SAFE_INTEGER)).toBe(Number.MAX_SAFE_INTEGER);
  });

  it('MA7e: round2(1e21) -> 999999999999999900000 (precision loss beyond 2^53 documented)', () => {
    expect(round2(1e21)).toBe(999999999999999900000);
  });

  it('MA7f: sub-cent magnitudes collapse to 0 — round2(1e-7) -> 0', () => {
    expect(round2(1e-7)).toBe(0);
  });

  it('MA7g: FINITE inputs overflow to Infinity — round2(1e307) -> Infinity (1e307*100 > MAX_VALUE) while round2(1e306) stays finite', () => {
    expect(round2(1e307)).toBe(Infinity);
    expect(round2(1e306)).toBe(1e306);
  });
});

describe('MA8 round4 — float-product quirks (Math.round(n*10_000)/10_000)', () => {
  it('MA8a: 0.123456 -> 0.1235 (1234.56 rounds up)', () => {
    expect(round4(0.123456)).toBe(0.1235);
  });

  it('MA8b: 0.85005 -> 0.8501 (8500.5 EXACT — load-bearing for the endgame yesMid lock)', () => {
    expect(0.85005 * 10000).toBe(8500.5);
    expect(round4(0.85005)).toBe(0.8501);
  });

  it('MA8c: 1.00005 -> 1.0001 (10000.500000000002) and 2.00005 -> 2.0001 (20000.5 exact)', () => {
    expect(round4(1.00005)).toBe(1.0001);
    expect(round4(2.00005)).toBe(2.0001);
  });

  it('MA8d: 0.00005 -> 0.0001 (0.5 exact, half toward +Infinity) vs -0.00005 -> -0', () => {
    expect(round4(0.00005)).toBe(0.0001);
    expect(Object.is(round4(-0.00005), -0)).toBe(true);
  });

  it('MA8e: 1.00004999 -> 1 (10000.4999 rounds DOWN — just below the half boundary)', () => {
    expect(round4(1.00004999)).toBe(1);
  });

  it('MA8f: 1234.56789 -> 1234.5679 (12345678.9 rounds up)', () => {
    expect(round4(1234.56789)).toBe(1234.5679);
  });

  it('MA8g: -0.00001 -> -0 (Math.round(-0.1) = -0)', () => {
    expect(Object.is(round4(-0.00001), -0)).toBe(true);
  });
});

describe('MA9 round4 — signed zeros / passthrough', () => {
  it('MA9a: -0 input -> -0 output', () => {
    expect(Object.is(round4(-0), -0)).toBe(true);
    expect(Object.is(round4(0), 0)).toBe(true);
  });

  it('MA9b: NaN/±Infinity pass through unchanged', () => {
    expect(Number.isNaN(round4(NaN))).toBe(true);
    expect(round4(Infinity)).toBe(Infinity);
    expect(round4(-Infinity)).toBe(-Infinity);
  });

  it('MA9c: FINITE inputs overflow to Infinity — round4(1e307) -> Infinity', () => {
    expect(round4(1e307)).toBe(Infinity);
  });

  it('MA9d: round4(MAX_SAFE_INTEGER) -> 9007199254740990 — NOT identity, asymmetric with round2 (precision loss at *1e4)', () => {
    // round2(MAX_SAFE_INTEGER) IS identity (MA7d); round4 is not — do not
    // assume the two rounders share large-number behavior.
    expect(round4(Number.MAX_SAFE_INTEGER)).toBe(9007199254740990);
    expect(round4(Number.MAX_SAFE_INTEGER)).not.toBe(Number.MAX_SAFE_INTEGER);
  });
});

describe('MA10 purity & determinism', () => {
  it('MA10a: repeated calls are byte-identical (pure functions, no hidden state)', () => {
    const inputs: unknown[] = ['[1,2]', '  [3]  ', '{"a":1}', 42, null, '  ', '0x10', '-0'];
    const first = inputs.map((i) => JSON.stringify(parseJsonOrArray(i)));
    for (let round = 0; round < 3; round += 1) {
      const again = inputs.map((i) => JSON.stringify(parseJsonOrArray(i)));
      expect(again).toEqual(first);
    }
    const nums = [1.005, 2.675, -1.005, 0.85005, NaN, Infinity, -0];
    const r2 = nums.map((n) => `${round2(n)}`);
    const r4 = nums.map((n) => `${round4(n)}`);
    for (let round = 0; round < 3; round += 1) {
      expect(nums.map((n) => `${round2(n)}`)).toEqual(r2);
      expect(nums.map((n) => `${round4(n)}`)).toEqual(r4);
    }
  });

  it('MA10b: inputs are never mutated (frozen array passthrough + deep-equal pristine fixtures)', () => {
    const frozen = Object.freeze(['Yes', 'No']);
    expect(parseJsonOrArray(frozen)).toBe(frozen);
    const fixture = { outcomes: '["Yes","No"]', prices: [0.9, 0.1] };
    const pristine = JSON.parse(JSON.stringify(fixture));
    parseJsonOrArray(fixture.outcomes);
    toNum(fixture.prices[0]);
    round2(1.005);
    round4(0.85005);
    expect(fixture).toEqual(pristine);
    expect(frozen).toEqual(['Yes', 'No']);
  });

  it('MA10c: module exports EXACTLY 4 named functions — no default export', async () => {
    const mod = await import('../poly-western-alpha-math');
    expect(Object.keys(mod).sort()).toEqual(['parseJsonOrArray', 'round2', 'round4', 'toNum']);
    expect((mod as Record<string, unknown>).default).toBeUndefined();
  });
});

describe('MA11 barrel parity — poly-western-alpha re-export contract', () => {
  it('MA11a: barrel round2/round4 are REFERENCE-IDENTICAL to the direct imports', () => {
    expect(westernAlphaBarrel.round2).toBe(round2);
    expect(westernAlphaBarrel.round4).toBe(round4);
  });

  it('MA11b: parseJsonOrArray/toNum are NOT re-exported by the barrel (direct-import contract)', () => {
    expect('parseJsonOrArray' in westernAlphaBarrel).toBe(false);
    expect('toNum' in westernAlphaBarrel).toBe(false);
  });
});