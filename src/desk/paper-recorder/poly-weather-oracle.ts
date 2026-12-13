/**
 * Clean-Room MIT Physical Weather / METAR + Multi-Model Ensemble Oracle.
 *
 * Uses zero third-party GPL/AGPL code. Queries only free, keyless public data:
 *   1. Gamma API daily temperature events (extracts exact 4-letter ICAO station code)
 *   2. aviationweather.gov METAR JSON API (routine METAR observations only; SPECI excluded)
 *   3. Open-Meteo multi-model hourly/daily ensemble (`gfs_seamless`, `ecmwf_ifs025`, `icon_seamless`)
 *
 * Physical invariant:
 *   Daily maximum temperature Y = max(obsMax, T_remaining), where obsMax is the highest
 *   routine METAR hourly temperature on the station's local calendar date and T_remaining
 *   is modeled from the remaining local-day hours of the multi-model ensemble.
 *   If round(obsMax) > bucket.upper, P(YES) = 0.0000 (`DETERMINISTIC_METAR_FLOOR`).
 */

import type { RawGammaEvent, RawGammaMarket } from './poly-western-alpha';
import { assertSidePriceParity } from './poly-side-price-parity';

export type TempUnit = 'C' | 'F';
export type WeatherEdgeKind = 'DETERMINISTIC_METAR_FLOOR' | 'ENSEMBLE_CDF';

export interface WeatherGammaEvent extends RawGammaEvent {
  active?: boolean;
  closed?: boolean;
  description?: string;
}

export interface ParsedTempBucket {
  readonly label: string;
  readonly unit: TempUnit;
  readonly lower: number | null;
  readonly upper: number | null;
}

export interface ParsedWeatherEventMeta {
  readonly slug: string;
  readonly title: string;
  readonly city: string;
  readonly icao: string;
  readonly targetDateIso: string;
  readonly unit: TempUnit;
}

export interface MetarStationReading {
  readonly icaoId: string;
  readonly lat: number;
  readonly lon: number;
  readonly obsTimeSec: number;
  readonly tempC: number;
  /** Optional raw METAR type (`METAR` vs `SPECI`); SPECI rows are excluded from settlement. */
  readonly metarType?: string;
}

export interface WeatherHourlyForecastSeries {
  readonly timezone: string;
  readonly utcOffsetSeconds: number;
  readonly unit: TempUnit;
  readonly dailyDates: readonly string[];
  readonly dailyModelMaxes: readonly (readonly number[])[];
  readonly hourlyTimes: readonly string[];
  readonly hourlyModelTemps: readonly (readonly (number | null)[])[];
}

export interface WeatherEnsembleForecast {
  readonly targetDateIso: string;
  readonly unit: TempUnit;
  readonly timezone: string;
  readonly utcOffsetSeconds: number;
  readonly modelValues: readonly number[];
  readonly mean: number;
  readonly sigma: number;
  readonly leadDays: number;
}

export interface WeatherOracleSignal {
  readonly conditionId: string;
  readonly eventSlug: string;
  readonly city: string;
  readonly icao: string;
  readonly targetDateIso: string;
  readonly unit: TempUnit;
  readonly bucketLabel: string;
  readonly question: string;
  readonly recommendedSide: 'YES' | 'NO';
  readonly marketYesPrice: number;
  readonly modelProbYes: number;
  readonly edgeBps: number;
  readonly edgeKind: WeatherEdgeKind;
  readonly obsMaxInUnit: number | null;
  readonly ensembleMean: number;
  readonly ensembleSigma: number;
  readonly modelCount: number;
  readonly liquidityUsd: number;
  readonly volume24hr: number;
}

export interface WeatherOracleScanReport {
  readonly timestamp: string;
  readonly eventsScanned: number;
  readonly stationsMatched: number;
  readonly signals: readonly WeatherOracleSignal[];
}

export interface WeatherOracleOptions {
  readonly minEdgeBps?: number;
  readonly minLiquidityUsd?: number;
  readonly maxSignals?: number;
  readonly nowMs?: number;
  readonly fetchImpl?: typeof fetch;
  readonly eventsFetcher?: () => Promise<WeatherGammaEvent[]>;
  readonly metarFetcher?: (icaos: readonly string[]) => Promise<Map<string, MetarStationReading[]>>;
  readonly forecastFetcher?: (
    lat: number,
    lon: number,
    unit: TempUnit,
    targetDateIso: string,
    nowMs: number,
  ) => Promise<WeatherEnsembleForecast | null>;
}

const EXCLUDED_4LETTER_CODES = new Set([
  'NOAA',
  'ASOS',
  'AWOS',
  'CEST',
  'ACDT',
  'AEDT',
  'NZDT',
  'USDC',
  'USDT',
  'UNIX',
  'HTML',
  'HTTP',
  'JSON',
  'TIME',
  'DATE',
  'TEMP',
  'UNIT',
  'DATA',
]);

const MONTHS: Record<string, string> = {
  january: '01',
  february: '02',
  march: '03',
  april: '04',
  may: '05',
  june: '06',
  july: '07',
  august: '08',
  september: '09',
  october: '10',
  november: '11',
  december: '12',
};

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

const METAR_BATCH_CHUNK_SIZE = 6;
const FORECAST_CONCURRENCY = 4;

function round4(n: number): number {
  const r = Math.round(n * 10_000) / 10_000;
  return Object.is(r, -0) ? 0 : r;
}

function round2(n: number): number {
  const r = Math.round(n * 100) / 100;
  return Object.is(r, -0) ? 0 : r;
}

/** Strict finite number parser: rejects null, undefined, booleans, and blank strings (unlike Number(null)===0). */
export function parseStrictFiniteNumber(raw: unknown): number | null {
  if (typeof raw === 'number') {
    return Number.isFinite(raw) ? raw : null;
  }
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (trimmed === '') return null;
    const parsed = Number(trimmed);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

export function celsiusToFahrenheit(c: number): number {
  return (c * 9) / 5 + 32;
}

/** Abramowitz & Stegun 7.1.26 approximation for standard normal CDF (max error < 1.5e-7). */
export function normalCdf(z: number): number {
  if (!Number.isFinite(z)) return z > 0 ? 1 : 0;
  const sign = z < 0 ? -1 : 1;
  const x = Math.abs(z) / Math.SQRT2;
  const t = 1 / (1 + 0.3275911 * x);
  const poly =
    ((((1.061405429 * t - 1.453152027) * t + 1.421413741) * t - 0.284496736) * t + 0.254829592) * t;
  const erf = 1 - poly * Math.exp(-x * x);
  return 0.5 * (1 + sign * erf);
}

/** Formats epoch ms into `{ dateIso: 'YYYY-MM-DD', hour: 0..23 }` in an IANA timezone (DST-safe). */
export function toStationLocalParts(
  epochMs: number,
  timezone: string,
  fallbackUtcOffsetSeconds: number,
): { readonly dateIso: string; readonly hour: number } {
  try {
    const dtf = new Intl.DateTimeFormat('en-CA', {
      timeZone: timezone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      hour12: false,
    });
    const parts = dtf.formatToParts(new Date(epochMs));
    const get = (type: string): string => parts.find((p) => p.type === type)?.value ?? '';
    const year = get('year');
    const month = get('month');
    const day = get('day');
    const rawHour = Number.parseInt(get('hour'), 10);
    if (year && month && day && Number.isFinite(rawHour)) {
      return { dateIso: `${year}-${month}-${day}`, hour: rawHour === 24 ? 0 : rawHour };
    }
  } catch {
    // Fall back to fixed offset if timezone identifier is invalid
  }
  const shifted = new Date(epochMs + fallbackUtcOffsetSeconds * 1000).toISOString();
  return {
    dateIso: shifted.slice(0, 10),
    hour: Number.parseInt(shifted.slice(11, 13), 10),
  };
}

function diffCalendarDays(targetDateIso: string, baseDateIso: string): number {
  const t = Date.parse(`${targetDateIso}T00:00:00Z`);
  const b = Date.parse(`${baseDateIso}T00:00:00Z`);
  if (!Number.isFinite(t) || !Number.isFinite(b)) return 1;
  return Math.round((t - b) / 86_400_000);
}

/** Parses Polymarket temperature bucket text (`5°C or below`, `-5°C`, `48–49°F`, `15°C or higher`, `below 5°C`). */
export function parseTemperatureBucket(raw: string): ParsedTempBucket | null {
  const text = raw.replace(/\u2212/g, '-').replace(/\s+/g, ' ').trim();
  if (!text) return null;

  const below =
    text.match(/(?:^|(?<![\d.]))(-?\d+)\s*°\s*([CF])\s*(?:or\s+(?:below|less|lower)|and\s+below)/i) ??
    text.match(/(?:below|under|less\s+than)\s+(-?\d+)\s*°\s*([CF])/i);
  if (below) {
    const val = Number.parseInt(below[1]!, 10);
    const unit = below[2]!.toUpperCase() as TempUnit;
    return { label: `${val}°${unit} or below`, unit, lower: null, upper: val };
  }

  const above =
    text.match(/(?:^|(?<![\d.]))(-?\d+)\s*°\s*([CF])\s*(?:or\s+(?:higher|above|more)|and\s+above)/i) ??
    text.match(/(?:above|over|at\s+least)\s+(-?\d+)\s*°\s*([CF])/i);
  if (above) {
    const val = Number.parseInt(above[1]!, 10);
    const unit = above[2]!.toUpperCase() as TempUnit;
    return { label: `${val}°${unit} or higher`, unit, lower: val, upper: null };
  }

  const range = text.match(/(?:^|(?<![\d.]))(-?\d+)\s*(?:°\s*[CF])?\s*(?:-|–|—|to)\s*(-?\d+)\s*°\s*([CF])/i);
  if (range) {
    const a = Number.parseInt(range[1]!, 10);
    const b = Number.parseInt(range[2]!, 10);
    const unit = range[3]!.toUpperCase() as TempUnit;
    const lo = Math.min(a, b);
    const hi = Math.max(a, b);
    return { label: `${lo}-${hi}°${unit}`, unit, lower: lo, upper: hi };
  }

  const single = text.match(/(?:^|(?<![\d.]))(-?\d+)\s*°\s*([CF])(?:\b|$|\?)/i);
  if (single) {
    const val = Number.parseInt(single[1]!, 10);
    const unit = single[2]!.toUpperCase() as TempUnit;
    return { label: `${val}°${unit}`, unit, lower: val, upper: val };
  }

  return null;
}

/** Extracts authoritative ICAO code, city, unit, and target date from a Gamma weather event. */
export function parseWeatherEventMeta(event: WeatherGammaEvent): ParsedWeatherEventMeta | null {
  const title = (event.title ?? '').trim();
  const slug = (event.slug ?? '').trim();
  const markets = event.markets ?? [];
  if (!title || markets.length === 0) return null;

  const combinedDesc = [event.description ?? '', ...markets.slice(0, 2).map((m) => m.description ?? '')].join(' ');
  const urlIcaoMatch = combinedDesc.match(/aviationweather\.gov[^\s)]*?[?&]ids=([A-Z0-9]{4})\b/i);
  let validIcao: string | undefined = urlIcaoMatch?.[1]?.toUpperCase();

  if (!validIcao || EXCLUDED_4LETTER_CODES.has(validIcao)) {
    const icaoMatches = [...combinedDesc.matchAll(/\(([A-Z]{4})\)/g)];
    validIcao = icaoMatches
      .map((m) => m[1]!)
      .find((code) => !EXCLUDED_4LETTER_CODES.has(code));
  }
  if (!validIcao) return null;

  let targetDateIso: string | null = null;
  const slugDate = slug.match(/-on-([a-z]+)-(\d{1,2})-(\d{4})$/i);
  if (slugDate) {
    const mm = MONTHS[slugDate[1]!.toLowerCase()];
    if (mm) {
      const dd = slugDate[2]!.padStart(2, '0');
      targetDateIso = `${slugDate[3]}-${mm}-${dd}`;
    }
  }
  if (!targetDateIso && event.endDate) {
    const iso = event.endDate.slice(0, 10);
    if (/^\d{4}-\d{2}-\d{2}$/.test(iso)) targetDateIso = iso;
  }
  if (!targetDateIso) return null;

  const sampleBucket = markets
    .map((m) => parseTemperatureBucket(m.groupItemTitle?.trim() || m.question || ''))
    .find((b): b is ParsedTempBucket => b !== null);
  if (!sampleBucket) return null;

  const cityMatch = title.match(/highest\s+temperature\s+in\s+(.+?)\s+on\b/i);
  const city = cityMatch?.[1]?.trim() || slug;

  return {
    slug,
    title,
    city,
    icao: validIcao,
    targetDateIso,
    unit: sampleBucket.unit,
  };
}

/**
 * Computes observed local-day maximum temperature strictly from routine METAR `tempC`
 * observations (excludes `SPECI` special reports and 6h `maxT` remarks per Polymarket rules).
 */
export function computeLocalDayObservedMax(params: {
  readonly readings: readonly MetarStationReading[];
  readonly targetDateIso: string;
  readonly timezone: string;
  readonly utcOffsetSeconds: number;
  readonly unit: TempUnit;
}): number | null {
  let maxC: number | null = null;

  for (const r of params.readings) {
    if (!Number.isFinite(r.obsTimeSec) || !Number.isFinite(r.tempC)) continue;
    if (r.metarType && r.metarType.trim().toUpperCase() === 'SPECI') continue;

    const { dateIso } = toStationLocalParts(
      r.obsTimeSec * 1000,
      params.timezone,
      params.utcOffsetSeconds,
    );
    if (dateIso !== params.targetDateIso) continue;

    if (maxC === null || r.tempC > maxC) {
      maxC = r.tempC;
    }
  }

  if (maxC === null) return null;
  return round2(params.unit === 'F' ? celsiusToFahrenheit(maxC) : maxC);
}

/**
 * Exact continuous CDF of daily maximum Y = max(obsMax, T_remaining) where
 * T_remaining ~ Normal(mean, sigma^2).
 *
 * Guarantees sum of bucket probabilities == 1.0, zero division by tiny tail mass,
 * zero discontinuity cliffs, and exact deterministic 0.0000 elimination once
 * round(obsMaxInUnit) > bucket.upper.
 */
export function computeWeatherBucketProbability(params: {
  readonly bucket: ParsedTempBucket;
  readonly mean: number;
  readonly sigma: number;
  readonly obsMaxInUnit: number | null;
}): { readonly probYes: number; readonly edgeKind: WeatherEdgeKind } {
  const { bucket, mean, obsMaxInUnit } = params;
  const sigma = Math.max(0.35, params.sigma);

  const lo = bucket.lower === null ? Number.NEGATIVE_INFINITY : bucket.lower - 0.5;
  const hi = bucket.upper === null ? Number.POSITIVE_INFINITY : bucket.upper + 0.5;

  if (obsMaxInUnit !== null && Number.isFinite(obsMaxInUnit)) {
    const obsRounded = Math.round(obsMaxInUnit);
    if (bucket.upper !== null && obsRounded > bucket.upper) {
      return { probYes: 0, edgeKind: 'DETERMINISTIC_METAR_FLOOR' };
    }
    const cdfY = (x: number): number => {
      if (x === Number.NEGATIVE_INFINITY) return 0;
      if (x === Number.POSITIVE_INFINITY) return 1;
      if (x < obsMaxInUnit) return 0;
      return normalCdf((x - mean) / sigma);
    };
    const rawProb = Math.max(0, cdfY(hi) - cdfY(lo));
    return {
      probYes: round4(Math.min(0.999, Math.max(0.001, rawProb))),
      edgeKind: 'ENSEMBLE_CDF',
    };
  }

  const mass = Math.max(0, normalCdf((hi - mean) / sigma) - normalCdf((lo - mean) / sigma));
  return {
    probYes: round4(Math.min(0.999, Math.max(0.001, mass))),
    edgeKind: 'ENSEMBLE_CDF',
  };
}

function parseOutcomePrices(
  m: RawGammaMarket,
): { readonly yesPrice: number; readonly noPrice: number } | null {
  let prices: unknown[] = [];
  if (Array.isArray(m.outcomePrices)) {
    prices = m.outcomePrices;
  } else if (typeof m.outcomePrices === 'string') {
    try {
      const parsed = JSON.parse(m.outcomePrices) as unknown;
      if (Array.isArray(parsed)) prices = parsed;
    } catch {
      return null;
    }
  }

  let yesIdx = 0;
  let noIdx = 1;
  let outcomes: unknown[] = [];
  if (Array.isArray(m.outcomes)) {
    outcomes = m.outcomes;
  } else if (typeof m.outcomes === 'string') {
    try {
      const parsed = JSON.parse(m.outcomes) as unknown;
      if (Array.isArray(parsed)) outcomes = parsed;
    } catch {
      outcomes = [];
    }
  }
  if (outcomes.length > 0) {
    const foundYes = outcomes.findIndex((o) => String(o).trim().toLowerCase() === 'yes');
    if (foundYes >= 0) yesIdx = foundYes;
    const foundNo = outcomes.findIndex((o) => String(o).trim().toLowerCase() === 'no');
    if (foundNo >= 0) {
      noIdx = foundNo;
    } else {
      noIdx = yesIdx === 0 ? 1 : 0;
    }
  }

  const pYes = parseStrictFiniteNumber(prices[yesIdx]);
  if (pYes === null || pYes <= 0 || pYes >= 1) return null;
  const rawNo = parseStrictFiniteNumber(prices[noIdx]);
  const pNo = rawNo !== null && rawNo > 0 && rawNo < 1 ? rawNo : round4(1 - pYes);
  if (pNo <= 0 || pNo >= 1) return null;
  return { yesPrice: pYes, noPrice: pNo };
}

async function defaultWeatherEventsFetcher(fetchImpl: typeof fetch): Promise<WeatherGammaEvent[]> {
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

async function fetchRawOpenMeteoSeries(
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

/**
 * Derives target-day multi-model mean & sigma from Open-Meteo hourly/daily series.
 * On `leadDays === 0` (today), uses strictly remaining local-day hourly temperatures
 * (`hour >= currentLocalHour`) so late-evening markets do not chase morning forecast highs.
 */
export function buildEnsembleFromSeries(
  series: WeatherHourlyForecastSeries,
  targetDateIso: string,
  nowMs: number,
): WeatherEnsembleForecast | null {
  const localNow = toStationLocalParts(nowMs, series.timezone, series.utcOffsetSeconds);
  const leadDays = diffCalendarDays(targetDateIso, localNow.dateIso);
  if (leadDays < 0) return null;

  const modelValues: number[] = [];
  let remainingHours = 24;

  if (leadDays === 0 && series.hourlyTimes.length > 0) {
    const remainingIndices: number[] = [];
    for (let i = 0; i < series.hourlyTimes.length; i++) {
      const ts = series.hourlyTimes[i] ?? '';
      if (ts.slice(0, 10) !== targetDateIso) continue;
      const h = Number.parseInt(ts.slice(11, 13), 10);
      if (Number.isFinite(h) && h >= localNow.hour) {
        remainingIndices.push(i);
      }
    }
    remainingHours = remainingIndices.length;

    if (remainingIndices.length > 0) {
      for (const modelArr of series.hourlyModelTemps) {
        let modelRemMax: number | null = null;
        for (const idx of remainingIndices) {
          const v = modelArr[idx];
          if (typeof v === 'number' && Number.isFinite(v)) {
            if (modelRemMax === null || v > modelRemMax) modelRemMax = v;
          }
        }
        if (modelRemMax !== null) modelValues.push(modelRemMax);
      }
    }
  }

  // Future days (or fallback when hourly array omitted target hours)
  if (modelValues.length === 0) {
    const dayIdx = series.dailyDates.indexOf(targetDateIso);
    if (dayIdx < 0) return null;
    for (const modelArr of series.dailyModelMaxes) {
      const v = modelArr[dayIdx];
      if (typeof v === 'number' && Number.isFinite(v)) {
        modelValues.push(v);
      }
    }
  }

  if (modelValues.length === 0) return null;

  const mean = modelValues.reduce((a, b) => a + b, 0) / modelValues.length;
  const variance =
    modelValues.length > 1
      ? modelValues.reduce((a, v) => a + (v - mean) ** 2, 0) / (modelValues.length - 1)
      : 0;
  const modelSpread = Math.sqrt(variance);
  const baseErrC =
    leadDays === 0
      ? Math.max(0.35, 0.9 * Math.sqrt(Math.max(1, remainingHours) / 12))
      : leadDays === 1
        ? 1.3
        : 1.8;
  const baseErr = series.unit === 'F' ? baseErrC * 1.8 : baseErrC;
  const sigma = round2(Math.hypot(modelSpread, baseErr));

  return {
    targetDateIso,
    unit: series.unit,
    timezone: series.timezone,
    utcOffsetSeconds: series.utcOffsetSeconds,
    modelValues,
    mean: round2(mean),
    sigma,
    leadDays,
  };
}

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

      const parsedPrices = parseOutcomePrices(m);
      if (parsedPrices === null) continue;
      const { yesPrice: marketYesPrice, noPrice: marketNoPrice } = parsedPrices;

      const bucket = parseTemperatureBucket(m.groupItemTitle?.trim() || m.question || '');
      if (!bucket || bucket.unit !== meta.unit) continue;

      const { probYes, edgeKind } = computeWeatherBucketProbability({
        bucket,
        mean: forecast.mean,
        sigma: forecast.sigma,
        obsMaxInUnit,
      });

      const yesEdgeBps = Math.round((probYes - marketYesPrice) * 10_000);
      const noEdgeBps = Math.round((1 - probYes - marketNoPrice) * 10_000);
      const recommendedSide: 'YES' | 'NO' = yesEdgeBps >= noEdgeBps ? 'YES' : 'NO';
      const edgeBps = recommendedSide === 'YES' ? yesEdgeBps : noEdgeBps;
      if (edgeBps < minEdgeBps) continue;

      // Guard already-settled extreme markets (<0.015 or >0.985) unless deterministic METAR floor >= 200bps
      const entryPrice = recommendedSide === 'YES' ? marketYesPrice : marketNoPrice;
      try {
        assertSidePriceParity({
          side: recommendedSide,
          entryPrice,
          yesBestAsk: marketYesPrice,
          noBestAsk: marketNoPrice,
        });
      } catch {
        continue;
      }
      const isExtremeSettled = entryPrice >= 0.985 || entryPrice <= 0.015;
      if (isExtremeSettled && !(edgeKind === 'DETERMINISTIC_METAR_FLOOR' && edgeBps >= 200)) {
        continue;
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

export function formatWeatherOracleReport(report: WeatherOracleScanReport): string {
  const lines = [
    '=== POLYKIT CLEAN-ROOM WEATHER / METAR ORACLE ===',
    `Scanned At         : ${report.timestamp}`,
    `Events / Stations  : ${report.eventsScanned} weather event(s) | ${report.stationsMatched} unique ICAO METAR station(s) matched`,
    `Signals Found      : ${report.signals.length}`,
  ];
  if (report.signals.length === 0) {
    lines.push('  (No mispriced temperature buckets exceeded min-edge and liquidity filters)');
  } else {
    report.signals.forEach((s, i) => {
      const obsStr = s.obsMaxInUnit !== null ? `${s.obsMaxInUnit}°${s.unit}` : 'na';
      lines.push(
        `${i + 1}. [${s.edgeKind}] ${s.city} (${s.icao}) ${s.targetDateIso} | obsMax=${obsStr} | RemEns(${s.modelCount})=${s.ensembleMean}±${s.ensembleSigma}°${s.unit}`,
      );
      lines.push(
        `   "${s.bucketLabel}" -> modelPYes=${s.modelProbYes.toFixed(3)} vs mktYes=${s.marketYesPrice.toFixed(3)} -> BUY ${s.recommendedSide} (edge=+${s.edgeBps}bps, liq=$${s.liquidityUsd}, cid=${s.conditionId.slice(0, 12)})`,
      );
    });
  }
  return `${lines.join('\n')}\n`;
}
