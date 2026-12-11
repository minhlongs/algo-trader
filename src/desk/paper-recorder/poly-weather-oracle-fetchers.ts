/**
 * Network fetchers for the Weather / METAR oracle: Gamma public search, chunked
 * aviationweather.gov METAR batches, and raw Open-Meteo multi-model series.
 * Extracted verbatim from poly-weather-oracle.ts (EVERGREEN-MOD-POLY-WEATHER-ORACLE).
 */

import type {
  MetarStationReading,
  TempUnit,
  WeatherGammaEvent,
  WeatherHourlyForecastSeries,
} from './poly-weather-oracle-types';
import { parseStrictFiniteNumber } from './poly-weather-oracle-math';

const METAR_BATCH_CHUNK_SIZE = 6;

const DAILY_MODEL_KEYS = [
  'temperature_2m_max_gfs_seamless',
  'temperature_2m_max_ecmwf_ifs025',
  'temperature_2m_max_icon_seamless',
] as const;

const HOURLY_MODEL_KEYS = [
  'temperature_2m_gfs_seamless',
  'temperature_2m_ecmwf_ifs025',
  'temperature_2m_icon_seamless',
] as const;

/** Default Gamma API weather-event search (active, non-closed temperature events only). */
export async function defaultWeatherEventsFetcher(fetchImpl: typeof fetch): Promise<WeatherGammaEvent[]> {
  const resp = await fetchImpl(
    'https://gamma-api.polymarket.com/public-search?q=highest+temperature&limit_per_type=50',
    { headers: { Accept: 'application/json' }, signal: AbortSignal.timeout(12_000) },
  );
  if (!resp.ok) throw new Error(`Gamma weather search failed: HTTP ${resp.status}`);
  const payload = (await resp.json()) as { events?: WeatherGammaEvent[] };
  return (payload.events ?? []).filter((e) => e.active === true && e.closed !== true);
}

/**
 * Fetches 24h routine METAR readings in chunks <= 6 stations to avoid aviationweather.gov's
 * hard 400-row cap, handles HTTP 204 safely, rejects SPECI reports, and never coerces null to 0.
 */
export async function fetchMetarBatchChunked(
  icaos: readonly string[],
  fetchImpl: typeof fetch = fetch,
): Promise<Map<string, MetarStationReading[]>> {
  const map = new Map<string, MetarStationReading[]>();
  const unique = [...new Set(icaos.map((s) => s.trim().toUpperCase()).filter(Boolean))];
  if (unique.length === 0) return map;

  const chunks: string[][] = [];
  for (let i = 0; i < unique.length; i += METAR_BATCH_CHUNK_SIZE) {
    chunks.push(unique.slice(i, i + METAR_BATCH_CHUNK_SIZE));
  }

  await Promise.all(
    chunks.map(async (chunk) => {
      try {
        const ids = chunk.join(',');
        const resp = await fetchImpl(
          `https://aviationweather.gov/api/data/metar?ids=${encodeURIComponent(ids)}&format=json&hours=24`,
          { headers: { Accept: 'application/json' }, signal: AbortSignal.timeout(12_000) },
        );
        if (!resp.ok || resp.status === 204) return;
        const text = (await resp.text()).trim();
        if (!text) return;
        const rows = JSON.parse(text) as unknown;
        if (!Array.isArray(rows)) return;

        for (const rawRow of rows) {
          if (!rawRow || typeof rawRow !== 'object') continue;
          const row = rawRow as Record<string, unknown>;
          const metarType = typeof row.metarType === 'string' ? row.metarType.trim().toUpperCase() : 'METAR';
          const rawOb = typeof row.rawOb === 'string' ? row.rawOb.trimStart().toUpperCase() : '';
          if (metarType === 'SPECI' || rawOb.startsWith('SPECI')) continue;

          const icaoId = typeof row.icaoId === 'string' ? row.icaoId.trim().toUpperCase() : '';
          const lat = parseStrictFiniteNumber(row.lat);
          const lon = parseStrictFiniteNumber(row.lon);
          const obsTimeSec = parseStrictFiniteNumber(row.obsTime);
          const tempC = parseStrictFiniteNumber(row.temp);
          if (!icaoId || lat === null || lon === null || obsTimeSec === null || tempC === null) {
            continue;
          }

          const list = map.get(icaoId) ?? [];
          list.push({ icaoId, lat, lon, obsTimeSec, tempC, metarType });
          map.set(icaoId, list);
        }
      } catch {
        // Isolate chunk failures so one timeout or malformed chunk does not abort the scan
      }
    }),
  );

  return map;
}

/** Fetches the raw Open-Meteo multi-model hourly/daily series for one coordinate + unit. */
export async function fetchRawOpenMeteoSeries(
  lat: number,
  lon: number,
  unit: TempUnit,
  fetchImpl: typeof fetch,
): Promise<WeatherHourlyForecastSeries | null> {
  const unitParam = unit === 'F' ? 'fahrenheit' : 'celsius';
  const url =
    `https://api.open-meteo.com/v1/forecast?latitude=${lat.toFixed(4)}&longitude=${lon.toFixed(4)}` +
    `&daily=temperature_2m_max&hourly=temperature_2m&models=gfs_seamless,ecmwf_ifs025,icon_seamless` +
    `&temperature_unit=${unitParam}&timezone=auto&forecast_days=4`;
  try {
    const resp = await fetchImpl(url, {
      headers: { Accept: 'application/json' },
      signal: AbortSignal.timeout(12_000),
    });
    if (!resp.ok) return null;
    const payload = (await resp.json()) as {
      timezone?: unknown;
      utc_offset_seconds?: unknown;
      daily?: Record<string, unknown>;
      hourly?: Record<string, unknown>;
    };
    const daily = payload.daily;
    const hourly = payload.hourly;
    const dailyDates = Array.isArray(daily?.time) ? (daily.time as string[]) : [];
    const hourlyTimes = Array.isArray(hourly?.time) ? (hourly.time as string[]) : [];
    if (dailyDates.length === 0 || !daily) return null;

    const dailyModelMaxes = DAILY_MODEL_KEYS.map((key) => {
      const arr = daily[key];
      if (!Array.isArray(arr)) return [] as number[];
      return arr.map((v) => parseStrictFiniteNumber(v) ?? Number.NaN);
    });
    const hourlyModelTemps = HOURLY_MODEL_KEYS.map((key) => {
      const arr = hourly?.[key];
      if (!Array.isArray(arr)) return [] as Array<number | null>;
      return arr.map((v) => parseStrictFiniteNumber(v));
    });

    return {
      timezone: typeof payload.timezone === 'string' && payload.timezone.trim() ? payload.timezone.trim() : 'UTC',
      utcOffsetSeconds: parseStrictFiniteNumber(payload.utc_offset_seconds) ?? 0,
      unit,
      dailyDates,
      dailyModelMaxes,
      hourlyTimes,
      hourlyModelTemps,
    };
  } catch {
    return null;
  }
}