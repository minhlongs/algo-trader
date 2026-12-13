/**
 * Numeric helpers for the Weather / METAR oracle: strict parsing, unit conversion,
 * DST-safe local-time parts, and the Abramowitz & Stegun normal CDF.
 * Extracted verbatim from poly-weather-oracle.ts (EVERGREEN-MOD-POLY-WEATHER-ORACLE).
 */

/** Rounds to 4 decimals, normalizing -0 to 0. */
export function round4(n: number): number {
  const r = Math.round(n * 10_000) / 10_000;
  return Object.is(r, -0) ? 0 : r;
}

/** Rounds to 2 decimals, normalizing -0 to 0. */
export function round2(n: number): number {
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

/** Whole-calendar-day difference between two `YYYY-MM-DD` dates (defaults to 1 on parse failure). */
export function diffCalendarDays(targetDateIso: string, baseDateIso: string): number {
  const t = Date.parse(`${targetDateIso}T00:00:00Z`);
  const b = Date.parse(`${baseDateIso}T00:00:00Z`);
  if (!Number.isFinite(t) || !Number.isFinite(b)) return 1;
  return Math.round((t - b) / 86_400_000);
}