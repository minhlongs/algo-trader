/**
 * Multi-model ensemble construction from Open-Meteo series: target-day mean & sigma
 * with remaining-local-day hourly refinement for leadDays === 0.
 * Extracted verbatim from poly-weather-oracle.ts (EVERGREEN-MOD-POLY-WEATHER-ORACLE).
 */

import type { WeatherEnsembleForecast, WeatherHourlyForecastSeries } from './poly-weather-oracle-types';
import { diffCalendarDays, round2, toStationLocalParts } from './poly-weather-oracle-math';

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