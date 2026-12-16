/**
 * Shared type vocabulary for the Clean-Room Weather / METAR + Ensemble Oracle.
 * Extracted verbatim from poly-weather-oracle.ts (EVERGREEN-MOD-POLY-WEATHER-ORACLE).
 */

import type { RawGammaEvent } from './poly-western-alpha';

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
  readonly yesTokenId?: string;
  readonly noTokenId?: string;
  /** Station UTC offset in seconds from Open-Meteo (e.g. -18000 for America/New_York EST). */
  readonly utcOffsetSeconds?: number;
  /** Forecast lead days relative to station local date (0 = same-day peak window). */
  readonly leadDays?: number;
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