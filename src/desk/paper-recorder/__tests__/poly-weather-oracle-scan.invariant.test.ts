/**
 * poly-weather-oracle-scan.invariant.test.ts — Invariant & Property Tests for the
 * alpha-scan orchestrator (poly-weather-oracle-scan.ts → runWeatherMetarAlphaScan).
 *
 * EVERGREEN-INVARIANT-POLY-WEATHER-ORACLE-SCAN: Hunt implicit invariants &
 * counterexamples. Complements the happy-path coverage in poly-weather-oracle.test.ts
 * and the per-submodule invariant suites (parse/metar/math/format/fetchers/ensemble);
 * this file locks the ORCHESTRATOR-level contracts: option clamping, report counting
 * semantics, fetcher delegation, the Open-Meteo series cache, the obsMax leadDays
 * gate, market gates, the scan-local parseOutcomePrices quirks, edge/side selection,
 * the extreme-settled guard, ranking, and purity. All expectations below were
 * empirically verified against the live implementation before being locked.
 *
 * Locks down (code loci in poly-weather-oracle-scan.ts):
 *  SC1  Option clamping & defaults: maxSignals = Math.max(1, Math.min(30, ?? 12)) —
 *       0/-5 clamp UP to 1, 100 clamps DOWN to 30, NaN -> slice(0,NaN) -> [] (0
 *       signals, documented quirk); minEdgeBps default 500 (171bps signal dropped);
 *       minLiquidityUsd default 500 (499.9 dropped, 500 kept); slice applied AFTER
 *       sort (maxSignals=2 keeps the two highest edges, drops the third).
 *  SC2  Report counting semantics: eventsScanned counts ALL events returned by
 *       eventsFetcher (unparseable garbage included); stationsMatched counts ICAOs
 *       with non-empty readings — added BEFORE the forecast check, so a station whose
 *       forecast is null/throws still counts; empty readings -> station NOT counted;
 *       timestamp = new Date(nowMs).toISOString().
 *  SC3  Fetcher delegation: metarFetcher called ONCE with [...new Set(icaos)] in
 *       first-occurrence order; forecastFetcher called with (anchor.lat, anchor.lon,
 *       meta.unit, meta.targetDateIso, nowMs) where anchor = readings[0].
 *  SC4  Series cache (only when no forecastFetcher): key `${lat.toFixed(4)}|
 *       ${lon.toFixed(4)}|${unit}` dedups Open-Meteo fetches — same station+unit ->
 *       1 fetch; unit split -> 2 fetches (celsius+fahrenheit); coordinates differing
 *       only beyond 4 decimals COLLIDE -> 1 fetch; forecastFetcher provided ->
 *       fetchImpl never called; HTTP 500 -> series null -> event skipped but station
 *       counted; daily-path ensemble mean=12 sigma=2.06 (hypot(1, 1.8) round2)
 *       modelCount=3.
 *  SC5  obsMax gate: obsMaxInUnit computed ONLY when forecast.leadDays === 0 (via
 *       computeLocalDayObservedMax with the FORECAST's timezone/offset); leadDays>=1
 *       -> signal.obsMaxInUnit === null even with same-day readings.
 *  SC6  Market gates: closed === true (strict) skipped, closed:false kept; !conditionId
 *       (empty string falsy) skipped; liquidity parseStrictFiniteNumber ?? 0 then
 *       < minLiquidityUsd skipped ('abc' -> 0 dropped, 499.9 dropped, 500.6 -> kept
 *       with Math.round -> 501); volume24hr '12345.6' -> Math.round -> 12346, missing
 *       -> 0; bucket.unit !== meta.unit skipped (cross-unit leakage blocked).
 *  SC7  parseOutcomePrices (scan-local, NOT exported): reversed outcomes ['No','Yes']
 *       maps yesIdx=1/noIdx=0; outcomes ['No'] only -> noIdx=0 -> noPrice=prices[0]
 *       (both prices read from index 0 — quirk); invalid outcomePrices JSON -> null
 *       (fail-closed) AS non-array JSON '"x"' -> prices [] -> yes null (fail-closed);
 *       single price [0.02] -> noPrice = 1 - yesPrice fallback (kept, YES 171);
 *       invalid NO price ('abc'/1/0) -> strict (0,1) gate -> market skipped.
 *  SC8  Edge & side selection: yesEdgeBps = round((probYes - yesPrice)*1e4),
 *       noEdgeBps = round((1 - probYes - noPrice)*1e4); tie -> YES (>=); edge <
 *       minEdgeBps strict drop (boundary 171/172 pair); extreme-settled guard
 *       entryPrice >= 0.985 || <= 0.015 dropped UNLESS edgeKind ===
 *       DETERMINISTIC_METAR_FLOOR && edgeBps >= 200 (FLOOR NO@0.015 kept @9850;
 *       CDF NO@0.015 / YES@0.01 / YES@0.985 dropped; CDF @0.016 / @0.984 kept;
 *       FLOOR NO@0.99 edge 100 dropped, FLOOR NO@0.98 edge exactly 200 kept).
 *  SC9  clobTokenIds: string -> JSON.parse (invalid -> undefined); must be length-2
 *       array of strings; trimmed; both non-empty -> set, else undefined; direct
 *       array accepted; whitespace-trimmed tokens accepted.
 *  SC10 Ranking: DETERMINISTIC_METAR_FLOOR first regardless of edge/liquidity, then
 *       edgeBps desc, then liquidityUsd desc; equal keys keep insertion order
 *       (stable sort).
 *  SC11 Signal field contract: question '' KEPT (?? not ||), question undefined ->
 *       `${city} ${bucketLabel}` fallback; marketYesPrice = round4 (0.123456 ->
 *       0.1235) while modelProbYes stays raw (0.0371); meta fields copied verbatim.
 *  SC12 Purity & determinism: frozen inputs never mutated/thrown; byte-identical
 *       repeats of the whole report; shared fixtures deep-equal a pristine copy
 *       after both runs (cross-run state check).
 *  SC13 Barrel parity: poly-weather-oracle.ts re-export is the SAME function
 *       instance the live CLI chain imports (pins the wiring).
 */

import { describe, it, expect } from 'vitest';
import { runWeatherMetarAlphaScan } from '../poly-weather-oracle-scan';
import { runWeatherMetarAlphaScan as barrelScan } from '../poly-weather-oracle';
import type {
  MetarStationReading,
  WeatherEnsembleForecast,
  WeatherGammaEvent,
  WeatherOracleScanReport,
} from '../poly-weather-oracle-types';

// ---------------------------------------------------------------------------
// Fixtures — all numeric expectations below were empirically verified against
// the live implementation (probe runs) before being locked.
// ---------------------------------------------------------------------------

/** 2026-12-10T12:00Z — two days before the target date (leadDays=2 on daily path). */
const NOW_MS = Date.UTC(2026, 11, 10, 12);
const TARGET = '2026-12-12';

/** Parses to: city 'New York City', icao KJFK, targetDateIso 2026-12-12, unit C. */
function mkEvent(markets: unknown[], over: Record<string, unknown> = {}): WeatherGammaEvent {
  return {
    id: 'evt-1',
    title: 'Highest temperature in New York City on December 12?',
    slug: 'highest-temperature-in-nyc-on-december-12-2026',
    endDate: '2026-12-12T12:00:00Z',
    description: 'Station (KJFK)',
    markets,
    ...over,
  } as unknown as WeatherGammaEvent;
}

const READING: MetarStationReading = {
  icaoId: 'KJFK',
  lat: 40.64,
  lon: -73.78,
  obsTimeSec: Date.UTC(2026, 11, 10, 14) / 1000,
  tempC: 12,
};

function mkForecast(leadDays: number, mean = 12, sigma = 1.4): WeatherEnsembleForecast {
  return {
    targetDateIso: TARGET,
    unit: 'C',
    timezone: 'America/New_York',
    utcOffsetSeconds: -5 * 3600,
    modelValues: [mean],
    mean,
    sigma,
    leadDays,
  };
}

/**
 * Default passing market: bucket '15°C or higher' (unit C), outcomes Yes/No,
 * prices [0.02, 0.98]. With forecast mean=12 sigma=1.4 leadDays>=1 (pure CDF,
 * obsMax null): probYes = 0.0371 -> yesEdge = round((0.0371-0.02)*1e4) = 171,
 * noEdge = -171 -> recommendedSide YES, edgeBps 171.
 */
function mkt(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    conditionId: '0xc',
    question: 'q?',
    groupItemTitle: '15°C or higher',
    outcomes: ['Yes', 'No'],
    outcomePrices: '[0.02, 0.98]',
    liquidity: 5000,
    volume24hr: 12000,
    ...over,
  };
}

/** Standard scan wiring: 1 KJFK event + injected forecast. */
async function runScan(
  markets: unknown[],
  opts: {
    forecast?: WeatherEnsembleForecast | null | (() => never);
    metar?: Map<string, MetarStationReading[]>;
    events?: WeatherGammaEvent[];
    nowMs?: number;
    minEdgeBps?: number;
    minLiquidityUsd?: number;
    maxSignals?: number;
    fetchImpl?: typeof fetch;
  } = {},
): Promise<WeatherOracleScanReport> {
  const forecast = opts.forecast === undefined ? mkForecast(1) : opts.forecast;
  return runWeatherMetarAlphaScan({
    eventsFetcher: async () => opts.events ?? [mkEvent(markets)],
    metarFetcher: async () => opts.metar ?? new Map([['KJFK', [READING]]]),
    forecastFetcher: forecast === null
      ? async () => null
      : typeof forecast === 'function'
        ? (forecast as () => never)
        : async () => forecast,
    nowMs: opts.nowMs ?? NOW_MS,
    ...(opts.minEdgeBps !== undefined ? { minEdgeBps: opts.minEdgeBps } : {}),
    ...(opts.minLiquidityUsd !== undefined ? { minLiquidityUsd: opts.minLiquidityUsd } : {}),
    ...(opts.maxSignals !== undefined ? { maxSignals: opts.maxSignals } : {}),
    ...(opts.fetchImpl !== undefined ? { fetchImpl: opts.fetchImpl } : {}),
  });
}

/** Open-Meteo daily-path payload: models [13,12,11] -> mean 12, spread 1, leadDays=2 baseErr 1.8 -> sigma round2(hypot(1,1.8)) = 2.06. */
const OM_PAYLOAD = {
  timezone: 'America/New_York',
  utc_offset_seconds: -18000,
  daily: {
    time: [TARGET],
    temperature_2m_max_gfs_seamless: [13],
    temperature_2m_max_ecmwf_ifs025: [12],
    temperature_2m_max_icon_seamless: [11],
  },
  hourly: {
    time: [],
    temperature_2m_gfs_seamless: [],
    temperature_2m_ecmwf_ifs025: [],
    temperature_2m_icon_seamless: [],
  },
};

function mkOmFetch(state: { calls: number; urls: string[]; ok?: boolean }): typeof fetch {
  return (async (url: unknown) => {
    const u = String(url);
    if (u.includes('open-meteo')) {
      state.calls++;
      state.urls.push(u);
      if (state.ok === false) return { ok: false, status: 500, json: async () => ({}) } as unknown as Response;
      return { ok: true, status: 200, json: async () => OM_PAYLOAD } as unknown as Response;
    }
    throw new Error(`unexpected url ${u}`);
  }) as unknown as typeof fetch;
}

describe('SC1 option clamping & defaults', () => {
  it('SC1a clamps maxSignals 0 and -5 UP to 1 (35 gate-passing markets -> exactly 1 signal)', async () => {
    const markets = Array.from({ length: 35 }, (_, i) => mkt({ conditionId: `c${i}` }));
    for (const maxSignals of [0, -5]) {
      const report = await runScan(markets, { maxSignals, minEdgeBps: 100 });
      expect(report.signals).toHaveLength(1);
    }
  });

  it('SC1b clamps maxSignals 100 DOWN to 30 (35 gate-passing markets -> exactly 30 signals)', async () => {
    const markets = Array.from({ length: 35 }, (_, i) => mkt({ conditionId: `c${i}` }));
    const report = await runScan(markets, { maxSignals: 100, minEdgeBps: 100 });
    expect(report.signals).toHaveLength(30);
  });

  it('SC1c maxSignals NaN -> slice(0, NaN) -> [] (documented quirk, never throws)', async () => {
    const report = await runScan([mkt()], { maxSignals: NaN });
    expect(report.signals).toHaveLength(0);
  });

  it('SC1d default minEdgeBps=500 drops a 171bps signal but keeps a 6629bps signal', async () => {
    // 171bps edge (default market) -> dropped by the 500 default
    const dropped = await runScan([mkt()]);
    expect(dropped.signals).toHaveLength(0);
    // 6629bps edge: reversed outcomes ['No','Yes'] prices [0.3,0.7] -> yes=0.7,
    // noEdge = round((1 - 0.0371 - 0.3)*1e4) = 6629 -> kept under the 500 default
    const kept = await runScan([mkt({ outcomes: ['No', 'Yes'], outcomePrices: '[0.3, 0.7]' })]);
    expect(kept.signals).toHaveLength(1);
    expect(kept.signals[0]!.edgeBps).toBe(6629);
    expect(kept.signals[0]!.recommendedSide).toBe('NO');
  });

  it('SC1e default minLiquidityUsd=500: 499.9 dropped, 500 kept; signal liquidityUsd = Math.round', async () => {
    const report = await runScan([
      mkt({ conditionId: 'low', liquidity: 499.9 }),
      mkt({ conditionId: 'exact', liquidity: 500 }),
      mkt({ conditionId: 'round', liquidity: 500.6 }),
    ], { minEdgeBps: 100 });
    // equal 171bps edges -> liquidityUsd desc tie-break ranks round(501) before exact(500)
    expect(report.signals.map((s) => s.conditionId)).toEqual(['round', 'exact']);
    expect(report.signals.map((s) => s.liquidityUsd)).toEqual([501, 500]);
  });

  it('SC1f maxSignals slice is applied AFTER sort (3 gate-passing markets, cap 2 -> top-2 edges)', async () => {
    // edges: high=211 ([0.016,..]), mid=171 ([0.02,..]), low=121 ([0.025,..])
    const markets = [
      mkt({ conditionId: 'mid', outcomePrices: '[0.02, 0.98]' }),
      mkt({ conditionId: 'high', outcomePrices: '[0.016, 0.984]' }),
      mkt({ conditionId: 'low', outcomePrices: '[0.025, 0.975]' }),
    ];
    const capped = await runScan(markets, { maxSignals: 2, minEdgeBps: 100 });
    expect(capped.signals.map((s) => `${s.conditionId}:${s.edgeBps}`)).toEqual(['high:211', 'mid:171']);
    const uncapped = await runScan(markets, { minEdgeBps: 100 });
    expect(uncapped.signals.map((s) => `${s.conditionId}:${s.edgeBps}`)).toEqual(['high:211', 'mid:171', 'low:121']);
  });
});

describe('SC2 report counting semantics', () => {
  it('SC2a eventsScanned counts ALL events incl. unparseable garbage; stationsMatched=1', async () => {
    const report = await runScan([mkt()], {
      events: [mkEvent([mkt()]), { id: 'garbage', title: '' } as unknown as WeatherGammaEvent],
    });
    expect(report.eventsScanned).toBe(2);
    expect(report.stationsMatched).toBe(1);
  });

  it('SC2b station with readings but NULL forecast still counts in stationsMatched', async () => {
    const report = await runScan([mkt()], { forecast: null });
    expect(report.eventsScanned).toBe(1);
    expect(report.stationsMatched).toBe(1);
    expect(report.signals).toHaveLength(0);
  });

  it('SC2c forecastFetcher throwing is caught -> station counted, 0 signals, no crash', async () => {
    const report = await runScan([mkt()], { forecast: (() => { throw new Error('boom'); }) as never });
    expect(report.stationsMatched).toBe(1);
    expect(report.signals).toHaveLength(0);
  });

  it('SC2d empty readings -> station NOT counted (guard fires before matchedIcaos.add)', async () => {
    const report = await runScan([mkt()], { metar: new Map([['KJFK', []]]) });
    expect(report.stationsMatched).toBe(0);
    expect(report.signals).toHaveLength(0);
  });

  it('SC2e timestamp is exactly new Date(nowMs).toISOString()', async () => {
    const report = await runScan([mkt()], { nowMs: NOW_MS });
    expect(report.timestamp).toBe(new Date(NOW_MS).toISOString());
    expect(report.timestamp).toBe('2026-12-10T12:00:00.000Z');
  });
});

describe('SC3 fetcher delegation', () => {
  it('SC3a metarFetcher called ONCE with deduped icaos in first-occurrence order', async () => {
    const seen: string[][] = [];
    await runWeatherMetarAlphaScan({
      eventsFetcher: async () => [
        mkEvent([mkt()]),
        mkEvent([mkt()], { id: 'e2' }),
        mkEvent([mkt({ conditionId: 'chi' })], {
          id: 'e3',
          title: 'Highest temperature in Chicago on December 12?',
          slug: 'highest-temperature-in-chicago-on-december-12-2026',
          description: 'Station (KORD)',
        }),
      ],
      metarFetcher: async (icaos) => {
        seen.push([...icaos]);
        return new Map([['KJFK', [READING]]]);
      },
      forecastFetcher: async () => mkForecast(1),
      nowMs: NOW_MS,
    });
    expect(seen).toHaveLength(1);
    expect(seen[0]).toEqual(['KJFK', 'KORD']);
  });

  it('SC3b forecastFetcher receives (anchor.lat, anchor.lon, meta.unit, meta.targetDateIso, nowMs) with anchor = readings[0]', async () => {
    const args: unknown[] = [];
    const anchorReading: MetarStationReading = { ...READING, lat: 41.1111, lon: -88.2222 };
    const laterReading: MetarStationReading = { ...READING, lat: 42.5, lon: -89.5, obsTimeSec: Date.UTC(2026, 11, 11, 14) / 1000 };
    await runWeatherMetarAlphaScan({
      eventsFetcher: async () => [mkEvent([mkt()])],
      metarFetcher: async () => new Map([['KJFK', [anchorReading, laterReading]]]),
      forecastFetcher: async (...a) => {
        args.push(...a);
        return mkForecast(1);
      },
      nowMs: NOW_MS,
    });
    expect(args).toEqual([41.1111, -88.2222, 'C', TARGET, NOW_MS]);
  });
});

describe('SC4 Open-Meteo series cache (no forecastFetcher)', () => {
  it('SC4a dedups by coordinate+unit: 2 events, same station -> exactly 1 fetch, both signals', async () => {
    const state = { calls: 0, urls: [] as string[] };
    const report = await runWeatherMetarAlphaScan({
      eventsFetcher: async () => [mkEvent([mkt({ conditionId: 'nyc' })]), mkEvent([mkt({ conditionId: 'nyc2' })], { id: 'e2' })],
      metarFetcher: async () => new Map([['KJFK', [READING]]]),
      fetchImpl: mkOmFetch(state),
      nowMs: NOW_MS,
      minEdgeBps: 100,
    });
    expect(state.calls).toBe(1);
    expect(report.signals.map((s) => s.conditionId)).toEqual(['nyc', 'nyc2']);
  });

  it('SC4b unit split: same station, C event + F event -> 2 fetches (celsius + fahrenheit URLs)', async () => {
    const state = { calls: 0, urls: [] as string[] };
    const report = await runWeatherMetarAlphaScan({
      eventsFetcher: async () => [
        mkEvent([mkt({ conditionId: 'c' })]),
        mkEvent([mkt({ conditionId: 'f', groupItemTitle: '60°F or higher' })], { id: 'e2' }),
      ],
      metarFetcher: async () => new Map([['KJFK', [READING]]]),
      fetchImpl: mkOmFetch(state),
      nowMs: NOW_MS,
      minEdgeBps: 100,
    });
    expect(state.calls).toBe(2);
    expect(state.urls.map((u) => u.match(/temperature_unit=(\w+)/)?.[1]).sort()).toEqual(['celsius', 'fahrenheit']);
    expect(report.signals.map((s) => `${s.conditionId}:${s.unit}`).sort()).toEqual(['c:C', 'f:F']);
  });

  it('SC4c coordinates differing only beyond 4 decimals COLLIDE into one cache key -> 1 fetch', async () => {
    const state = { calls: 0, urls: [] as string[] };
    const report = await runWeatherMetarAlphaScan({
      eventsFetcher: async () => [
        mkEvent([mkt({ conditionId: 'a' })]),
        mkEvent([mkt({ conditionId: 'b' })], {
          id: 'e2',
          title: 'Highest temperature in Boston on December 12?',
          slug: 'highest-temperature-in-boston-on-december-12-2026',
          description: 'Station (KBOS)',
        }),
      ],
      metarFetcher: async () => new Map([
        ['KJFK', [{ ...READING, lat: 40.64001, lon: -73.78001 }]],
        ['KBOS', [{ icaoId: 'KBOS', lat: 40.64004, lon: -73.78004, obsTimeSec: Date.UTC(2026, 11, 10, 14) / 1000, tempC: 10 }]],
      ]),
      fetchImpl: mkOmFetch(state),
      nowMs: NOW_MS,
      minEdgeBps: 100,
    });
    expect(state.calls).toBe(1);
    expect(report.signals.map((s) => s.conditionId).sort()).toEqual(['a', 'b']);
  });

  it('SC4d forecastFetcher provided -> series-cache block skipped entirely (fetchImpl never called)', async () => {
    const throwingFetch = (async () => {
      throw new Error('network must not be used when forecastFetcher is set');
    }) as unknown as typeof fetch;
    const report = await runScan([mkt()], { fetchImpl: throwingFetch, minEdgeBps: 100 });
    expect(report.signals).toHaveLength(1);
  });

  it('SC4e Open-Meteo HTTP 500 -> series null -> event skipped, station still counted', async () => {
    const state = { calls: 0, urls: [] as string[], ok: false };
    const report = await runWeatherMetarAlphaScan({
      eventsFetcher: async () => [mkEvent([mkt()])],
      metarFetcher: async () => new Map([['KJFK', [READING]]]),
      fetchImpl: mkOmFetch(state),
      nowMs: NOW_MS,
      minEdgeBps: 100,
    });
    expect(state.calls).toBe(1);
    expect(report.stationsMatched).toBe(1);
    expect(report.signals).toHaveLength(0);
  });

  it('SC4f daily-path ensemble contract: mean=12, sigma=2.06, modelCount=3, obsMaxInUnit=null (leadDays=2)', async () => {
    const state = { calls: 0, urls: [] as string[] };
    const report = await runWeatherMetarAlphaScan({
      eventsFetcher: async () => [mkEvent([mkt()])],
      metarFetcher: async () => new Map([['KJFK', [READING]]]),
      fetchImpl: mkOmFetch(state),
      nowMs: NOW_MS,
      minEdgeBps: 100,
    });
    expect(report.signals).toHaveLength(1);
    const s = report.signals[0]!;
    expect(s.ensembleMean).toBe(12);
    // spread([13,12,11]) = 1 (sample variance / (n-1)); leadDays=2 -> baseErrC 1.8;
    // sigma = round2(hypot(1, 1.8)) = round2(2.0591...) = 2.06
    expect(s.ensembleSigma).toBe(2.06);
    expect(s.modelCount).toBe(3);
    expect(s.obsMaxInUnit).toBeNull();
  });
});

describe('SC5 obsMax leadDays gate', () => {
  it('SC5a leadDays=0 -> obsMaxInUnit computed from same-day readings via forecast tz/offset', async () => {
    // reading at 2026-12-12T14:00Z = 09:00 EST -> local date === target -> obsMax 12
    const sameDayReading: MetarStationReading = {
      ...READING,
      tempC: 12,
      obsTimeSec: Date.UTC(2026, 11, 12, 14) / 1000,
    };
    const report = await runScan([mkt({ groupItemTitle: '5°C or below', outcomePrices: '[0.985, 0.015]' })], {
      forecast: mkForecast(0),
      metar: new Map([['KJFK', [sameDayReading]]]),
      nowMs: Date.UTC(2026, 11, 12, 12),
      minEdgeBps: 100,
    });
    expect(report.signals).toHaveLength(1);
    expect(report.signals[0]!.obsMaxInUnit).toBe(12);
    expect(report.signals[0]!.edgeKind).toBe('DETERMINISTIC_METAR_FLOOR');
  });

  it('SC5b leadDays>=1 -> obsMaxInUnit null even when readings share the target local date', async () => {
    const sameDayReading: MetarStationReading = {
      ...READING,
      obsTimeSec: Date.UTC(2026, 11, 12, 14) / 1000,
    };
    const report = await runScan([mkt()], {
      forecast: mkForecast(1),
      metar: new Map([['KJFK', [sameDayReading]]]),
      nowMs: Date.UTC(2026, 11, 10, 12),
      minEdgeBps: 100,
    });
    expect(report.signals).toHaveLength(1);
    expect(report.signals[0]!.obsMaxInUnit).toBeNull();
    expect(report.signals[0]!.edgeKind).toBe('ENSEMBLE_CDF');
  });
});

describe('SC6 market gates', () => {
  it('SC6a closed === true (strict) skipped; closed: false kept', async () => {
    const report = await runScan([
      mkt({ conditionId: 'closed', closed: true }),
      mkt({ conditionId: 'open', closed: false }),
      mkt({ conditionId: 'undefined-closed' }),
    ], { minEdgeBps: 100 });
    expect(report.signals.map((s) => s.conditionId)).toEqual(['open', 'undefined-closed']);
  });

  it('SC6b empty-string conditionId is falsy -> skipped', async () => {
    const report = await runScan([mkt({ conditionId: '' }), mkt({ conditionId: '0xok' })], { minEdgeBps: 100 });
    expect(report.signals.map((s) => s.conditionId)).toEqual(['0xok']);
  });

  it('SC6c non-numeric liquidity -> ?? 0 -> dropped by the gate', async () => {
    const report = await runScan([
      mkt({ conditionId: 'nan-liq', liquidity: 'abc' }),
      mkt({ conditionId: 'null-liq', liquidity: null }),
      mkt({ conditionId: 'ok', liquidity: 500 }),
    ], { minEdgeBps: 100 });
    expect(report.signals.map((s) => s.conditionId)).toEqual(['ok']);
  });

  it('SC6d volume24hr: numeric string rounded, missing -> 0', async () => {
    const report = await runScan([
      mkt({ conditionId: 'vol-str', volume24hr: '12345.6' }),
      mkt({ conditionId: 'vol-none', volume24hr: undefined }),
    ], { minEdgeBps: 100 });
    const byId = new Map(report.signals.map((s) => [s.conditionId, s]));
    expect(byId.get('vol-str')!.volume24hr).toBe(12346);
    expect(byId.get('vol-none')!.volume24hr).toBe(0);
  });

  it('SC6e bucket unit mismatch vs meta.unit -> skipped (cross-unit leakage blocked)', async () => {
    // meta.unit = the FIRST parseable market's bucket unit ('15°C or higher' -> C);
    // a 60°F market in the SAME event parses to unit F -> bucket.unit !== meta.unit -> dropped
    const report = await runScan([
      mkt({ conditionId: 'c-market' }),
      mkt({ conditionId: 'f-market', groupItemTitle: '60°F or higher' }),
    ], { minEdgeBps: 100 });
    expect(report.signals.map((s) => s.conditionId)).toEqual(['c-market']);
  });
});

describe('SC7 parseOutcomePrices (scan-local quirks)', () => {
  it('SC7a reversed outcomes ["No","Yes"] maps yesIdx=1/noIdx=0: prices [0.3,0.7] -> yes=0.7, NO edge 6629', async () => {
    const report = await runScan([mkt({ outcomes: ['No', 'Yes'], outcomePrices: '[0.3, 0.7]' })], { minEdgeBps: 100 });
    expect(report.signals).toHaveLength(1);
    const s = report.signals[0]!;
    expect(s.marketYesPrice).toBe(0.7);
    expect(s.recommendedSide).toBe('NO');
    // noEdge = round((1 - 0.0371 - 0.3)*1e4) = 6629; yesEdge = -6629 -> NO wins
    expect(s.edgeBps).toBe(6629);
  });

  it('SC7b outcomes ["No"] only -> noIdx=0 -> noPrice reads prices[0] (both prices from index 0 quirk)', async () => {
    // prices [0.02, 0.98]: yesPrice=prices[0]=0.02, noPrice=prices[noIdx=0]=0.02
    // noEdge = round((1 - 0.0371 - 0.02)*1e4) = 9429 -> NO recommended
    const report = await runScan([mkt({ outcomes: ['No'], outcomePrices: '[0.02, 0.98]' })], { minEdgeBps: 100 });
    expect(report.signals).toHaveLength(1);
    const s = report.signals[0]!;
    expect(s.recommendedSide).toBe('NO');
    expect(s.edgeBps).toBe(9429);
    expect(s.marketYesPrice).toBe(0.02);
  });

  it('SC7c invalid outcomePrices JSON -> fail-closed null -> market skipped', async () => {
    const report = await runScan([mkt({ outcomePrices: '[0.02,' })]);
    expect(report.signals).toHaveLength(0);
  });

  it('SC7d non-array JSON outcomePrices ("x") -> prices [] -> yes null -> skipped', async () => {
    const report = await runScan([mkt({ outcomePrices: '"x"' })]);
    expect(report.signals).toHaveLength(0);
  });

  it('SC7e single price [0.02] -> noPrice = 1 - yesPrice fallback -> YES 171 kept', async () => {
    const report = await runScan([mkt({ outcomePrices: '[0.02]' })], { minEdgeBps: 100 });
    expect(report.signals).toHaveLength(1);
    const s = report.signals[0]!;
    expect(s.recommendedSide).toBe('YES');
    expect(s.edgeBps).toBe(171);
  });

  it('SC7f invalid NO price ("abc" / 1 / 0) -> strict (0,1) gate -> market skipped', async () => {
    const report = await runScan([
      mkt({ conditionId: 'bad-str', outcomePrices: '[0.02, "abc"]' }),
      mkt({ conditionId: 'one', outcomePrices: '[0.02, 1]' }),
      mkt({ conditionId: 'zero', outcomePrices: '[0.02, 0]' }),
    ]);
    expect(report.signals).toHaveLength(0);
  });
});

describe('SC8 edge, side selection & extreme-settled guard', () => {
  it('SC8a edge boundary: minEdgeBps=171 keeps the 171bps signal, 172 drops it (strict <)', async () => {
    const kept = await runScan([mkt()], { minEdgeBps: 171 });
    expect(kept.signals).toHaveLength(1);
    expect(kept.signals[0]!.edgeBps).toBe(171);
    expect(kept.signals[0]!.recommendedSide).toBe('YES');
    const dropped = await runScan([mkt()], { minEdgeBps: 172 });
    expect(dropped.signals).toHaveLength(0);
  });

  it('SC8b tie yesEdge === noEdge -> YES recommended (>=)', async () => {
    // mean=11.5 -> bucket '12°C or higher' lo=11.5=mean -> probYes=0.5 exactly;
    // prices [0.4, 0.4] -> yesEdge = noEdge = round((0.5-0.4)*1e4) = 1000 -> tie -> YES.
    // NOTE: 0.5 is exact only because round4 absorbs the A&S normalCdf(0)=0.49999999947
    // approximation error — if normalCdf ever changes, the math suite owns that contract,
    // not this fixture.
    const report = await runScan(
      [mkt({ groupItemTitle: '12°C or higher', outcomePrices: '[0.4, 0.4]' })],
      { forecast: mkForecast(1, 11.5), minEdgeBps: 100 },
    );
    expect(report.signals).toHaveLength(1);
    expect(report.signals[0]!.modelProbYes).toBe(0.5);
    expect(report.signals[0]!.recommendedSide).toBe('YES');
    expect(report.signals[0]!.edgeBps).toBe(1000);
  });

  it('SC8c extreme NO entry: 0.015 dropped (CDF), 0.016 kept', async () => {
    const dropped = await runScan([mkt({ outcomePrices: '[0.985, 0.015]' })], { minEdgeBps: 100 });
    expect(dropped.signals).toHaveLength(0);
    const kept = await runScan([mkt({ outcomePrices: '[0.984, 0.016]' })], { minEdgeBps: 100 });
    expect(kept.signals).toHaveLength(1);
    expect(kept.signals[0]!.recommendedSide).toBe('NO');
    // noEdge = round((1 - 0.0371 - 0.016)*1e4) = 9469
    expect(kept.signals[0]!.edgeBps).toBe(9469);
  });

  it('SC8d extreme YES entry: 0.01 dropped (CDF), 0.016 kept', async () => {
    const dropped = await runScan([mkt({ outcomePrices: '[0.01, 0.99]' })], { minEdgeBps: 100 });
    expect(dropped.signals).toHaveLength(0);
    const kept = await runScan([mkt({ outcomePrices: '[0.016, 0.984]' })], { minEdgeBps: 100 });
    expect(kept.signals).toHaveLength(1);
    expect(kept.signals[0]!.recommendedSide).toBe('YES');
    // yesEdge = round((0.0371 - 0.016)*1e4) = 211
    expect(kept.signals[0]!.edgeBps).toBe(211);
  });

  it('SC8e extreme YES entry high side: 0.985 dropped (CDF), 0.984 kept', async () => {
    // mean=-12, bucket '5°C or below' -> hi=5.5, cdf((5.5+12)/1.4)=cdf(12.5)=1 -> probYes clamped 0.999
    const dropped = await runScan(
      [mkt({ groupItemTitle: '5°C or below', outcomePrices: '[0.985, 0.015]' })],
      { forecast: mkForecast(1, -12), minEdgeBps: 100 },
    );
    expect(dropped.signals).toHaveLength(0);
    const kept = await runScan(
      [mkt({ groupItemTitle: '5°C or below', outcomePrices: '[0.984, 0.016]' })],
      { forecast: mkForecast(1, -12), minEdgeBps: 100 },
    );
    expect(kept.signals).toHaveLength(1);
    expect(kept.signals[0]!.modelProbYes).toBe(0.999);
    expect(kept.signals[0]!.recommendedSide).toBe('YES');
    // yesEdge = round((0.999 - 0.984)*1e4) = 150
    expect(kept.signals[0]!.edgeBps).toBe(150);
  });

  it('SC8f DETERMINISTIC_METAR_FLOOR + extreme NO@0.015 -> KEPT via the >=200bps bypass', async () => {
    // leadDays=0, same-day reading tempC=12 -> obsMax 12 > bucket upper 5 -> FLOOR probYes=0;
    // noEdge = round((1 - 0 - 0.015)*1e4) = 9850 >= 200 -> extreme-settled guard bypassed
    const sameDayReading: MetarStationReading = {
      ...READING,
      obsTimeSec: Date.UTC(2026, 11, 12, 14) / 1000,
    };
    const report = await runScan(
      [mkt({ groupItemTitle: '5°C or below', outcomePrices: '[0.985, 0.015]' })],
      {
        forecast: mkForecast(0),
        metar: new Map([['KJFK', [sameDayReading]]]),
        nowMs: Date.UTC(2026, 11, 12, 12),
        minEdgeBps: 100,
      },
    );
    expect(report.signals).toHaveLength(1);
    const s = report.signals[0]!;
    expect(s.edgeKind).toBe('DETERMINISTIC_METAR_FLOOR');
    expect(s.recommendedSide).toBe('NO');
    expect(s.edgeBps).toBe(9850);
    expect(s.obsMaxInUnit).toBe(12);
  });

  it('SC8g FLOOR bypass pins the >=200bps boundary: NO@0.99 (edge 100) dropped, NO@0.98 (edge exactly 200) kept', async () => {
    // FLOOR forces probYes=0 -> NO is always recommended; noEdge = round((1 - noPrice)*1e4).
    // NO@0.99 -> edge 100 < 200 -> bypass FAILS -> extreme (0.99 >= 0.985) -> dropped.
    const sameDayReading: MetarStationReading = {
      ...READING,
      obsTimeSec: Date.UTC(2026, 11, 12, 14) / 1000,
    };
    const scanOpts = {
      forecast: mkForecast(0),
      metar: new Map([['KJFK', [sameDayReading]]]),
      nowMs: Date.UTC(2026, 11, 12, 12),
      minEdgeBps: 100,
    };
    const dropped = await runScan(
      [mkt({ conditionId: 'floor-low-edge', groupItemTitle: '5°C or below', outcomePrices: '[0.01, 0.99]' })],
      scanOpts,
    );
    expect(dropped.signals).toHaveLength(0);
    // NO@0.98 -> edge exactly 200 >= 200 -> bypass SUCCEEDS -> extreme entry kept.
    const kept = await runScan(
      [mkt({ conditionId: 'floor-edge-200', groupItemTitle: '5°C or below', outcomePrices: '[0.02, 0.98]' })],
      scanOpts,
    );
    expect(kept.signals).toHaveLength(1);
    const s = kept.signals[0]!;
    expect(s.edgeKind).toBe('DETERMINISTIC_METAR_FLOOR');
    expect(s.recommendedSide).toBe('NO');
    expect(s.edgeBps).toBe(200);
    expect(s.obsMaxInUnit).toBe(12);
  });
});

describe('SC9 clobTokenIds parsing', () => {
  it('SC9a JSON-string tokens parsed and trimmed; direct array accepted', async () => {
    const report = await runScan([
      mkt({ conditionId: 'tok-str', clobTokenIds: '["tokY","tokN"]' }),
      mkt({ conditionId: 'tok-space', clobTokenIds: '[" tokY "," tokN "]' }),
      mkt({ conditionId: 'tok-arr', clobTokenIds: ['arrY', 'arrN'] }),
    ], { minEdgeBps: 100 });
    const byId = new Map(report.signals.map((s) => [s.conditionId, s]));
    expect(byId.get('tok-str')!.yesTokenId).toBe('tokY');
    expect(byId.get('tok-str')!.noTokenId).toBe('tokN');
    expect(byId.get('tok-space')!.yesTokenId).toBe('tokY');
    expect(byId.get('tok-space')!.noTokenId).toBe('tokN');
    expect(byId.get('tok-arr')!.yesTokenId).toBe('arrY');
    expect(byId.get('tok-arr')!.noTokenId).toBe('arrN');
  });

  it('SC9b invalid JSON / wrong length / empty-after-trim -> both token ids undefined', async () => {
    const report = await runScan([
      mkt({ conditionId: 'tok-bad', clobTokenIds: 'notjson' }),
      mkt({ conditionId: 'tok-one', clobTokenIds: '["only"]' }),
      mkt({ conditionId: 'tok-empty', clobTokenIds: '["",""]' }),
      mkt({ conditionId: 'tok-missing' }),
    ], { minEdgeBps: 100 });
    expect(report.signals).toHaveLength(4);
    for (const s of report.signals) {
      expect(s.yesTokenId).toBeUndefined();
      expect(s.noTokenId).toBeUndefined();
    }
  });
});

describe('SC10 ranking', () => {
  it('SC10a FLOOR first regardless of edge/liquidity, then edgeBps desc, then liquidityUsd desc; equal keys stable', async () => {
    // floor market: '5°C or below' [0.99, 0.01] liq 1000 -> FLOOR probYes=0, noEdge=9900,
    // entry 0.01 extreme -> kept via bypass. CDF markets: 211 (liq 9000) x2, 171 (liq 5000).
    const sameDayReading: MetarStationReading = {
      ...READING,
      obsTimeSec: Date.UTC(2026, 11, 12, 14) / 1000,
    };
    const report = await runScan(
      [
        mkt({ conditionId: 'cdf-mid-edge', outcomePrices: '[0.02, 0.98]', liquidity: 5000 }),
        mkt({ conditionId: 'cdf-high-edge', outcomePrices: '[0.016, 0.984]', liquidity: 9000 }),
        mkt({ conditionId: 'floor', groupItemTitle: '5°C or below', outcomePrices: '[0.99, 0.01]', liquidity: 1000 }),
        mkt({ conditionId: 'cdf-high-edge-same-liq', outcomePrices: '[0.016, 0.984]', liquidity: 9000 }),
      ],
      {
        forecast: mkForecast(0),
        metar: new Map([['KJFK', [sameDayReading]]]),
        nowMs: Date.UTC(2026, 11, 12, 12),
        minEdgeBps: 100,
      },
    );
    expect(report.signals.map((s) => `${s.conditionId}|${s.edgeKind}|${s.edgeBps}|${s.liquidityUsd}`)).toEqual([
      'floor|DETERMINISTIC_METAR_FLOOR|9900|1000',
      'cdf-high-edge|ENSEMBLE_CDF|211|9000',
      'cdf-high-edge-same-liq|ENSEMBLE_CDF|211|9000',
      'cdf-mid-edge|ENSEMBLE_CDF|171|5000',
    ]);
  });

  it('SC10b equal edgeBps -> higher liquidityUsd ranks first', async () => {
    const report = await runScan([
      mkt({ conditionId: 'liq-low', outcomePrices: '[0.016, 0.984]', liquidity: 5000 }),
      mkt({ conditionId: 'liq-high', outcomePrices: '[0.016, 0.984]', liquidity: 9000 }),
    ], { minEdgeBps: 100 });
    expect(report.signals.map((s) => s.conditionId)).toEqual(['liq-high', 'liq-low']);
  });
});

describe('SC11 signal field contract', () => {
  it('SC11a question "" is KEPT (?? not ||); question undefined -> `${city} ${bucketLabel}` fallback', async () => {
    const report = await runScan([
      mkt({ conditionId: 'q-empty', question: '' }),
      mkt({ conditionId: 'q-none', question: undefined }),
    ], { minEdgeBps: 100 });
    const byId = new Map(report.signals.map((s) => [s.conditionId, s]));
    expect(byId.get('q-empty')!.question).toBe('');
    expect(byId.get('q-none')!.question).toBe('New York City 15°C or higher');
  });

  it('SC11b marketYesPrice = round4 while modelProbYes stays raw; meta fields copied verbatim', async () => {
    // prices [0.123456, 0.876544]: yesEdge = round((0.0371-0.123456)*1e4) = -864,
    // noEdge = round((1-0.0371-0.876544)*1e4) = 864 -> NO; marketYesPrice = round4(0.123456) = 0.1235
    const report = await runScan([mkt({ outcomePrices: '[0.123456, 0.876544]' })], { minEdgeBps: 100 });
    expect(report.signals).toHaveLength(1);
    const s = report.signals[0]!;
    expect(s.marketYesPrice).toBe(0.1235);
    expect(s.modelProbYes).toBe(0.0371);
    expect(s.recommendedSide).toBe('NO');
    expect(s.edgeBps).toBe(864);
    expect(s.eventSlug).toBe('highest-temperature-in-nyc-on-december-12-2026');
    expect(s.city).toBe('New York City');
    expect(s.icao).toBe('KJFK');
    expect(s.targetDateIso).toBe(TARGET);
    expect(s.unit).toBe('C');
    expect(s.bucketLabel).toBe('15°C or higher');
  });
});

describe('SC12 purity & determinism', () => {
  it('SC12a two identical runs produce byte-identical reports; shared fixtures stay pristine', async () => {
    const markets = [mkt({ conditionId: 'a' }), mkt({ conditionId: 'b', outcomePrices: '[0.016, 0.984]' })];
    const pristineMarkets = structuredClone(markets);
    const r1 = await runScan(markets, { minEdgeBps: 100 });
    const r2 = await runScan(markets, { minEdgeBps: 100 });
    expect(JSON.stringify(r1)).toBe(JSON.stringify(r2));
    // cross-run state check: the shared market fixtures must be untouched by both runs
    expect(markets).toStrictEqual(pristineMarkets);
  });

  it('SC12b deeply frozen inputs are never mutated and the scan still succeeds', async () => {
    const market = Object.freeze(mkt({ conditionId: 'frozen' }));
    const event = Object.freeze(mkEvent([market]));
    Object.freeze((event as { markets: unknown[] }).markets);
    const reading = Object.freeze({ ...READING });
    const forecast = Object.freeze(mkForecast(1));
    const report = await runWeatherMetarAlphaScan({
      eventsFetcher: async () => [event],
      metarFetcher: async () => Object.freeze(new Map([['KJFK', Object.freeze([reading])]])) as never,
      forecastFetcher: async () => forecast,
      nowMs: NOW_MS,
      minEdgeBps: 100,
    });
    expect(report.signals).toHaveLength(1);
    expect(report.signals[0]!.conditionId).toBe('frozen');
    // inputs intact after the run
    expect((market as { conditionId: string }).conditionId).toBe('frozen');
    expect((event as { markets: unknown[] }).markets).toHaveLength(1);
  });
});

describe('SC13 barrel parity', () => {
  it('SC13a poly-weather-oracle.ts re-export is the SAME function instance (pins the live CLI chain)', () => {
    expect(barrelScan).toBe(runWeatherMetarAlphaScan);
  });
});
