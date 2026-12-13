/**
 * Parsing of Polymarket Gamma weather events: temperature bucket text, ICAO station
 * extraction, and market YES-price decoding. Extracted verbatim from
 * poly-weather-oracle.ts (EVERGREEN-MOD-POLY-WEATHER-ORACLE).
 */

import type { RawGammaMarket } from './poly-western-alpha';
import type { ParsedTempBucket, ParsedWeatherEventMeta, TempUnit, WeatherGammaEvent } from './poly-weather-oracle-types';
import { parseStrictFiniteNumber } from './poly-weather-oracle-math';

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

/** Parses Polymarket temperature bucket text (`5°C or below`, `-5°C`, `48–49°F`, `15°C or higher`, `below 5°C`). */
export function parseTemperatureBucket(raw: string): ParsedTempBucket | null {
  const text = raw.replace(/−/g, '-').replace(/\s+/g, ' ').trim();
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

/** Decodes the YES outcome price from a Gamma market, tolerating JSON-string-encoded arrays. */
export function parseYesPrice(m: RawGammaMarket): number | null {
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
    const found = outcomes.findIndex((o) => String(o).trim().toLowerCase() === 'yes');
    if (found >= 0) yesIdx = found;
  }

  const pYes = parseStrictFiniteNumber(prices[yesIdx]);
  if (pYes === null || pYes <= 0 || pYes >= 1) return null;
  return pYes;
}