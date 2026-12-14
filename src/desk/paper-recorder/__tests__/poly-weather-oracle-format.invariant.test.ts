/**
 * poly-weather-oracle-format.invariant.test.ts — Invariant & Property Tests
 * for the Weather / METAR oracle CLI text formatter
 * (poly-weather-oracle-format.ts → formatWeatherOracleReport).
 *
 * EVERGREEN-INVARIANT-POLY-WEATHER-ORACLE-FORMAT: Hunt implicit invariants &
 * counterexamples in the human-readable scan-report renderer consumed by
 * `poly-ledger weather` (src/desk/cli/poly-weather-commands.ts).
 *
 * Locks down (code loci in poly-weather-oracle-format.ts):
 *  WF1 Structural contract: fixed banner + 3 header lines; empty signals →
 *      exact placeholder line; N signals → exactly 4 + max(1, 2N) content
 *      lines; output ends with exactly one trailing newline; signal indices
 *      are 1-based.
 *  WF2 Signal block shape: header line `N. [edgeKind] city (icao) date |
 *      obsMax=… | RemEns(modelCount)=mean±sigma°unit` followed by detail line
 *      `"bucket" -> modelPYes=… vs mktYes=… -> BUY side (edge=+…bps, liq=$…,
 *      cid=…)`.
 *  WF3 Numeric rendering: modelProbYes/marketYesPrice via toFixed(3) (3
 *      decimals; NaN/Infinity degrade to their toFixed strings, never throw);
 *      obsMaxInUnit uses a STRICT `!== null` gate — 0 renders `obsMax=0°C`
 *      (never `na`, the falsy-zero trap); conditionId.slice(0,12) truncates
 *      long ids and passes short ids through whole; edgeBps/liquidityUsd
 *      render raw (the `+`/`$` prefixes are display-only literals).
 *  WF4 Purity & determinism: pure function — same report → byte-identical
 *      output, input report/signals never mutated, no I/O.
 *  WF5 Barrel parity: poly-weather-oracle.ts re-export is the same function
 *      instance the CLI imports.
 */

import { describe, it, expect } from 'vitest';
import { formatWeatherOracleReport } from '../poly-weather-oracle-format';
import { formatWeatherOracleReport as barrelFormat } from '../poly-weather-oracle';
import type {
  WeatherOracleScanReport,
  WeatherOracleSignal,
} from '../poly-weather-oracle-types';

/** Deterministic well-formed signal fixture (no Math.random, no timestamps). */
function makeSignal(overrides: Partial<WeatherOracleSignal> = {}): WeatherOracleSignal {
  return {
    conditionId: '0xabcdef0123456789deadbeefcafe00000000000000000000000000000000',
    eventSlug: 'nyc-temperature-2026-12-14',
    city: 'New York',
    icao: 'KNYC',
    targetDateIso: '2026-12-14',
    unit: 'F',
    bucketLabel: '32-34°F',
    question: 'Will NYC high be 32-34°F on Dec 14?',
    recommendedSide: 'YES',
    marketYesPrice: 0.412,
    modelProbYes: 0.5876,
    edgeBps: 1756,
    edgeKind: 'DETERMINISTIC_METAR_FLOOR',
    obsMaxInUnit: 33,
    ensembleMean: 32.4,
    ensembleSigma: 1.9,
    modelCount: 3,
    liquidityUsd: 1234.5,
    volume24hr: 45000,
    ...overrides,
  };
}

/** Deterministic well-formed report fixture. */
function makeReport(overrides: Partial<WeatherOracleScanReport> = {}): WeatherOracleScanReport {
  return {
    timestamp: '2026-12-14T08:00:00.000Z',
    eventsScanned: 7,
    stationsMatched: 5,
    signals: [makeSignal()],
    ...overrides,
  };
}

describe('WF1 — structural contract', () => {
  it('WF1a: starts with the fixed banner and the 3 header lines', () => {
    const out = formatWeatherOracleReport(makeReport());
    const lines = out.split('\n');
    expect(lines[0]).toBe('=== POLYKIT CLEAN-ROOM WEATHER / METAR ORACLE ===');
    expect(lines[1]).toBe('Scanned At         : 2026-12-14T08:00:00.000Z');
    expect(lines[2]).toBe(
      'Events / Stations  : 7 weather event(s) | 5 unique ICAO METAR station(s) matched',
    );
    expect(lines[3]).toBe('Signals Found      : 1');
  });

  it('WF1b: empty signals render the exact placeholder line and nothing else', () => {
    const out = formatWeatherOracleReport(makeReport({ signals: [] }));
    expect(out).toBe(
      [
        '=== POLYKIT CLEAN-ROOM WEATHER / METAR ORACLE ===',
        'Scanned At         : 2026-12-14T08:00:00.000Z',
        'Events / Stations  : 7 weather event(s) | 5 unique ICAO METAR station(s) matched',
        'Signals Found      : 0',
        '  (No mispriced temperature buckets exceeded min-edge and liquidity filters)',
        '',
      ].join('\n'),
    );
  });

  it('WF1c: N signals produce exactly 4 + max(1,2N) content lines with one trailing newline', () => {
    for (const n of [0, 1, 2, 5]) {
      const out = formatWeatherOracleReport(
        makeReport({ signals: Array.from({ length: n }, () => makeSignal()) }),
      );
      // 4 header lines + (1 placeholder iff n=0) + 2N signal lines + the
      // trailing-newline empty entry from split → 5 + max(1, 2N)
      // (verified empirically for n ∈ {0,1,2,5}: 6/7/9/15)
      expect(out.split('\n')).toHaveLength(5 + Math.max(1, 2 * n));
      expect(out.endsWith('\n')).toBe(true);
      expect(out.endsWith('\n\n')).toBe(false);
    }
  });

  it('WF1d: signal indices are 1-based and contiguous', () => {
    const out = formatWeatherOracleReport(
      makeReport({ signals: [makeSignal(), makeSignal(), makeSignal()] }),
    );
    const lines = out.split('\n');
    expect(lines[4]).toMatch(/^1\. \[/);
    expect(lines[6]).toMatch(/^2\. \[/);
    expect(lines[8]).toMatch(/^3\. \[/);
  });
});

describe('WF2 — signal block shape', () => {
  it('WF2a: header line renders edgeKind, city, icao, date, obsMax, ensemble stats', () => {
    const out = formatWeatherOracleReport(makeReport());
    expect(out).toContain(
      '1. [DETERMINISTIC_METAR_FLOOR] New York (KNYC) 2026-12-14 | obsMax=33°F | RemEns(3)=32.4±1.9°F',
    );
  });

  it('WF2b: detail line renders bucket, probabilities, side, edge, liquidity, cid', () => {
    const out = formatWeatherOracleReport(makeReport());
    expect(out).toContain(
      '   "32-34°F" -> modelPYes=0.588 vs mktYes=0.412 -> BUY YES (edge=+1756bps, liq=$1234.5, cid=0xabcdef0123)',
    );
  });

  it('WF2c: ENSEMBLE_CDF edgeKind and NO side render verbatim', () => {
    const out = formatWeatherOracleReport(
      makeReport({
        signals: [makeSignal({ edgeKind: 'ENSEMBLE_CDF', recommendedSide: 'NO' })],
      }),
    );
    expect(out).toContain('[ENSEMBLE_CDF]');
    expect(out).toContain('-> BUY NO (');
  });
});

describe('WF3 — numeric rendering contract', () => {
  it('WF3a: obsMaxInUnit=0 renders 0°unit (strict !== null gate, no falsy-zero trap)', () => {
    const out = formatWeatherOracleReport(makeReport({ signals: [makeSignal({ obsMaxInUnit: 0 })] }));
    expect(out).toContain('obsMax=0°F');
    expect(out).not.toContain('obsMax=na');
  });

  it('WF3b: obsMaxInUnit=null renders the na sentinel', () => {
    const out = formatWeatherOracleReport(
      makeReport({ signals: [makeSignal({ obsMaxInUnit: null })] }),
    );
    expect(out).toContain('obsMax=na');
  });

  it('WF3c: probabilities render with exactly 3 decimals via toFixed(3)', () => {
    const out = formatWeatherOracleReport(
      makeReport({
        signals: [makeSignal({ modelProbYes: 0.5, marketYesPrice: 1 / 3 })],
      }),
    );
    expect(out).toContain('modelPYes=0.500 vs mktYes=0.333');
  });

  it('WF3d: NaN / Infinity probabilities degrade to toFixed strings, never throw', () => {
    // Hardcoded expectations — implementation-independent of toFixed(3) itself
    const hostileCases: ReadonlyArray<readonly [number, string]> = [
      [Number.NaN, 'NaN'],
      [Number.POSITIVE_INFINITY, 'Infinity'],
      [Number.NEGATIVE_INFINITY, '-Infinity'],
    ];
    for (const [hostile, expected] of hostileCases) {
      const out = formatWeatherOracleReport(
        makeReport({ signals: [makeSignal({ modelProbYes: hostile, marketYesPrice: hostile })] }),
      );
      expect(out).toContain(`modelPYes=${expected} vs mktYes=${expected}`);
    }
  });

  it('WF3e: conditionId is truncated to 12 chars; short ids pass through whole', () => {
    const long = formatWeatherOracleReport(
      makeReport({ signals: [makeSignal({ conditionId: '0123456789abcdefXYZ' })] }),
    );
    expect(long).toContain('cid=0123456789ab)');
    const short = formatWeatherOracleReport(
      makeReport({ signals: [makeSignal({ conditionId: 'abc' })] }),
    );
    expect(short).toContain('cid=abc)');
    // Exact-12 boundary: 12 chars unchanged, 13th char truncated
    const exact12 = formatWeatherOracleReport(
      makeReport({ signals: [makeSignal({ conditionId: 'abcdefghijkl' })] }),
    );
    expect(exact12).toContain('cid=abcdefghijkl)');
    const thirteen = formatWeatherOracleReport(
      makeReport({ signals: [makeSignal({ conditionId: 'abcdefghijklm' })] }),
    );
    expect(thirteen).toContain('cid=abcdefghijkl)');
    expect(thirteen).not.toContain('abcdefghijklm');
  });

  it('WF3f: edgeBps/liquidityUsd render raw; + and $ prefixes are display-only literals', () => {
    const out = formatWeatherOracleReport(
      makeReport({ signals: [makeSignal({ edgeBps: -250, liquidityUsd: 0 })] }),
    );
    // Hardcoded `+` prefix is NOT sign-aware: negative edge prints `edge=+-250bps`
    expect(out).toContain('edge=+-250bps');
    expect(out).toContain('liq=$0,');
  });

  it('WF3g: unit C renders °C verbatim (no unit conversion in the formatter)', () => {
    const out = formatWeatherOracleReport(
      makeReport({ signals: [makeSignal({ unit: 'C', obsMaxInUnit: -5, ensembleMean: -4.2 })] }),
    );
    expect(out).toContain('obsMax=-5°C');
    expect(out).toContain('RemEns(3)=-4.2±1.9°C');
    expect(out).toContain('"32-34°F"'); // bucketLabel is opaque — never re-rendered
  });
});

describe('WF4 — purity & determinism', () => {
  it('WF4a: same report produces byte-identical output on repeat calls', () => {
    const report = makeReport({
      signals: [makeSignal(), makeSignal({ recommendedSide: 'NO', obsMaxInUnit: null })],
    });
    expect(formatWeatherOracleReport(report)).toBe(formatWeatherOracleReport(report));
  });

  it('WF4b: input report and signals are never mutated', () => {
    const report = makeReport({
      signals: [makeSignal(), makeSignal({ obsMaxInUnit: null, conditionId: 'short' })],
    });
    const before = JSON.stringify(report);
    formatWeatherOracleReport(report);
    expect(JSON.stringify(report)).toBe(before);
  });

  it('WF4c: hostile non-finite ensemble/liquidity values never throw', () => {
    const out = formatWeatherOracleReport(
      makeReport({
        signals: [
          makeSignal({
            ensembleMean: Number.NaN,
            ensembleSigma: Number.POSITIVE_INFINITY,
            modelCount: 0,
            liquidityUsd: Number.NaN,
          }),
        ],
      }),
    );
    expect(out).toContain('RemEns(0)=NaN±Infinity°F');
    expect(out).toContain('liq=$NaN,');
  });
});

describe('WF5 — barrel parity', () => {
  it('WF5a: poly-weather-oracle.ts re-export is the same function instance', () => {
    expect(barrelFormat).toBe(formatWeatherOracleReport);
  });
});