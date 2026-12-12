/**
 * Alpha scan orchestrator: joins Gamma weather events, METAR observations, and the
 * Open-Meteo ensemble into ranked mispricing signals. Extracted verbatim from
 * poly-weather-oracle.ts (EVERGREEN-MOD-POLY-WEATHER-ORACLE).
 */

import type {
  ParsedWeatherEventMeta,
  TempUnit,
  WeatherEnsembleForecast,
  WeatherGammaEvent,
  WeatherHourlyForecastSeries,
  WeatherOracleOptions,
  WeatherOracleScanReport,
  WeatherOracleSignal,
} from './poly-weather-oracle-types';
import { round4, parseStrictFiniteNumber } from './poly-weather-oracle-math';
import { parseTemperatureBucket, parseWeatherEventMeta, parseYesPrice } from './poly-weather-oracle-parse';
import { computeLocalDayObservedMax, computeWeatherBucketProbability } from './poly-weather-oracle-metar';
import {
  defaultWeatherEventsFetcher,
  fetchMetarBatchChunked,
  fetchRawOpenMeteoSeries,
} from './poly-weather-oracle-fetchers';
import { buildEnsembleFromSeries } from './poly-weather-oracle-ensemble';

const FORECAST_CONCURRENCY = 4;

/** Runs clean-room Weather/METAR + Multi-Model Ensemble alpha scan on live Polymarket events. */
export async function runWeatherMetarAlphaScan(
  opts: WeatherOracleOptions = {},
): Promise<WeatherOracleScanReport> {
  const fetchImpl = opts.fetchImpl ?? fetch;
  const nowMs = opts.nowMs ?? Date.now();
  const minEdgeBps = opts.minEdgeBps ?? 500;
  const minLiquidityUsd = opts.minLiquidityUsd ?? 500;
  const maxSignals = Math.max(1, Math.min(30, opts.maxSignals ?? 12));

  const events = await (opts.eventsFetcher
    ? opts.eventsFetcher()
    : defaultWeatherEventsFetcher(fetchImpl));

  const parsedEvents: Array<{ event: WeatherGammaEvent; meta: ParsedWeatherEventMeta }> = [];
  for (const event of events) {
    const meta = parseWeatherEventMeta(event);
    if (meta) parsedEvents.push({ event, meta });
  }

  const icaos = [...new Set(parsedEvents.map((e) => e.meta.icao))];
  const metarByIcao = await (opts.metarFetcher
    ? opts.metarFetcher(icaos)
    : fetchMetarBatchChunked(icaos, fetchImpl));

  // Deduplicate Open-Meteo fetches by coordinate + unit with bounded concurrency
  const seriesCache = new Map<string, WeatherHourlyForecastSeries | null>();
  if (!opts.forecastFetcher) {
    const uniqueQueries: Array<{ key: string; lat: number; lon: number; unit: TempUnit }> = [];
    const seen = new Set<string>();
    for (const { meta } of parsedEvents) {
      const readings = metarByIcao.get(meta.icao);
      if (!readings || readings.length === 0) continue;
      const anchor = readings[0]!;
      const key = `${anchor.lat.toFixed(4)}|${anchor.lon.toFixed(4)}|${meta.unit}`;
      if (seen.has(key)) continue;
      seen.add(key);
      uniqueQueries.push({ key, lat: anchor.lat, lon: anchor.lon, unit: meta.unit });
    }

    for (let i = 0; i < uniqueQueries.length; i += FORECAST_CONCURRENCY) {
      const batch = uniqueQueries.slice(i, i + FORECAST_CONCURRENCY);
      const results = await Promise.all(
        batch.map(async (q) => ({
          key: q.key,
          series: await fetchRawOpenMeteoSeries(q.lat, q.lon, q.unit, fetchImpl),
        })),
      );
      for (const r of results) {
        seriesCache.set(r.key, r.series);
      }
    }
  }

  const signals: WeatherOracleSignal[] = [];
  const matchedIcaos = new Set<string>();

  for (const { event, meta } of parsedEvents) {
    const readings = metarByIcao.get(meta.icao);
    if (!readings || readings.length === 0) continue;
    matchedIcaos.add(meta.icao);

    const anchor = readings[0]!;
    let forecast: WeatherEnsembleForecast | null = null;
    if (opts.forecastFetcher) {
      try {
        forecast = await opts.forecastFetcher(anchor.lat, anchor.lon, meta.unit, meta.targetDateIso, nowMs);
      } catch {
        forecast = null;
      }
    } else {
      const key = `${anchor.lat.toFixed(4)}|${anchor.lon.toFixed(4)}|${meta.unit}`;
      const series = seriesCache.get(key) ?? null;
      forecast = series ? buildEnsembleFromSeries(series, meta.targetDateIso, nowMs) : null;
    }
    if (!forecast) continue;

    const obsMaxInUnit =
      forecast.leadDays === 0
        ? computeLocalDayObservedMax({
            readings,
            targetDateIso: meta.targetDateIso,
            timezone: forecast.timezone,
            utcOffsetSeconds: forecast.utcOffsetSeconds,
            unit: meta.unit,
          })
        : null;

    for (const m of event.markets ?? []) {
      if (m.closed === true || !m.conditionId) continue;
      const liquidityUsd = parseStrictFiniteNumber(m.liquidity) ?? 0;
      if (liquidityUsd < minLiquidityUsd) continue;

      const marketYesPrice = parseYesPrice(m);
      if (marketYesPrice === null) continue;

      const bucket = parseTemperatureBucket(m.groupItemTitle?.trim() || m.question || '');
      if (!bucket || bucket.unit !== meta.unit) continue;

      const { probYes, edgeKind } = computeWeatherBucketProbability({
        bucket,
        mean: forecast.mean,
        sigma: forecast.sigma,
        obsMaxInUnit,
      });

      const yesEdgeBps = Math.round((probYes - marketYesPrice) * 10_000);
      const recommendedSide: 'YES' | 'NO' = yesEdgeBps >= 0 ? 'YES' : 'NO';
      const edgeBps = Math.abs(yesEdgeBps);
      if (edgeBps < minEdgeBps) continue;

      // Guard already-settled extreme markets (<0.015 or >0.985) unless deterministic METAR floor >= 200bps
      const entryPrice = recommendedSide === 'YES' ? marketYesPrice : 1 - marketYesPrice;
      const isExtremeSettled = entryPrice >= 0.985 || entryPrice <= 0.015;
      if (isExtremeSettled && !(edgeKind === 'DETERMINISTIC_METAR_FLOOR' && edgeBps >= 200)) {
        continue;
      }

      let yesTokenId: string | undefined;
      let noTokenId: string | undefined;
      const rawTokens = (m as { clobTokenIds?: unknown }).clobTokenIds;
      let parsedTokens: unknown = rawTokens;
      if (typeof rawTokens === 'string') {
        try {
          parsedTokens = JSON.parse(rawTokens);
        } catch {
          parsedTokens = null;
        }
      }
      if (Array.isArray(parsedTokens) && parsedTokens.length === 2 && typeof parsedTokens[0] === 'string' && typeof parsedTokens[1] === 'string') {
        const yTok = parsedTokens[0].trim();
        const nTok = parsedTokens[1].trim();
        if (yTok && nTok) {
          yesTokenId = yTok;
          noTokenId = nTok;
        }
      }

      signals.push({
        conditionId: m.conditionId,
        eventSlug: meta.slug,
        city: meta.city,
        icao: meta.icao,
        targetDateIso: meta.targetDateIso,
        unit: meta.unit,
        bucketLabel: bucket.label,
        question: m.question ?? `${meta.city} ${bucket.label}`,
        recommendedSide,
        marketYesPrice: round4(marketYesPrice),
        modelProbYes: probYes,
        edgeBps,
        edgeKind,
        obsMaxInUnit,
        ensembleMean: forecast.mean,
        ensembleSigma: forecast.sigma,
        modelCount: forecast.modelValues.length,
        liquidityUsd: Math.round(liquidityUsd),
        volume24hr: Math.round(parseStrictFiniteNumber(m.volume24hr) ?? 0),
        yesTokenId,
        noTokenId,
      });
    }
  }

  signals.sort((a, b) => {
    const detDiff = Number(b.edgeKind === 'DETERMINISTIC_METAR_FLOOR') - Number(a.edgeKind === 'DETERMINISTIC_METAR_FLOOR');
    return detDiff || b.edgeBps - a.edgeBps || b.liquidityUsd - a.liquidityUsd;
  });

  return {
    timestamp: new Date(nowMs).toISOString(),
    eventsScanned: events.length,
    stationsMatched: matchedIcaos.size,
    signals: signals.slice(0, maxSignals),
  };
}