/**
 * poly-weather-oracle-parse.invariant.test.ts — Invariant & Property Tests for the
 * Gamma weather-event parsing layer (poly-weather-oracle-parse.ts →
 * parseTemperatureBucket, parseWeatherEventMeta, parseYesPrice).
 *
 * EVERGREEN-INVARIANT-POLY-WEATHER-ORACLE-PARSE: Hunt implicit invariants &
 * counterexamples. Complements the happy-path coverage in poly-weather-oracle.test.ts;
 * this file locks boundary conditions, precedence rules, fail-closed behavior and
 * result invariants of the three parse exports. All expectations below were
 * empirically verified against the live implementation before being locked.
 *
 * Locks down (code loci in poly-weather-oracle-parse.ts):
 *  PB1  parseTemperatureBucket normalization & empty contract: U+2212 minus
 *       normalized to ASCII '-', whitespace runs collapsed, input trimmed;
 *       '' / whitespace-only / no-number text -> null (never throws, never 0).
 *  PB2  Precedence chain below > above > range > single, and canonical label
 *       rewrites: 'below|under|less than N deg U' -> 'N deg U or below'
 *       (lower=null, upper=N); 'above|over|at least N deg U' -> 'N deg U or
 *       higher' (lower=N, upper=null); 'or less'/'or lower' are BELOW synonyms,
 *       'or more'/'and above' are ABOVE synonyms. Quirk: 'below 5degC or
 *       higher' still returns the BELOW bucket (first regex wins regardless of
 *       text order).
 *  PB3  Lookbehind (?<![\d.]) on the PRIMARY patterns: digits embedded in a
 *       larger number never match — '10.5degC' -> null (the '5' is preceded by
 *       '.'), '2026degC' -> single 2026 (lookbehind passes at string start).
 *       The ALTERNATIVE below/above patterns ('below 5degC') have NO lookbehind.
 *  PB4  Range pattern requires a degree+unit on the SECOND number: '48-49F'
 *       (en dash) -> {48,49,F}; '5-10degC' -> {5,10,C}; '48-49F' (no degree
 *       sign) -> null; lo=min(a,b), hi=max(a,b); label always 'lo-hi deg U'.
 *  PB5  Single-value buckets: lower===upper===val; U+2212 normalized so
 *       '-5degC' -> -5; '-0degC' -> parseInt('-0')===-0 -> label '0degC'
 *       (String(-0)==='0'), lower/upper are -0 (Object.is gate).
 *  PB6  parseWeatherEventMeta fail-closed gates: missing/empty title, missing or
 *       empty markets, no resolvable ICAO, no resolvable date, no parseable
 *       bucket -> null. Never throws on missing fields (?? defaults).
 *  PB7  ICAO extraction precedence: aviationweather.gov ?ids=XXXX URL match
 *       (case-insensitive, uppercased) wins; if absent OR in EXCLUDED_4LETTER_CODES
 *       (18 entries: NOAA/ASOS/AWOS/CEST/ACDT/AEDT/NZDT/USDC/USDT/UNIX/HTML/
 *       HTTP/JSON/TIME/DATE/TEMP/UNIT/DATA) -> first parenthesized ([A-Z]{4})
 *       code NOT in the exclusion set; parenthesized matching is CASE-SENSITIVE
 *       (lowercase '(kjfk)' never matches). URL wins even when a parenthesized
 *       code also exists.
 *  PB8  Date resolution: slug '-on-<month>-<d>-<yyyy>$' (case-insensitive,
 *       ANCHORED at end — 'x-on-january-5-2026-extra' does NOT match) takes
 *       precedence over endDate; month must be a FULL name in MONTHS
 *       ('smarch'/'jan' -> no match); day padStart(2,'0'); fallback endDate
 *       slice(0,10) must match /^\d{4}-\d{2}-\d{2}$/ ('2026-1-5T...' rejected);
 *       neither -> null.
 *  PB9  Sample bucket = FIRST market (in order) whose groupItemTitle (trimmed,
 *       falling back to question) parses; meta.unit comes from THAT bucket —
 *       mixed-unit events take the first parseable market's unit (F before C).
 *       groupItemTitle '' falls through to question.
 *  PB10 City extraction: /highest\s+temperature\s+in\s+(.+?)\s+on/i non-greedy
 *       capture, trimmed; trailing punctuation is INCLUDED ('NYC,' quirk);
 *       no title match -> city = slug (even when slug is '').
 *  PB11 parseYesPrice outcomePrices decoding: array used directly; JSON-string
 *       array parsed; invalid JSON string -> null; non-array JSON (e.g. '"x"')
 *       -> prices stay [] -> null. Asymmetric with outcomes: invalid outcomes
 *       JSON -> [] (lenient, falls back to index 0), NOT null.
 *  PB12 YES index & price gate: outcomes searched case-insensitively with
 *       trim (' Yes ' matches); no 'yes' found -> index 0 fallback; price must
 *       be STRICTLY in (0,1) — 0, 1, negatives, NaN/Infinity strings, booleans,
 *       hex strings all -> null; numeric strings accepted ('0.42' -> 0.42).
 *  PB13 Purity & determinism: frozen inputs never mutated/thrown; byte-identical
 *       repeats; hostile soup (null/undefined/objects) never throws on the
 *       event-level ?? defaults.
 *  PB14 Barrel parity: poly-weather-oracle.ts re-exports are the SAME function
 *       instances the live CLI chain imports (pins the wiring).
 */

import { describe, it, expect } from 'vitest';
import {
  parseTemperatureBucket,
  parseWeatherEventMeta,
  parseYesPrice,
} from '../poly-weather-oracle-parse';
import {
  parseTemperatureBucket as barrelBucket,
  parseWeatherEventMeta as barrelMeta,
  parseYesPrice as barrelYesPrice,
} from '../poly-weather-oracle';
import type { WeatherGammaEvent } from '../poly-weather-oracle-types';
import type { RawGammaMarket } from '../poly-western-alpha-types';

const DEG = '°';

/** Minimal valid event: title+slug+ICAO+date+one parseable bucket. */
function validEvent(overrides: Partial<WeatherGammaEvent> = {}): WeatherGammaEvent {
  return {
    title: 'Highest temperature in New York City on January 5, 2026?',
    slug: 'highest-temperature-in-nyc-on-january-5-2026',
    description: '(KJFK)',
    endDate: '2026-01-06T00:00:00Z',
    markets: [{ groupItemTitle: `5${DEG}C` }],
    ...overrides,
  };
}

describe('PB1 — parseTemperatureBucket normalization & empty contract', () => {
  it('PB1a: empty / whitespace-only / no-number text -> null', () => {
    expect(parseTemperatureBucket('')).toBeNull();
    expect(parseTemperatureBucket('   ')).toBeNull();
    expect(parseTemperatureBucket('no numbers here')).toBeNull();
    expect(parseTemperatureBucket('5C')).toBeNull(); // degree sign required
    expect(parseTemperatureBucket('5 degrees C')).toBeNull(); // spelled-out unit rejected
  });

  it('PB1b: U+2212 minus normalized to ASCII "-" (label carries the ASCII form)', () => {
    expect(parseTemperatureBucket(`−5${DEG}C`)).toEqual({
      label: `-5${DEG}C`,
      unit: 'C',
      lower: -5,
      upper: -5,
    });
    expect(parseTemperatureBucket('−5 to −1°C')).toEqual({
      label: '-5--1°C',
      unit: 'C',
      lower: -5,
      upper: -1,
    });
  });

  it('PB1c: whitespace runs collapsed — "5 °C" and "5°C" parse identically', () => {
    expect(parseTemperatureBucket('5 °C')).toEqual({
      label: `5${DEG}C`,
      unit: 'C',
      lower: 5,
      upper: 5,
    });
    expect(parseTemperatureBucket('  5°C  ')).toEqual(parseTemperatureBucket('5°C'));
  });
});

describe('PB2 — precedence chain & label rewrites', () => {
  it('PB2a: below-synonyms all rewrite to "N°U or below" with lower=null', () => {
    for (const raw of [`below 5${DEG}C`, `under 5${DEG}C`, `less than 5${DEG}C`, `5${DEG}C or less`, `5${DEG}C or lower`, `5${DEG}C or below`, `5${DEG}C and below`]) {
      expect(parseTemperatureBucket(raw)).toEqual({
        label: `5${DEG}C or below`,
        unit: 'C',
        lower: null,
        upper: 5,
      });
    }
  });

  it('PB2b: above-synonyms all rewrite to "N°U or higher" with upper=null', () => {
    for (const raw of [`above 5${DEG}C`, `over 5${DEG}C`, `at least 5${DEG}C`, `5${DEG}C or more`, `5${DEG}C and above`, `5${DEG}C or above`, `5${DEG}C or higher`]) {
      expect(parseTemperatureBucket(raw)).toEqual({
        label: `5${DEG}C or higher`,
        unit: 'C',
        lower: 5,
        upper: null,
      });
    }
  });

  it('PB2c: precedence — below beats above even when "higher" appears later', () => {
    // 'below 5°C or higher': the below regex matches first; the above pattern
    // never gets a chance. Locks the first-regex-wins quirk.
    expect(parseTemperatureBucket(`below 5${DEG}C or higher`)).toEqual({
      label: `5${DEG}C or below`,
      unit: 'C',
      lower: null,
      upper: 5,
    });
  });

  it('PB2d: case-insensitive unit — "5°c or below" uppercases to C', () => {
    expect(parseTemperatureBucket('5°c or below')).toEqual({
      label: `5${DEG}C or below`,
      unit: 'C',
      lower: null,
      upper: 5,
    });
  });
});

describe('PB3 — lookbehind guards against embedded digits', () => {
  it('PB3a: "10.5°C" -> null (the "5" is preceded by "." and blocked)', () => {
    expect(parseTemperatureBucket(`10.5${DEG}C`)).toBeNull();
  });

  it('PB3b: "2026°C" -> single 2026 (lookbehind passes at string start)', () => {
    expect(parseTemperatureBucket(`2026${DEG}C`)).toEqual({
      label: `2026${DEG}C`,
      unit: 'C',
      lower: 2026,
      upper: 2026,
    });
  });

  it('PB3c: alternative below-pattern has NO lookbehind — "10.5 below 5°C" still matches below 5', () => {
    // 'below 5°C' alternative pattern matches regardless of preceding chars.
    expect(parseTemperatureBucket(`10.5 below 5${DEG}C`)).toEqual({
      label: `5${DEG}C or below`,
      unit: 'C',
      lower: null,
      upper: 5,
    });
  });
});

describe('PB4 — range pattern contract', () => {
  it('PB4a: en-dash range "48–49°F" -> {48,49,F}', () => {
    expect(parseTemperatureBucket('48–49°F')).toEqual({
      label: '48-49°F',
      unit: 'F',
      lower: 48,
      upper: 49,
    });
  });

  it('PB4b: ASCII-hyphen range "5-10°C" -> {5,10,C}; em-dash also accepted', () => {
    expect(parseTemperatureBucket(`5-10${DEG}C`)).toEqual({
      label: `5-10${DEG}C`,
      unit: 'C',
      lower: 5,
      upper: 10,
    });
    expect(parseTemperatureBucket(`5—10${DEG}C`)).toEqual(parseTemperatureBucket(`5-10${DEG}C`));
  });

  it('PB4c: "to" separator accepted; reversed order normalized lo=min hi=max', () => {
    expect(parseTemperatureBucket(`5 to 10${DEG}C`)).toEqual({
      label: `5-10${DEG}C`,
      unit: 'C',
      lower: 5,
      upper: 10,
    });
    expect(parseTemperatureBucket(`10 to 5${DEG}C`)).toEqual(parseTemperatureBucket(`5 to 10${DEG}C`));
  });

  it('PB4d: second number REQUIRES degree+unit — "48-49F" (no °) -> null', () => {
    expect(parseTemperatureBucket('48-49F')).toBeNull();
  });
});

describe('PB5 — single-value bucket contract', () => {
  it('PB5a: "12°C" -> lower===upper===12, label "12°C"', () => {
    expect(parseTemperatureBucket(`12${DEG}C`)).toEqual({
      label: `12${DEG}C`,
      unit: 'C',
      lower: 12,
      upper: 12,
    });
  });

  it('PB5b: trailing punctuation tolerated — "5°C?" and "5°C." both parse', () => {
    expect(parseTemperatureBucket(`5${DEG}C?`)).toEqual(parseTemperatureBucket(`5${DEG}C`));
    expect(parseTemperatureBucket(`5${DEG}C.`)).toEqual(parseTemperatureBucket(`5${DEG}C`));
  });

  it('PB5c: "-0°C" -> parseInt("-0") is -0; label renders "0°C"; Object.is(lower,-0)', () => {
    const b = parseTemperatureBucket(`-0${DEG}C`);
    expect(b).not.toBeNull();
    expect(b!.label).toBe(`0${DEG}C`);
    expect(Object.is(b!.lower, -0)).toBe(true);
    expect(Object.is(b!.upper, -0)).toBe(true);
  });

  it('PB5d: "0°C" -> lower===upper===0 (falsy zero is a VALID bucket, not null)', () => {
    const b = parseTemperatureBucket(`0${DEG}C`);
    expect(b).toEqual({ label: `0${DEG}C`, unit: 'C', lower: 0, upper: 0 });
  });
});

describe('PB6 — parseWeatherEventMeta fail-closed gates', () => {
  it('PB6a: missing title / empty title -> null', () => {
    expect(parseWeatherEventMeta(validEvent({ title: undefined }))).toBeNull();
    expect(parseWeatherEventMeta(validEvent({ title: '   ' }))).toBeNull();
  });

  it('PB6b: missing or empty markets -> null', () => {
    expect(parseWeatherEventMeta(validEvent({ markets: [] }))).toBeNull();
    expect(parseWeatherEventMeta(validEvent({ markets: undefined }))).toBeNull();
  });

  it('PB6c: no parseable bucket in any market -> null', () => {
    expect(
      parseWeatherEventMeta(
        validEvent({ markets: [{ groupItemTitle: 'rain' }, { question: 'will it hail?' }] }),
      ),
    ).toBeNull();
  });

  it('PB6d: no resolvable ICAO -> null', () => {
    expect(parseWeatherEventMeta(validEvent({ description: 'no station here' }))).toBeNull();
  });

  it('PB6e: no resolvable date (bad slug month AND malformed endDate) -> null', () => {
    expect(
      parseWeatherEventMeta(
        validEvent({ slug: 'x-on-smarch-5-2026', endDate: '2026-1-5T00:00:00Z' }),
      ),
    ).toBeNull();
  });
});

describe('PB7 — ICAO extraction precedence & exclusion set', () => {
  it('PB7a: URL ?ids= match is case-insensitive and uppercased', () => {
    const meta = parseWeatherEventMeta(
      validEvent({ description: 'see aviationweather.gov/data/metar/?ids=kjfk now' }),
    );
    expect(meta).not.toBeNull();
    expect(meta!.icao).toBe('KJFK');
  });

  it('PB7b: URL ICAO wins even when a parenthesized code also exists', () => {
    const meta = parseWeatherEventMeta(
      validEvent({ description: 'aviationweather.gov/x?ids=KJFK (EGLL)' }),
    );
    expect(meta!.icao).toBe('KJFK');
  });

  it('PB7c: excluded URL code (NOAA) falls back to first non-excluded parenthesized code', () => {
    const meta = parseWeatherEventMeta(
      validEvent({ description: 'aviationweather.gov/x?ids=NOAA (KJFK) (EGLL)' }),
    );
    expect(meta!.icao).toBe('KJFK');
  });

  it('PB7d: ALL parenthesized codes excluded -> null', () => {
    expect(parseWeatherEventMeta(validEvent({ description: '(NOAA) (ASOS)' }))).toBeNull();
  });

  it('PB7e: parenthesized matching is CASE-SENSITIVE — "(kjfk)" never matches', () => {
    expect(parseWeatherEventMeta(validEvent({ description: '(kjfk)' }))).toBeNull();
  });

  it('PB7f: exclusion set covers all 18 codes (sample: USDT, HTTP, TEMP)', () => {
    for (const code of ['USDT', 'HTTP', 'TEMP']) {
      expect(parseWeatherEventMeta(validEvent({ description: `(${code})` }))).toBeNull();
    }
  });
});

describe('PB8 — date resolution: slug precedence over endDate', () => {
  it('PB8a: slug date wins over endDate; day single-digit padded', () => {
    const meta = parseWeatherEventMeta(
      validEvent({ slug: 'x-on-january-5-2026', endDate: '2026-02-02T00:00:00Z' }),
    );
    expect(meta!.targetDateIso).toBe('2026-01-05');
  });

  it('PB8b: slug pattern is ANCHORED at end — "-extra" suffix defeats it, endDate fallback used', () => {
    const meta = parseWeatherEventMeta(
      validEvent({ slug: 'x-on-january-5-2026-extra', endDate: '2026-01-06T00:00:00Z' }),
    );
    expect(meta!.targetDateIso).toBe('2026-01-06');
  });

  it('PB8c: month must be a FULL name — "smarch" and "jan" do not match MONTHS', () => {
    expect(
      parseWeatherEventMeta(validEvent({ slug: 'x-on-smarch-5-2026', endDate: '2026-01-06T00:00:00Z' })),
    ).not.toBeNull(); // falls back to endDate, NOT null
    expect(
      parseWeatherEventMeta(validEvent({ slug: 'x-on-jan-5-2026', endDate: undefined })),
    ).toBeNull(); // no fallback available
  });

  it('PB8d: slug month is case-insensitive — "on-January-5-2026" matches', () => {
    const meta = parseWeatherEventMeta(validEvent({ slug: 'x-on-January-5-2026' }));
    expect(meta!.targetDateIso).toBe('2026-01-05');
  });

  it('PB8e: endDate fallback slices first 10 chars and validates YYYY-MM-DD strictly', () => {
    expect(
      parseWeatherEventMeta(validEvent({ slug: 'other', endDate: '2026-01-05T12:00:00Z' })),
    ).not.toBeNull();
    expect(parseWeatherEventMeta(validEvent({ slug: 'other', endDate: '2026-01-05' }))).not.toBeNull();
    expect(
      parseWeatherEventMeta(validEvent({ slug: 'other', endDate: '05-01-2026' })),
    ).toBeNull();
  });
});

describe('PB9 — sample bucket & unit come from the FIRST parseable market', () => {
  it('PB9a: mixed units — first parseable market decides unit (F before C)', () => {
    const meta = parseWeatherEventMeta(
      validEvent({
        markets: [
          { groupItemTitle: 'rain' },
          { groupItemTitle: '48–49°F' },
          { groupItemTitle: `5${DEG}C` },
        ],
      }),
    );
    expect(meta!.unit).toBe('F');
  });

  it('PB9b: empty groupItemTitle falls through to question', () => {
    const meta = parseWeatherEventMeta(
      validEvent({ markets: [{ groupItemTitle: '', question: `12${DEG}C` }] }),
    );
    expect(meta!.unit).toBe('C');
  });

  it('PB9c: ICAO/description scanned from event + first TWO markets only', () => {
    // KJFK only in markets[2] description -> out of the slice(0,2) scan window -> null.
    expect(
      parseWeatherEventMeta(
        validEvent({
          description: '',
          markets: [
            { groupItemTitle: `5${DEG}C` },
            { groupItemTitle: `6${DEG}C` },
            { groupItemTitle: `7${DEG}C`, description: '(KJFK)' },
          ],
        }),
      ),
    ).toBeNull();
    // KJFK in markets[0] description -> inside window -> resolves.
    expect(
      parseWeatherEventMeta(
        validEvent({
          description: '',
          markets: [{ groupItemTitle: `5${DEG}C`, description: 'aviationweather.gov/x?ids=KJFK' }],
        }),
      )!.icao,
    ).toBe('KJFK');
  });
});

describe('PB10 — city extraction & slug fallback', () => {
  it('PB10a: "Highest temperature in <city> on ..." captures the city', () => {
    const meta = parseWeatherEventMeta(validEvent());
    expect(meta!.city).toBe('New York City');
  });

  it('PB10b: quirk — trailing punctuation INCLUDED in capture ("NYC,")', () => {
    const meta = parseWeatherEventMeta(
      validEvent({ title: 'Highest temperature in NYC, on January 5, 2026?' }),
    );
    expect(meta!.city).toBe('NYC,');
  });

  it('PB10c: no title match -> city = slug verbatim (even empty slug -> "")', () => {
    expect(
      parseWeatherEventMeta(validEvent({ title: 'Will it rain?', slug: 'highest-temperature-in-nyc-on-january-5-2026' })),
    ).not.toBeNull();
    const meta = parseWeatherEventMeta(validEvent({ title: 'Will it rain?', slug: '' }));
    expect(meta!.city).toBe('');
  });
});

describe('PB11 — parseYesPrice outcomePrices/outcomes decoding', () => {
  it('PB11a: array outcomePrices used directly', () => {
    expect(parseYesPrice({ outcomePrices: ['0.42', '0.58'], outcomes: ['No', 'Yes'] })).toBe(0.58);
  });

  it('PB11b: JSON-string array parsed', () => {
    expect(parseYesPrice({ outcomePrices: '["0.42","0.58"]', outcomes: '["No","Yes"]' })).toBe(0.58);
  });

  it('PB11c: invalid prices JSON -> null (fail-closed)', () => {
    expect(parseYesPrice({ outcomePrices: 'not json', outcomes: ['Yes'] })).toBeNull();
  });

  it('PB11d: ASYMMETRY — invalid outcomes JSON -> [] (lenient, index-0 fallback), NOT null', () => {
    expect(parseYesPrice({ outcomePrices: ['0.42'], outcomes: 'not json' })).toBe(0.42);
  });

  it('PB11e: non-array JSON (e.g. quoted string) -> prices stay [] -> null', () => {
    expect(parseYesPrice({ outcomePrices: '"0.42"', outcomes: ['Yes'] })).toBeNull();
  });

  it('PB11f: missing/empty outcome fields -> null (no prices to read)', () => {
    expect(parseYesPrice({})).toBeNull();
    expect(parseYesPrice({ outcomePrices: [], outcomes: [] })).toBeNull();
  });
});

describe('PB12 — YES index & strict (0,1) price gate', () => {
  it('PB12a: "yes" found case-insensitively with trim — index 1 price returned', () => {
    expect(parseYesPrice({ outcomePrices: ['0.9', '0.1'], outcomes: ['NO', ' Yes '] })).toBe(0.1);
  });

  it('PB12b: no "yes" outcome -> index-0 fallback', () => {
    expect(parseYesPrice({ outcomePrices: ['0.42', '0.58'], outcomes: ['Up', 'Down'] })).toBe(0.42);
    expect(parseYesPrice({ outcomePrices: ['0.42'] })).toBe(0.42); // outcomes missing entirely
  });

  it('PB12c: STRICT (0,1) gate — 0 and 1 rejected, never returned', () => {
    expect(parseYesPrice({ outcomePrices: ['1'], outcomes: ['Yes'] })).toBeNull();
    expect(parseYesPrice({ outcomePrices: ['0'], outcomes: ['Yes'] })).toBeNull();
  });

  it('PB12d: negatives / NaN / Infinity / booleans / hex / objects -> null', () => {
    for (const raw of ['-0.5', 'NaN', 'Infinity', '', '  ']) {
      expect(parseYesPrice({ outcomePrices: [raw], outcomes: ['Yes'] })).toBeNull();
    }
    expect(parseYesPrice({ outcomePrices: [true], outcomes: ['Yes'] })).toBeNull();
    expect(parseYesPrice({ outcomePrices: ['0x10'], outcomes: ['Yes'] })).toBeNull();
    expect(parseYesPrice({ outcomePrices: [null], outcomes: ['Yes'] })).toBeNull();
  });

  it('PB12e: numeric strings accepted — "0.42" -> 0.42 (parseStrictFiniteNumber)', () => {
    expect(parseYesPrice({ outcomePrices: ['0.42'], outcomes: ['Yes'] })).toBe(0.42);
  });

  it('PB12f: out-of-range index (yes beyond prices length) -> null, never undefined leak', () => {
    expect(parseYesPrice({ outcomePrices: ['0.42'], outcomes: ['No', 'Yes'] })).toBeNull();
  });
});

describe('PB13 — purity, determinism & hostile soup', () => {
  it('PB13a: frozen inputs neither mutated nor thrown on', () => {
    const m = Object.freeze({
      outcomePrices: Object.freeze(['0.42', '0.58']),
      outcomes: Object.freeze(['No', 'Yes']),
    });
    expect(parseYesPrice(m)).toBe(0.58);
    const ev = Object.freeze(validEvent());
    expect(parseWeatherEventMeta(ev)).not.toBeNull();
  });

  it('PB13b: byte-identical repeats (determinism)', () => {
    const raw = '48–49°F';
    expect(parseTemperatureBucket(raw)).toEqual(parseTemperatureBucket(raw));
    const ev = validEvent();
    expect(parseWeatherEventMeta(ev)).toEqual(parseWeatherEventMeta(ev));
  });

  it('PB13c: hostile event soup never throws (?? defaults absorb null/undefined)', () => {
    expect(() =>
      parseWeatherEventMeta({
        title: null as unknown as string,
        slug: undefined,
        description: null as unknown as string,
        endDate: null as unknown as string,
        markets: null as unknown as RawGammaMarket[],
      }),
    ).not.toThrow();
    expect(
      parseWeatherEventMeta({
        title: null as unknown as string,
        slug: undefined,
        markets: null as unknown as RawGammaMarket[],
      }),
    ).toBeNull();
  });

  it('PB13d: parseTemperatureBucket hostile non-string input throws TypeError (documented contract: string-only)', () => {
    // The function calls raw.replace() unguarded — non-string input is a
    // programming error, NOT a silent-null path. Lock the throw so callers
    // know the boundary.
    expect(() => parseTemperatureBucket(null as unknown as string)).toThrow(TypeError);
    expect(() => parseTemperatureBucket(undefined as unknown as string)).toThrow(TypeError);
    expect(() => parseTemperatureBucket(42 as unknown as string)).toThrow(TypeError);
  });
});

describe('PB14 — barrel parity (live CLI wiring pinned)', () => {
  it('PB14: poly-weather-oracle.ts re-exports are the SAME function instances', () => {
    expect(barrelBucket).toBe(parseTemperatureBucket);
    expect(barrelMeta).toBe(parseWeatherEventMeta);
    expect(barrelYesPrice).toBe(parseYesPrice);
  });
});