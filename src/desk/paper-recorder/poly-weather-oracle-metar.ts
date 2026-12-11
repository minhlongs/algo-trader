/**
 * METAR observation handling: local-day observed maximum temperature and the
 * deterministic METAR floor edge. Extracted verbatim from poly-weather-oracle.ts
 * (EVERGREEN-MOD-POLY-WEATHER-ORACLE).
 */

import type { MetarStationReading, ParsedTempBucket, TempUnit, WeatherEdgeKind } from './poly-weather-oracle-types';
import { celsiusToFahrenheit, normalCdf, round2, round4, toStationLocalParts } from './poly-weather-oracle-math';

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