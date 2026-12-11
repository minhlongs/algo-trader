/**
 * Regression suite for the modularized Clean-Room Weather / METAR + Ensemble Oracle
 * (EVERGREEN-MOD-POLY-WEATHER-ORACLE wave 49). The 845-LOC poly-weather-oracle.ts
 * was split into cohesive companions:
 *   types / math / parse / metar / fetchers / ensemble / scan / format.
 * Every companion is imported directly here so the modularization stays covered by
 * this suite, the barrel re-exports are proven identical to the companion
 * implementations, and the public scan surface is behaviorally unchanged.
 */
import { describe, it, expect, vi } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import * as barrel from '../poly-weather-oracle';
import * as oracleMath from '../poly-weather-oracle-math';
import * as oracleParse from '../poly-weather-oracle-parse';
import * as oracleMetar from '../poly-weather-oracle-metar';
import * as oracleFetchers from '../poly-weather-oracle-fetchers';
import * as oracleEnsemble from '../poly-weather-oracle-ensemble';
import * as oracleScan from '../poly-weather-oracle-scan';
import * as oracleFormat from '../poly-weather-oracle-format';
import type {
  MetarStationReading,
  WeatherEnsembleForecast,
  WeatherGammaEvent,
  WeatherOracleScanReport,
} from '../poly-weather-oracle-types';

const COMPANION_EXPORTS: Array<[string, Record<string, unknown>]> = [
  ['math', oracleMath],
  ['parse', oracleParse],
  ['metar', oracleMetar],
  ['fetchers', oracleFetchers],
  ['ensemble', oracleEnsemble],
  ['scan', oracleScan],
  ['format', oracleFormat],
];

const BARREL_RUNTIME_EXPORTS = [
  'parseStrictFiniteNumber',
  'celsiusToFahrenheit',
  'normalCdf',
  'toStationLocalParts',
  'diffCalendarDays',
  'round2',
  'round4',
  'parseTemperatureBucket',
  'parseWeatherEventMeta',
  'parseYesPrice',
  'computeLocalDayObservedMax',
  'computeWeatherBucketProbability',
  'defaultWeatherEventsFetcher',
  'fetchMetarBatchChunked',
  'fetchRawOpenMeteoSeries',
  'buildEnsembleFromSeries',
  'runWeatherMetarAlphaScan',
  'formatWeatherOracleReport',
];

describe('Weather oracle modularization (EVERGREEN-MOD-POLY-WEATHER-ORACLE)', () => {
  it('keeps every companion module under the 320-LOC threshold and the barrel under 120', () => {
    const root = path.resolve(__dirname, '..');
    const files = [
      'poly-weather-oracle.ts',
      'poly-weather-oracle-types.ts',
      'poly-weather-oracle-math.ts',
      'poly-weather-oracle-parse.ts',
      'poly-weather-oracle-metar.ts',
      'poly-weather-oracle-fetchers.ts',
      'poly-weather-oracle-ensemble.ts',
      'poly-weather-oracle-scan.ts',
      'poly-weather-oracle-format.ts',
    ];
    for (const file of files) {
      const loc = fs.readFileSync(path.join(root, file), 'utf8').split('\n').length;
      expect(loc, `${file} exceeds 320 LOC`).toBeLessThanOrEqual(320);
    }
    const barrelLoc = fs.readFileSync(path.join(root, 'poly-weather-oracle.ts'), 'utf8').split('\n').length;
    expect(barrelLoc).toBeLessThanOrEqual(120);
  });

  it('re-exports every public runtime symbol from the barrel, identical to its companion', () => {
    for (const name of BARREL_RUNTIME_EXPORTS) {
      expect(typeof (barrel as Record<string, unknown>)[name], `barrel missing ${name}`).toBe('function');
    }
    // Barrel identity: each runtime export must be the SAME function object as the companion's.
    for (const [, companion] of COMPANION_EXPORTS) {
      for (const [name, value] of Object.entries(companion)) {
        if (typeof value !== 'function') continue;
        expect((barrel as Record<string, unknown>)[name], `barrel ${name} !== companion`).toBe(value);
      }
    }
  });

  it('parses temperature buckets and event meta through the barrel unchanged', () => {
    expect(barrel.parseTemperatureBucket('5°C or below')).toEqual({
      label: '5°C or below',
      unit: 'C',
      lower: null,
      upper: 5,
    });
    expect(barrel.parseTemperatureBucket('48–49°F')).toEqual({
      label: '48-49°F',
      unit: 'F',
      lower: 48,
      upper: 49,
    });

    const event: WeatherGammaEvent = {
      id: 'evt-1',
      title: 'Highest temperature in New York City on December 12?',
      slug: 'highest-temperature-in-nyc-on-december-12-2026',
      endDate: '2026-12-12T12:00:00Z',
      description: 'See https://aviationweather.gov/data/metar/?ids=KJFK',
      markets: [
        {
          conditionId: '0xabc',
          question: 'Will the highest temperature in NYC be 5°C or below?',
          groupItemTitle: '5°C or below',
        },
      ],
    } as unknown as WeatherGammaEvent;
    const meta = barrel.parseWeatherEventMeta(event);
    expect(meta).not.toBeNull();
    expect(meta!.icao).toBe('KJFK');
    expect(meta!.city).toBe('New York City');
    expect(meta!.targetDateIso).toBe('2026-12-12');
    expect(meta!.unit).toBe('C');
  });

  it('applies the deterministic METAR floor and ensemble CDF exactly as before', () => {
    const bucket = barrel.parseTemperatureBucket('5°C or below')!;
    // round(obsMax)=12 > upper=5 -> deterministic zero
    const floored = barrel.computeWeatherBucketProbability({ bucket, mean: 4, sigma: 1, obsMaxInUnit: 12 });
    expect(floored).toEqual({ probYes: 0, edgeKind: 'DETERMINISTIC_METAR_FLOOR' });

    const readings: MetarStationReading[] = [
      { icaoId: 'KJFK', lat: 40.64, lon: -73.78, obsTimeSec: Date.UTC(2026, 11, 12, 14) / 1000, tempC: 2 },
      { icaoId: 'KJFK', lat: 40.64, lon: -73.78, obsTimeSec: Date.UTC(2026, 11, 12, 15) / 1000, tempC: 5, metarType: 'SPECI' },
      { icaoId: 'KJFK', lat: 40.64, lon: -73.78, obsTimeSec: Date.UTC(2026, 11, 11, 15) / 1000, tempC: 9 },
    ];
    const obsMax = barrel.computeLocalDayObservedMax({
      readings,
      targetDateIso: '2026-12-12',
      timezone: 'America/New_York',
      utcOffsetSeconds: -5 * 3600,
      unit: 'C',
    });
    expect(obsMax).toBe(2); // SPECI excluded, off-date excluded

    const cdf = barrel.computeWeatherBucketProbability({ bucket, mean: 4, sigma: 1, obsMaxInUnit: null });
    expect(cdf.edgeKind).toBe('ENSEMBLE_CDF');
    expect(cdf.probYes).toBeGreaterThan(0);
    expect(cdf.probYes).toBeLessThanOrEqual(0.999);
  });

  it('builds the ensemble from the remaining local-day hours on leadDays 0', () => {
    const targetDateIso = '2026-12-12';
    const nowMs = Date.UTC(2026, 11, 12, 12); // 07:00 EST
    const hourlyTimes = ['2026-12-12T00:00', '2026-12-12T06:00', '2026-12-12T12:00', '2026-12-12T18:00'];
    const series = {
      timezone: 'America/New_York',
      utcOffsetSeconds: -5 * 3600,
      unit: 'C' as const,
      dailyDates: [targetDateIso],
      dailyModelMaxes: [[99]],
      hourlyTimes,
      hourlyModelTemps: [[-1, 2, 5, 3], [-2, 1, 4, 2]],
    };
    const forecast = barrel.buildEnsembleFromSeries(series, targetDateIso, nowMs);
    expect(forecast).not.toBeNull();
    expect(forecast!.leadDays).toBe(0);
    // Remaining local hours (>= 07:00 EST = 12:00Z): 12:00 and 18:00 -> model maxes 5 and 4
    expect(forecast!.modelValues).toEqual([5, 4]);
    expect(forecast!.mean).toBe(4.5);
  });

  it('runs the full alpha scan end-to-end with injected fetchers and formats the report', async () => {
    const event: WeatherGammaEvent = {
      id: 'evt-1',
      title: 'Highest temperature in New York City on December 12?',
      slug: 'highest-temperature-in-nyc-on-december-12-2026',
      endDate: '2026-12-12T12:00:00Z',
      description: 'Station (KJFK)',
      markets: [
        {
          conditionId: '0xcond1',
          question: 'Will the highest temperature in NYC be 5°C or below?',
          groupItemTitle: '5°C or below',
          outcomes: ['Yes', 'No'],
          // YES at 0.99 -> NO entry price 0.01 (<= 0.015) trips the extreme-settled guard;
          // only the DETERMINISTIC_METAR_FLOOR >=200bps bypass keeps this signal alive.
          outcomePrices: '[0.99, 0.01]',
          liquidity: 5000,
          volume24hr: 12000,
        },
        {
          conditionId: '0xcond2',
          question: 'Will the highest temperature in NYC be 15°C or higher?',
          groupItemTitle: '15°C or higher',
          outcomes: ['Yes', 'No'],
          // ENSEMBLE_CDF path (no METAR floor) with NO entry 0.005 -> extreme-settled
          // guard drops this signal because the floor bypass does not apply.
          outcomePrices: '[0.995, 0.005]',
          liquidity: 5000,
          volume24hr: 12000,
        },
      ],
    } as unknown as WeatherGammaEvent;

    const forecast: WeatherEnsembleForecast = {
      targetDateIso: '2026-12-12',
      unit: 'C',
      timezone: 'America/New_York',
      utcOffsetSeconds: -5 * 3600,
      modelValues: [12, 13, 11],
      mean: 12,
      sigma: 1.4,
      leadDays: 0,
    };

    const eventsFetcher = vi.fn(async () => [event]);
    const metarFetcher = vi.fn(async () => {
      const map = new Map<string, MetarStationReading[]>();
      map.set('KJFK', [
        { icaoId: 'KJFK', lat: 40.64, lon: -73.78, obsTimeSec: Date.UTC(2026, 11, 12, 14) / 1000, tempC: 12 },
      ]);
      return map;
    });
    const forecastFetcher = vi.fn(async () => forecast);

    const report: WeatherOracleScanReport = await barrel.runWeatherMetarAlphaScan({
      eventsFetcher,
      metarFetcher,
      forecastFetcher,
      nowMs: Date.UTC(2026, 11, 12, 12),
      minEdgeBps: 100,
    });

    expect(eventsFetcher).toHaveBeenCalledTimes(1);
    expect(metarFetcher).toHaveBeenCalledWith(['KJFK']);
    expect(report.eventsScanned).toBe(1);
    expect(report.stationsMatched).toBe(1);
    // obsMax=12 > bucket upper=5 -> deterministic METAR floor on cond1. Its NO entry
    // (0.01) is extreme-settled, kept ONLY via the floor >=200bps bypass; cond2's NO
    // entry (0.005) on the ENSEMBLE_CDF path is dropped by the same guard.
    expect(report.signals.length).toBe(1);
    expect(report.signals.map((s) => s.conditionId)).toEqual(['0xcond1']);
    const signal = report.signals[0]!;
    expect(signal.conditionId).toBe('0xcond1');
    expect(signal.recommendedSide).toBe('NO');
    expect(signal.edgeKind).toBe('DETERMINISTIC_METAR_FLOOR');
    expect(signal.obsMaxInUnit).toBe(12);

    const text = barrel.formatWeatherOracleReport(report);
    expect(text).toContain('POLYKIT CLEAN-ROOM WEATHER / METAR ORACLE');
    expect(text).toContain('DETERMINISTIC_METAR_FLOOR');
    expect(text).toContain('BUY NO');
  });
});