import { describe, expect, it, vi } from 'vitest';
import {
  buildEnsembleFromSeries,
  computeLocalDayObservedMax,
  computeWeatherBucketProbability,
  fetchMetarBatchChunked,
  formatWeatherOracleReport,
  normalCdf,
  parseStrictFiniteNumber,
  parseTemperatureBucket,
  parseWeatherEventMeta,
  runWeatherMetarAlphaScan,
} from '../../src/desk/paper-recorder/poly-weather-oracle';

describe('Clean-Room Weather / METAR + Ensemble Oracle', () => {
  it('parses Polymarket daily temperature buckets including negative single-degree questions and prefixes', () => {
    expect(parseTemperatureBucket('5°C or below')).toEqual({
      label: '5°C or below',
      unit: 'C',
      lower: null,
      upper: 5,
    });
    expect(parseTemperatureBucket('below -5°C')).toEqual({
      label: '-5°C or below',
      unit: 'C',
      lower: null,
      upper: -5,
    });
    expect(parseTemperatureBucket('Will the highest temperature in Beijing be -5°C on December 11?')).toEqual({
      label: '-5°C',
      unit: 'C',
      lower: -5,
      upper: -5,
    });
    expect(parseTemperatureBucket('48–49°F')).toEqual({
      label: '48-49°F',
      unit: 'F',
      lower: 48,
      upper: 49,
    });
    expect(parseTemperatureBucket('Will the highest temperature in NYC be 70°F or higher on May 1?')).toEqual({
      label: '70°F or higher',
      unit: 'F',
      lower: 70,
      upper: null,
    });
  });

  it('rejects null/blank in parseStrictFiniteNumber and excludes SPECI + HTTP 204 + chunks >6 ICAOs', async () => {
    expect(parseStrictFiniteNumber(null)).toBeNull();
    expect(parseStrictFiniteNumber('')).toBeNull();
    expect(parseStrictFiniteNumber('  ')).toBeNull();
    expect(parseStrictFiniteNumber(0)).toBe(0);
    expect(parseStrictFiniteNumber('-13.5')).toBe(-13.5);

    const calls: string[] = [];
    const mockFetch: typeof fetch = vi.fn(async (input: string | URL | Request) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      calls.push(url);
      if (calls.length === 2) {
        return new Response(null, { status: 204 });
      }
      return new Response(
        JSON.stringify([
          { icaoId: 'ZBAA', lat: 40.08, lon: 116.58, obsTime: 1_796_980_000, temp: -6, metarType: 'METAR', rawOb: 'METAR ZBAA ...' },
          { icaoId: 'ZBAA', lat: 40.08, lon: 116.58, obsTime: 1_796_983_600, temp: null, metarType: 'METAR', rawOb: 'METAR ZBAA ...' },
          { icaoId: 'ZBAA', lat: 40.08, lon: 116.58, obsTime: 1_796_984_000, temp: 2, metarType: 'SPECI', rawOb: 'SPECI ZBAA ...' },
        ]),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    });

    const map = await fetchMetarBatchChunked(
      ['ZBAA', 'EGLC', 'LEMD', 'KLGA', 'KORD', 'KMIA', 'RKSI'],
      mockFetch,
    );
    expect(calls).toHaveLength(2); // 7 ICAOs chunked into 6 + 1
    expect(map.get('ZBAA')).toHaveLength(1); // null temp & SPECI both dropped -> freezing -6°C preserved!
    expect(map.get('ZBAA')![0]!.tempC).toBe(-6);
  });

  it('extracts authoritative ICAO from aviationweather URL before parenthetical codes', () => {
    const meta = parseWeatherEventMeta({
      slug: 'highest-temperature-in-madrid-on-december-12-2026',
      title: 'Highest temperature in Madrid on December 12?',
      description: 'Reported in (CEST) at https://aviationweather.gov/data/metar/?ids=LEMD hourly.',
      markets: [{ groupItemTitle: '', question: 'Will the highest temperature in Madrid be 10°C on December 12?' }],
    });
    expect(meta?.icao).toBe('LEMD');
    expect(meta?.unit).toBe('C');
  });

  it('excludes SPECI from obsMax and uses exact Y = max(obsMax, T_rem) CDF across night-time Asian hours', () => {
    const obsMax = computeLocalDayObservedMax({
      targetDateIso: '2026-12-11',
      timezone: 'Asia/Shanghai',
      utcOffsetSeconds: 28800,
      unit: 'C',
      readings: [
        { icaoId: 'ZGGG', lat: 23.39, lon: 113.3, obsTimeSec: Date.UTC(2026, 11, 11, 6, 0, 0) / 1000, tempC: 16, metarType: 'METAR' },
        { icaoId: 'ZGGG', lat: 23.39, lon: 113.3, obsTimeSec: Date.UTC(2026, 11, 11, 6, 15, 0) / 1000, tempC: 19, metarType: 'SPECI' },
      ],
    });
    expect(obsMax).toBe(16);

    // At 21:00 Asia/Shanghai (13:00Z), remaining hours (21..23) are cooling to 11..12°C, NOT morning daily max 18°C
    const ens = buildEnsembleFromSeries(
      {
        timezone: 'Asia/Shanghai',
        utcOffsetSeconds: 28800,
        unit: 'C',
        dailyDates: ['2026-12-11'],
        dailyModelMaxes: [[18], [17.5], [18.5]],
        hourlyTimes: ['2026-12-11T14:00', '2026-12-11T21:00', '2026-12-11T22:00', '2026-12-11T23:00'],
        hourlyModelTemps: [
          [18, 12, 11.5, 11],
          [17.5, 11.8, 11.2, null],
          [18.5, 12.2, 11.6, 11.1],
        ],
      },
      '2026-12-11',
      Date.UTC(2026, 11, 11, 13, 0, 0),
    );
    expect(ens).not.toBeNull();
    expect(ens!.leadDays).toBe(0);
    expect(ens!.mean).toBeLessThan(13); // Remaining evening temps, not 18°C!

    // With obsMax=16 and remaining evening mean=12±0.5, bucket 16°C has ~99.9% probability (no false BUY NO!)
    const lockBucket = computeWeatherBucketProbability({
      bucket: { label: '16°C', unit: 'C', lower: 16, upper: 16 },
      mean: ens!.mean,
      sigma: ens!.sigma,
      obsMaxInUnit: 16,
    });
    expect(lockBucket.probYes).toBeGreaterThan(0.99);

    // Bucket <= 15°C is deterministically dead (0.0000)
    expect(
      computeWeatherBucketProbability({
        bucket: { label: '15°C or below', unit: 'C', lower: null, upper: 15 },
        mean: ens!.mean,
        sigma: ens!.sigma,
        obsMaxInUnit: 16,
      }),
    ).toEqual({ probYes: 0, edgeKind: 'DETERMINISTIC_METAR_FLOOR' });

    // Tenths boundary: obsMax=10.4 (<10.5) keeps 10°C alive; obsMax=10.5 (rounds to 11) eliminates 10°C
    const at104 = computeWeatherBucketProbability({
      bucket: { label: '10°C', unit: 'C', lower: 10, upper: 10 },
      mean: 11.0,
      sigma: 1.0,
      obsMaxInUnit: 10.4,
    });
    const at105 = computeWeatherBucketProbability({
      bucket: { label: '10°C', unit: 'C', lower: 10, upper: 10 },
      mean: 11.0,
      sigma: 1.0,
      obsMaxInUnit: 10.5,
    });
    expect(at104.probYes).toBeGreaterThan(0.2);
    expect(at105).toEqual({ probYes: 0, edgeKind: 'DETERMINISTIC_METAR_FLOOR' });
    expect(normalCdf(0)).toBeCloseTo(0.5, 6);
  });

  it('ranks DETERMINISTIC_METAR_FLOOR first and skips settled <0.015 / >0.985 ENSEMBLE_CDF tails', async () => {
    const report = await runWeatherMetarAlphaScan({
      minEdgeBps: 300,
      minLiquidityUsd: 500,
      nowMs: Date.UTC(2026, 11, 11, 13, 0, 0),
      eventsFetcher: async () => [
        {
          slug: 'highest-temperature-in-london-on-december-11-2026',
          title: 'Highest temperature in London on December 11?',
          active: true,
          closed: false,
          markets: [
            {
              conditionId: '0xdeadfloor',
              question: 'Will the highest temperature in London be 9°C or below on December 11?',
              description: 'Resolves via London City Airport (EGLC).',
              groupItemTitle: '9°C or below',
              outcomes: ['Yes', 'No'],
              outcomePrices: '["0.08", "0.92"]',
              liquidity: 3000,
              volume24hr: 10000,
            },
            {
              conditionId: '0xsettledtail',
              question: 'Will the highest temperature in London be 11°C on December 11?',
              description: 'Resolves via London City Airport (EGLC).',
              groupItemTitle: '11°C',
              outcomes: ['Yes', 'No'],
              outcomePrices: '["0.995", "0.005"]',
              liquidity: 4000,
              volume24hr: 12000,
            },
            {
              conditionId: '0xensbucket',
              question: 'Will the highest temperature in London be 12°C on December 11?',
              description: 'Resolves via London City Airport (EGLC).',
              groupItemTitle: '12°C',
              outcomes: ['Yes', 'No'],
              outcomePrices: '["0.15", "0.85"]',
              liquidity: 4000,
              volume24hr: 12000,
            },
          ],
        },
      ],
      metarFetcher: async () =>
        new Map([
          [
            'EGLC',
            [{ icaoId: 'EGLC', lat: 51.5, lon: 0.05, obsTimeSec: Date.UTC(2026, 11, 11, 12, 0, 0) / 1000, tempC: 10.8, metarType: 'METAR' }],
          ],
        ]),
      forecastFetcher: async () => ({
        targetDateIso: '2026-12-11',
        unit: 'C',
        timezone: 'Europe/London',
        utcOffsetSeconds: 0,
        modelValues: [11.6, 11.8, 12.0],
        mean: 11.8,
        sigma: 0.9,
        leadDays: 0,
      }),
    });

    expect(report.stationsMatched).toBe(1);
    expect(report.signals.map((s) => s.conditionId)).toEqual(['0xdeadfloor', '0xensbucket']);
    expect(report.signals[0]!.edgeKind).toBe('DETERMINISTIC_METAR_FLOOR');
    expect(report.signals[0]!.recommendedSide).toBe('NO');
    expect(formatWeatherOracleReport(report)).toContain('DETERMINISTIC_METAR_FLOOR');
  });
});
